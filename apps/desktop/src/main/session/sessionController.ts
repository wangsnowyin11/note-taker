import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { RenameSpeakerRequest, StartSessionRequest } from '@shared/commands';
import type { SetSelfSpeakerRequest } from '@shared/glossary';
import {
  IDLE_SESSION,
  type MeetingId,
  type Scenario,
  type SessionError,
  type SessionMode,
  type SessionSnapshot,
} from '@shared/domain';
import type { AppEvent, TranscriptEvent } from '@shared/events';
import type { SourceLangSetting } from '@shared/lang';
import type { Settings } from '@shared/settings';
import { createLogger } from '../log';
import type { Store } from '../store';
import { LiveSource } from './liveSource';
import { persistEvent } from './persistEvent';
import {
  toSessionError,
  type PipelineFactory,
  type SessionContext,
  type TranscriptSink,
  type TranscriptSource,
} from './seams';

const log = createLogger('session');

export type SessionControllerDeps = {
  store: Store;
  /** Current settings, read at each session start. */
  getSettings: () => Settings;
  /** Sends an event to every window. */
  broadcast: (event: AppEvent) => void;
  /** The live pipeline, or null while it has not been built (before workstream D lands). */
  pipeline: PipelineFactory | null;
  /** Directory for a meeting's kept raw audio. */
  meetingAudioDir: (meetingId: MeetingId) => string;
  /**
   * M4 glossary: called when a live session starts, with the terms typed for
   * this meeting. Saves them as the meeting's own terms (when it is saved) and
   * returns every key term for speech recognition, highest priority first.
   */
  sessionKeyterms?: (meetingId: MeetingId | null, requested: readonly string[]) => { terms: string[]; soundsLike: Record<string, string[]> };
  now?: () => number;
};

type ActiveSession = {
  source: TranscriptSource;
  persist: boolean;
  meetingId: MeetingId;
  /** The source finished starting: there is a meeting worth keeping. */
  started: boolean;
  heartbeat: ReturnType<typeof setInterval> | null;
};

/** How often a running session notes in the store that it is alive. */
const HEARTBEAT_MS = 5_000;

export type RunOptions = {
  mode: SessionMode;
  title: string;
  scenario: Scenario;
  sourceLang: SourceLangSetting;
  keyterms?: string[];
  /** false: nothing is written to the store (replay only). Default true. */
  persist?: boolean;
};

/**
 * Owns the lifecycle of the one session that can run at a time, and is the
 * single path every transcript event takes:
 *
 *   TranscriptSource -> sink.emit -> persist to store -> broadcast to windows
 *
 * It does not know whether the source is a live meeting or a replay.
 */
export class SessionController {
  private snapshot: SessionSnapshot = IDLE_SESSION;
  private active: ActiveSession | null = null;
  /** The session being stopped: its source may still deliver last finals until `stop()` resolves. */
  private draining: ActiveSession | null = null;
  private finishing: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: SessionControllerDeps) {
    this.now = deps.now ?? Date.now;
  }

  getState(): SessionSnapshot {
    return this.snapshot;
  }

  /** Starts a live session from a renderer request. */
  async startLive(req: StartSessionRequest = {}): Promise<SessionSnapshot> {
    this.assertCanStart();
    if (!this.deps.pipeline) {
      // Fail visibly rather than pretend to listen.
      this.setState({
        ...IDLE_SESSION,
        status: 'error',
        mode: 'live',
        error: {
          code: 'pipeline-unavailable',
          message: 'The live audio pipeline is not part of this build yet. Use replay mode (Developer menu).',
        },
      });
      return this.snapshot;
    }
    const settings = this.deps.getSettings();
    return this.run(new LiveSource(this.deps.pipeline), {
      mode: 'live',
      title: req.title?.trim() || defaultTitle(this.now()),
      scenario: req.scenario ?? settings.defaultScenario,
      sourceLang: req.sourceLang ?? settings.meetingSourceLang,
      keyterms: req.keyterms ?? [],
    });
  }

  /**
   * Runs any transcript source as a session. Resolves once the source has
   * started (state `listening`) or failed to start (state `error`).
   */
  async run(source: TranscriptSource, options: RunOptions): Promise<SessionSnapshot> {
    this.assertCanStart();
    const settings = this.deps.getSettings();
    const persist = options.persist ?? true;
    const meetingId = randomUUID();
    const startedAt = this.now();
    const keepRawAudio = options.mode === 'live' && settings.keepRawAudio;
    const rawAudioDir = keepRawAudio ? this.deps.meetingAudioDir(meetingId) : null;

    if (persist) {
      this.deps.store.createMeeting({
        id: meetingId,
        title: options.title,
        scenario: options.scenario,
        startedAt,
        sourceLang: options.sourceLang,
        preferredLang: settings.preferredLang,
        audioDir: rawAudioDir,
        mode: options.mode,
      });
    }

    const session: ActiveSession = { source, persist, meetingId, started: false, heartbeat: null };
    this.active = session;
    this.setState({
      status: 'starting',
      mode: options.mode,
      meetingId,
      scenario: options.scenario,
      sourceLang: options.sourceLang,
      startedAt,
      keepingRawAudio: keepRawAudio,
      error: null,
    });

    // M4: the meeting's own terms plus the global glossary. Only live sessions recognise speech.
    let keyterms = { terms: options.keyterms ?? [], soundsLike: {} as Record<string, string[]> };
    if (options.mode === 'live' && this.deps.sessionKeyterms) {
      try {
        keyterms = this.deps.sessionKeyterms(persist ? meetingId : null, options.keyterms ?? []);
      } catch (err) {
        // A glossary problem must never keep a meeting from starting.
        log.warn('could not read the glossary for this session', err);
      }
    }
    const ctx: SessionContext = {
      meetingId,
      scenario: options.scenario,
      sourceLang: options.sourceLang,
      preferredLang: settings.preferredLang,
      keyterms: keyterms.terms,
      keytermSoundsLike: keyterms.soundsLike,
      rawAudioDir,
    };
    const isCurrent = (): boolean => this.active === session;
    const sink: TranscriptSink = {
      emit: (event) => {
        // Also while stopping: a provider flushes its last finals during stop().
        if (isCurrent() || this.draining === session) this.dispatch(event, persist);
      },
      status: (status) => {
        if (isCurrent() && (this.snapshot.status === 'listening' || this.snapshot.status === 'reconnecting')) {
          if (this.snapshot.status !== status) this.setState({ ...this.snapshot, status });
        }
      },
      end: () => {
        if (isCurrent()) void this.finish(null);
      },
      fail: (error) => {
        if (isCurrent()) void this.finish(error);
      },
    };

    try {
      await source.start(ctx, sink);
    } catch (err) {
      log.error('session failed to start', err);
      if (isCurrent()) await this.finish(toSessionError(err));
      return this.snapshot;
    }
    // The source may already have ended or failed while starting.
    if (isCurrent() && this.snapshot.status === 'starting') {
      session.started = true;
      if (persist) {
        // If the process dies, the meeting is closed at its last heartbeat on the next launch.
        const beat = (): void => {
          try {
            this.deps.store.touchMeeting(meetingId, this.now());
          } catch (err) {
            log.warn('could not record the session heartbeat', err);
          }
        };
        beat();
        session.heartbeat = setInterval(beat, HEARTBEAT_MS);
        session.heartbeat.unref?.();
      }
      this.setState({ ...this.snapshot, status: 'listening' });
    }
    return this.snapshot;
  }

  /** Stops the running session and resolves when it has fully stopped. No-op when none is running. */
  async stop(): Promise<SessionSnapshot> {
    await this.finish(null);
    return this.snapshot;
  }

  /** Renames a speaker in any meeting (running or saved) and tells every window. */
  renameSpeaker(req: RenameSpeakerRequest): void {
    const displayName = req.displayName?.trim() || null;
    const known = this.deps.store.renameSpeaker(req.meetingId, req.speakerKey, displayName);
    const unpersistedSession = this.active?.meetingId === req.meetingId && !this.active.persist;
    if (!known && !unpersistedSession) throw new Error('Unknown speaker.');
    this.deps.broadcast({
      type: 'speaker.renamed',
      meetingId: req.meetingId,
      speakerKey: req.speakerKey,
      displayName,
    });
  }

  /**
   * M4 "this is me": marks a speaker as the user for that meeting (taking the
   * mark from whoever had it), or unmarks them, and tells every window.
   * In an Online meeting the microphone is always the user and cannot be changed.
   */
  setSelfSpeaker(req: SetSelfSpeakerRequest): void {
    const meeting = this.deps.store.getMeeting(req.meetingId);
    if (!meeting) throw new Error('Unknown meeting.');
    if (meeting.scenario === 'online') throw new Error('In an online meeting your microphone is always "Me".');
    const speakers = this.deps.store.listSpeakers(req.meetingId);
    const target = speakers.find((s) => s.speakerKey === req.speakerKey);
    if (!target) throw new Error('Unknown speaker.');
    if (target.isSelf === req.isSelf) return;
    this.deps.store.setSelfSpeaker(req.meetingId, req.isSelf ? req.speakerKey : null);
    this.deps.broadcast({ type: 'speaker.selfChanged', meetingId: req.meetingId, speakerKey: req.isSelf ? req.speakerKey : null });
  }

  /** Deletes a meeting, its transcript data and its kept audio in one action. */
  async deleteMeeting(id: MeetingId): Promise<void> {
    if ((this.active ?? this.draining)?.meetingId === id) {
      throw new Error('Stop the session before deleting its meeting.');
    }
    const meeting = this.deps.store.getMeeting(id);
    if (!meeting) return;
    this.deps.store.deleteMeeting(id);
    // Always the directory derived from the id, never a path read back from the database.
    await rm(this.deps.meetingAudioDir(id), { recursive: true, force: true });
  }

  private assertCanStart(): void {
    if (this.active || this.draining) throw new Error('A session is already running.');
  }

  private dispatch(event: TranscriptEvent, persist: boolean): void {
    if (persist) {
      try {
        persistEvent(this.deps.store, event);
      } catch (err) {
        // Captions must keep flowing even if the disk write fails.
        log.error(`could not persist ${event.type}`, err);
      }
    }
    this.deps.broadcast(event);
  }

  private finish(error: SessionError | null): Promise<void> {
    const session = this.active;
    // Already stopping (or idle): everyone waits for the same stop.
    if (!session) return this.finishing ?? Promise.resolve();
    // From here on the session can no longer end, fail or change status; it
    // may only deliver what its source flushes while stopping.
    this.active = null;
    this.draining = session;
    if (session.heartbeat) clearInterval(session.heartbeat);
    session.heartbeat = null;
    const base = this.snapshot;
    this.setState({ ...base, status: 'stopping' });

    this.finishing = (async () => {
      try {
        await session.source.stop();
      } catch (err) {
        log.warn('source did not stop cleanly', err);
      }
      this.draining = null; // late sink calls of this session are ignored from now on
      this.finishing = null;
      // A session that never started has nothing to keep: no meeting row, no audio directory.
      const neverStarted = error !== null && !session.started;
      if (session.persist && neverStarted) {
        try {
          this.deps.store.deleteMeeting(session.meetingId);
          await rm(this.deps.meetingAudioDir(session.meetingId), { recursive: true, force: true });
        } catch (err) {
          log.warn('could not remove the meeting of a session that failed to start', err);
        }
      } else if (session.persist) {
        this.deps.store.endMeeting(session.meetingId, this.now());
      }
      if (error) {
        log.error(`session ended with error ${error.code}: ${error.message}`);
        this.setState({
          ...base,
          status: 'error',
          meetingId: neverStarted ? null : base.meetingId,
          keepingRawAudio: false,
          error,
        });
      } else {
        this.setState(IDLE_SESSION);
      }
    })();
    return this.finishing;
  }

  private setState(next: SessionSnapshot): void {
    this.snapshot = next;
    this.deps.broadcast({ type: 'session.state', session: next });
  }
}

function defaultTitle(at: number): string {
  // ISO date and 24h time: unambiguous in every locale.
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `Meeting ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
