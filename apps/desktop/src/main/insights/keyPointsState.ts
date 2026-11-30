/**
 * The key-points state and the one way it changes: a validated patch applied
 * by this code. The model never rewrites the state; it only proposes items to
 * add, reword or remove. That is what keeps the ids of untouched items stable
 * (the panel diffs by id) and makes it impossible for a bad answer to corrupt
 * what is stored. Pure: no store, no model.
 */
import type { ActionItem, KeyPoint, KeyPointsState, SpeakerKey, UtteranceId } from '@shared/domain';
import { KEY_POINTS } from './config';

export type AddOp =
  | { type: 'point'; speaker: SpeakerKey; text: string; sources: UtteranceId[] }
  | { type: 'decision'; text: string; sources: UtteranceId[] }
  | { type: 'action'; owner: SpeakerKey | null; text: string; due: string | null; sources: UtteranceId[] };

export type UpdateOp = {
  id: string;
  text: string;
  sources: UtteranceId[];
  /** Action items only; undefined leaves the value as it is. */
  owner?: SpeakerKey | null;
  due?: string | null;
};

export type KeyPointsPatch = { add: AddOp[]; update: UpdateOp[]; remove: string[] };

export const EMPTY_PATCH: KeyPointsPatch = { add: [], update: [], remove: [] };

export function emptyKeyPoints(): KeyPointsState {
  return { speakers: {}, decisions: [], actionItems: [] };
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');

function readPoint(value: unknown): KeyPoint | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || typeof v.text !== 'string' || v.text.trim() === '') return null;
  return { id: v.id, text: v.text, sourceUtteranceIds: isStringList(v.sourceUtteranceIds) ? v.sourceUtteranceIds : [] };
}

/**
 * Reads a stored state defensively: anything that is not a well-formed item is
 * dropped, so a damaged row can never break the panel or a later update.
 */
export function readKeyPoints(value: unknown): KeyPointsState {
  const state = emptyKeyPoints();
  if (typeof value !== 'object' || value === null) return state;
  const v = value as Record<string, unknown>;
  if (typeof v.speakers === 'object' && v.speakers !== null) {
    for (const [key, entry] of Object.entries(v.speakers as Record<string, unknown>)) {
      const raw = (entry as { points?: unknown } | null)?.points;
      const points = Array.isArray(raw) ? raw.map(readPoint).filter((p): p is KeyPoint => p !== null) : [];
      if (points.length > 0) state.speakers[key] = { points };
    }
  }
  if (Array.isArray(v.decisions)) state.decisions = v.decisions.map(readPoint).filter((p): p is KeyPoint => p !== null);
  if (Array.isArray(v.actionItems)) {
    for (const raw of v.actionItems) {
      const point = readPoint(raw);
      if (!point) continue;
      const r = raw as Record<string, unknown>;
      state.actionItems.push({
        id: point.id,
        text: point.text,
        owner: typeof r.owner === 'string' ? r.owner : null,
        due: typeof r.due === 'string' && r.due.trim() !== '' ? r.due : null,
        sourceUtteranceIds: point.sourceUtteranceIds,
      });
    }
  }
  const cursor = v.cursor as { through?: unknown; seq?: unknown } | undefined;
  if (cursor && Number.isFinite(cursor.through) && Number.isFinite(cursor.seq)) {
    state.cursor = { through: Number(cursor.through), seq: Number(cursor.seq) };
  }
  // M4: a rendering in another language says what it was made from.
  const rendering = v.rendering as { from?: unknown; of?: unknown } | undefined;
  if (rendering && typeof rendering.from === 'string' && typeof rendering.of === 'object' && rendering.of !== null) {
    const of: Record<string, string> = {};
    for (const [id, print] of Object.entries(rendering.of as Record<string, unknown>)) if (typeof print === 'string') of[id] = print;
    state.rendering = { from: rendering.from, of };
  }
  return state;
}

/** Every item id in the state. */
export function itemIds(state: KeyPointsState): Set<string> {
  const ids = new Set<string>();
  for (const { points } of Object.values(state.speakers)) for (const p of points) ids.add(p.id);
  for (const d of state.decisions) ids.add(d.id);
  for (const a of state.actionItems) ids.add(a.id);
  return ids;
}

export function countItems(state: KeyPointsState): number {
  return itemIds(state).size;
}

function mergeSources(existing: readonly UtteranceId[], added: readonly UtteranceId[]): UtteranceId[] {
  const merged = [...new Set([...existing, ...added])];
  // The newest sentences are the ones a click should lead to when there are too many.
  return merged.slice(-KEY_POINTS.maxSources);
}

/** The highest number already used in an id like `p12`, for states stored without a cursor. */
function highestSeq(state: KeyPointsState): number {
  let max = 0;
  for (const id of itemIds(state)) {
    const n = Number(/(\d+)$/.exec(id)?.[1] ?? 0);
    if (n > max) max = n;
  }
  return max;
}

/**
 * Applies a patch and records how far into the transcript the state now
 * reaches. Guarantees, whatever the patch contains:
 *  - an item that is not named keeps its id, its text and its place;
 *  - a new item goes to the END of its list and gets an id never used before;
 *  - ids are never reused, also not after a removal.
 * Ops that name an unknown id are ignored. The input state is not modified.
 */
export function applyKeyPointsPatch(state: KeyPointsState, patch: KeyPointsPatch, through: number): KeyPointsState {
  let seq = Math.max(state.cursor?.seq ?? 0, highestSeq(state));
  const updates = new Map(patch.update.map((op) => [op.id, op]));
  // An item that is both reworded and removed is kept: losing content is the worse mistake.
  const removed = new Set(patch.remove.filter((id) => !updates.has(id)));

  const revise = <T extends KeyPoint | ActionItem>(item: T): T => {
    const op = updates.get(item.id);
    if (!op) return item;
    const next = { ...item, text: op.text, sourceUtteranceIds: mergeSources(item.sourceUtteranceIds ?? [], op.sources) };
    if ('owner' in item) {
      const action = next as ActionItem;
      if (op.owner !== undefined) action.owner = op.owner;
      if (op.due !== undefined) action.due = op.due;
    }
    return next;
  };
  const keep = <T extends KeyPoint | ActionItem>(items: readonly T[]): T[] => items.filter((item) => !removed.has(item.id)).map(revise);

  const speakers: KeyPointsState['speakers'] = {};
  for (const [key, { points }] of Object.entries(state.speakers)) speakers[key] = { points: keep(points) };
  const decisions = keep(state.decisions);
  const actionItems = keep(state.actionItems);

  const same = (a: string, b: string): boolean => a.trim() === b.trim();
  for (const op of patch.add) {
    const sourceUtteranceIds = op.sources.slice(0, KEY_POINTS.maxSources);
    if (op.type === 'point') {
      const list = (speakers[op.speaker] ??= { points: [] }).points;
      if (list.some((p) => same(p.text, op.text))) continue;
      list.push({ id: `p${++seq}`, text: op.text, sourceUtteranceIds });
    } else if (op.type === 'decision') {
      if (decisions.some((d) => same(d.text, op.text))) continue;
      decisions.push({ id: `d${++seq}`, text: op.text, sourceUtteranceIds });
    } else {
      if (actionItems.some((a) => same(a.text, op.text))) continue;
      actionItems.push({ id: `a${++seq}`, owner: op.owner, text: op.text, due: op.due, sourceUtteranceIds });
    }
  }
  // A speaker whose every point was removed no longer has a section.
  for (const key of Object.keys(speakers)) if (speakers[key]!.points.length === 0) delete speakers[key];

  return { speakers, decisions, actionItems, cursor: { through: Math.max(through, state.cursor?.through ?? 0), seq } };
}
