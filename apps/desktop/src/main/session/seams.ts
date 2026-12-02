/**
 * Seams between the SessionController (workstream C) and the live pipeline
 * (workstream D). D implements `AudioSource`, `SttProvider` and
 * `TranscriptAssembler` in `src/main/audio`, `src/main/stt` and
 * `src/main/pipeline`, and hands them over through one `PipelineFactory`
 * (see `src/main/pipeline/index.ts`). Nothing else needs to change.
 */
import type { MeetingId, Scenario, SessionError } from '@shared/domain';
import type { TranscriptEvent } from '@shared/events';
import type { LangCode, SourceLangSetting } from '@shared/lang';
import type { SttProvider, SttSegment } from '@shared/stt';

/** Everything a session's components may need to know about the session. */
export type SessionContext = {
  meetingId: MeetingId;
  scenario: Scenario;
  /** Passed to `SttProvider.start` as `language`. */
  sourceLang: SourceLangSetting;
  preferredLang: LangCode;
  keyterms: string[];
  /** M4: pronunciations of some key terms (term -> spellings), from glossary notes. */
  keytermSoundsLike?: Record<string, string[]>;
  /**
   * Where to write `ch0.wav` / `ch1.wav` when the user turned on
   * `keepRawAudio`; null when raw audio must NOT be kept. The directory does
   * not exist yet. Whoever writes there must create it.
   */
  rawAudioDir: string | null;
};

/** An error with a stable code the UI can act on. Throw or report these from pipeline code. */
export class PipelineError extends Error {
  constructor(
    readonly code: SessionError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'PipelineError';
  }
}

export function toSessionError(err: unknown, fallback: SessionError['code'] = 'internal'): SessionError {
  if (err instanceof PipelineError) return { code: err.code, message: err.message };
  return { code: fallback, message: err instanceof Error ? err.message : String(err) };
}

/* ------------------------------------------------------------------ audio */

/** One 20 ms frame of the audio helper's stream protocol v1. */
export type AudioFrame = {
  /** 0 = microphone, 1 = system audio. */
  channel: number;
  /** Milliseconds since capture start, of the first sample. Shared clock across channels. */
  timestampMs: number;
  /** 640 bytes: 320 samples of 16 kHz mono s16le. */
  pcm: Buffer;
};

/** A channel-255 JSON event of the helper (`started`, `device-changed`, ...), passed through as is. */
export type AudioSourceEvent = { event: string; [field: string]: unknown };

/** Captures audio. The real one spawns `native/audio-helper` (workstream D). */
export interface AudioSource {
  /**
   * Resolves once capture is running. Rejects with a `PipelineError`
   * (`mic-permission`, `system-audio-permission`, `audio-failed`).
   */
  start(opts: { scenario: Scenario }): Promise<void>;
  /** Stops capture. Safe to call twice, and before `start` resolved. */
  stop(): Promise<void>;
  onFrame(cb: (frame: AudioFrame) => void): void;
  onEvent(cb: (event: AudioSourceEvent) => void): void;
  /** Capture died after a successful start. The session ends with this error. */
  onError(cb: (err: PipelineError) => void): void;
}

/* -------------------------------------------------------------------- stt */

/**
 * Optional additions a provider adapter may implement on top of the shared
 * `SttProvider` contract, so the session can show "reconnecting" and stop on
 * a fatal error. Both are optional; a provider without them is assumed healthy.
 */
export interface SttProviderHooks {
  /** `reconnecting` while the socket is down and audio is being buffered; `connected` when it is back. */
  onStatus?(cb: (status: 'connected' | 'reconnecting') => void): void;
  /** The provider gave up (bad key: `stt-auth`; anything else: `stt-failed`). */
  onError?(cb: (err: PipelineError) => void): void;
}
export type SessionSttProvider = SttProvider & SttProviderHooks;

/* -------------------------------------------------------------- assembler */

/**
 * Turns raw STT segments into the stable units of the event contract
 * (TECH_DESIGN 3.3). Implementations must uphold the rules documented at the
 * top of `src/shared/events.ts`: `turn.started` before its utterances, finals
 * never change, one `sourceLang` per turn, one in-progress line per turn.
 * The assembler mints the turn and utterance ids (e.g. `randomUUID()`).
 */
export interface TranscriptAssembler {
  /** Receives every provider segment, partial and final, in arrival order. */
  push(segment: SttSegment): void;
  /** Called once when the session stops: clear in-progress lines, emit nothing that could change later. */
  flush(): void;
  onEvent(cb: (event: TranscriptEvent) => void): void;
}

/** What workstream D provides. One instance per app; each method is called once per session. */
export interface PipelineFactory {
  createAudioSource(ctx: SessionContext): AudioSource;
  /** Reads its API key from secure storage itself; throws `PipelineError('stt-auth', ...)` if missing. */
  createSttProvider(ctx: SessionContext): SessionSttProvider;
  createAssembler(ctx: SessionContext): TranscriptAssembler;
}

/* ------------------------------------------------- source of a transcript */

/** Where a `TranscriptSource` sends what it produces. Provided by the SessionController. */
export type TranscriptSink = {
  /** Persist and broadcast one event. */
  emit(event: TranscriptEvent): void;
  /** Report connection health while running. */
  status(status: 'listening' | 'reconnecting'): void;
  /** The source finished by itself (end of a replay log). The session stops normally. */
  end(): void;
  /** The source failed. The session stops with this error. */
  fail(error: SessionError): void;
};

/**
 * Anything that produces a session's transcript events. Two implementations:
 * `LiveSource` (audio -> STT -> assembler) and `ReplaySource` (a saved log).
 * The controller treats both identically; that is what makes replay a faithful
 * stand-in for a live meeting.
 */
export interface TranscriptSource {
  /** Resolves when the source is running; rejects if it cannot start. */
  start(ctx: SessionContext, sink: TranscriptSink): Promise<void>;
  /** Stops producing. No `sink` call may happen after this resolves. */
  stop(): Promise<void>;
}
