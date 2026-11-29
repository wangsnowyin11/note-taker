import { readFile } from 'node:fs/promises';
import { SCENARIOS, type MeetingId, type Scenario } from '@shared/domain';
import { isAppEventType, type TranscriptEvent } from '@shared/events';
import { REPLAY_FORMAT_VERSION, type ReplayHeader, type ReplayRecord } from '@shared/replay';

export type ReplayLog = {
  header: ReplayHeader;
  records: ReplayRecord[];
};

/**
 * Parses a replay log (format: `src/shared/replay.ts`). Throws with the line
 * number on malformed input. `session.state` lines are dropped: the
 * SessionController produces session state itself.
 */
export function parseReplayLog(text: string): ReplayLog {
  let header: ReplayHeader = { replay: REPLAY_FORMAT_VERSION };
  const records: ReplayRecord[] = [];
  let lastAtMs = 0;
  let sawContent = false;

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('//')) return;
    const where = `replay log line ${index + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`${where}: not valid JSON`);
    }
    if (typeof value !== 'object' || value === null) throw new Error(`${where}: expected an object`);
    const obj = value as Record<string, unknown>;

    if ('replay' in obj) {
      if (sawContent) throw new Error(`${where}: the header must be the first line`);
      if (obj.replay !== REPLAY_FORMAT_VERSION) throw new Error(`${where}: unsupported replay version`);
      if (obj.scenario !== undefined && !SCENARIOS.includes(obj.scenario as Scenario)) {
        throw new Error(`${where}: unknown scenario`);
      }
      header = obj as ReplayHeader;
      sawContent = true;
      return;
    }
    sawContent = true;

    const { atMs, event } = obj;
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs < 0) {
      throw new Error(`${where}: "atMs" must be a non-negative number`);
    }
    if (atMs < lastAtMs) throw new Error(`${where}: "atMs" goes backwards (${atMs} after ${lastAtMs})`);
    if (typeof event !== 'object' || event === null || !isAppEventType((event as { type?: unknown }).type)) {
      throw new Error(`${where}: "event" is not a known contract event`);
    }
    lastAtMs = atMs;
    // Not transcript events: only the app itself emits these.
    if (['session.state', 'meeting.renamed'].includes((event as { type: string }).type)) return;
    records.push({ atMs, event: event as TranscriptEvent });
  });

  return { header, records };
}

export async function loadReplayLog(file: string): Promise<ReplayLog> {
  return parseReplayLog(await readFile(file, 'utf8'));
}

/**
 * Rewrites the log-local ids of an event so they belong to this run's meeting:
 * the meeting id is replaced and every turn / utterance id is prefixed with
 * it. Replaying one log twice therefore yields two independent meetings.
 */
export function rebaseEvent(event: TranscriptEvent, meetingId: MeetingId): TranscriptEvent {
  const id = (local: string): string => `${meetingId}/${local}`;
  switch (event.type) {
    case 'turn.started':
      return { ...event, meetingId, turn: { ...event.turn, id: id(event.turn.id), meetingId } };
    case 'utterance.partial':
      return { ...event, meetingId, turnId: id(event.turnId) };
    case 'utterance.final':
      return {
        ...event,
        meetingId,
        turnId: id(event.turnId),
        utterance: { ...event.utterance, id: id(event.utterance.id), turnId: id(event.utterance.turnId) },
      };
    case 'speaker.renamed':
      return { ...event, meetingId };
    case 'translation.requested':
      return { ...event, meetingId, turnId: id(event.turnId), utteranceIds: event.utteranceIds.map(id) };
    case 'translation.delta':
      return { ...event, meetingId, turnId: id(event.turnId), utteranceId: id(event.utteranceId) };
    case 'keypoints.updated': {
      const point = <T extends { sourceUtteranceIds: string[] }>(p: T): T => ({
        ...p,
        sourceUtteranceIds: p.sourceUtteranceIds.map(id),
      });
      return {
        ...event,
        meetingId,
        state: {
          speakers: Object.fromEntries(
            Object.entries(event.state.speakers).map(([key, value]) => [key, { points: value.points.map(point) }]),
          ),
          decisions: event.state.decisions.map(point),
          actionItems: event.state.actionItems,
        },
      };
    }
    default:
      return event satisfies never;
  }
}
