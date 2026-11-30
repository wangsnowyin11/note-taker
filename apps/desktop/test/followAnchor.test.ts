import { describe, expect, it } from 'vitest';
import type { Turn, Utterance } from '@shared/domain';
import { classifyTurnsChange, resolveAnchor, type AnchorInput } from '../src/renderer/src/lib/followAnchor';
import type { TurnView } from '../src/renderer/src/state/transcript';

const turn = (id: string): Turn => ({ id, meetingId: 'm', speakerKey: 'ch1:0', sourceLang: 'en', startMs: 0, endMs: null, displayLang: 'source' });
const utt = (id: string, turnId: string): Utterance => ({ id, turnId, startMs: 0, endMs: 1, text: 'Text.' });
const view = (id: string, sentences = 1, partial = ''): TurnView => ({
  turn: turn(id),
  utterances: Array.from({ length: sentences }, (_, i) => utt(`${id}-u${i}`, id)),
  partial,
});

describe('what changed in the caption list', () => {
  const a = view('a');
  const b = view('b');
  const c = view('c');

  it('sees nothing when no turn changed', () => {
    expect(classifyTurnsChange([a, b], [a, b]).kind).toBe('none');
    const same = [a, b];
    expect(classifyTurnsChange(same, same)).toEqual({ kind: 'none', lastTurnChanged: false });
  });

  it('calls a new turn, a new sentence or a new in-progress line a caption change', () => {
    expect(classifyTurnsChange([a, b], [a, b, c])).toEqual({ kind: 'caption', lastTurnChanged: true });
    expect(classifyTurnsChange([a, b], [a, { ...b, utterances: [...b.utterances, utt('n', 'b')] }]).kind).toBe('caption');
    expect(classifyTurnsChange([a, b], [a, { ...b, partial: 'and then' }]).kind).toBe('caption');
    expect(classifyTurnsChange([a, b], [{ ...a, partial: 'earlier turn still talking' }, b])).toEqual({ kind: 'caption', lastTurnChanged: false });
    expect(classifyTurnsChange([a, b], [a]).kind).toBe('caption'); // another meeting
  });

  it('calls a switch of the shown language, or a translation arriving, a display change', () => {
    const translated: TurnView = { ...a, turn: { ...a.turn, displayLang: 'preferred' } };
    expect(classifyTurnsChange([a, b, c], [translated, b, c])).toEqual({ kind: 'display', lastTurnChanged: false });
    const streaming: TurnView = { ...c, translations: {} };
    expect(classifyTurnsChange([a, b, c], [a, b, streaming])).toEqual({ kind: 'display', lastTurnChanged: true });
  });

  it('lets the caption win when both happen in one step', () => {
    const translated: TurnView = { ...a, turn: { ...a.turn, displayLang: 'preferred' } };
    expect(classifyTurnsChange([a, b], [translated, { ...b, partial: 'new words' }]).kind).toBe('caption');
  });
});

describe('where the list stands after a height change', () => {
  const base: AnchorInput = { following: true, mode: 'pin', holdOnLastTurn: false, lastTop: 1000, maxTop: 1000, slack: 0 };

  it('follows new caption text to the bottom', () => {
    expect(resolveAnchor({ ...base, maxTop: 1028 })).toEqual({ top: 1028, slack: 0 });
    expect(resolveAnchor({ ...base, maxTop: 0, lastTop: 0 })).toEqual({ top: 0, slack: 0 });
  });

  it('M2-D-07: a turn above the last one grows at the live edge: the position is left alone, so nothing above it moves', () => {
    expect(resolveAnchor({ ...base, mode: 'hold', maxTop: 1028 })).toEqual({ top: null, slack: 0 });
  });

  it('M2-D-07: a turn shrinks at the live edge: the position is kept by leaving room under the last line', () => {
    expect(resolveAnchor({ ...base, mode: 'hold', maxTop: 972 })).toEqual({ top: 1000, slack: 28 });
    // The same turn grows back: the room is given up again, still without moving.
    expect(resolveAnchor({ ...base, mode: 'hold', maxTop: 1000, slack: 28 })).toEqual({ top: null, slack: 0 });
  });

  it('new caption text first fills the room a shortened turn left, and scrolls only once it is used up', () => {
    expect(resolveAnchor({ ...base, mode: 'pin', maxTop: 990, slack: 28 })).toEqual({ top: 1000, slack: 10 });
    expect(resolveAnchor({ ...base, mode: 'pin', maxTop: 1018, slack: 10 })).toEqual({ top: 1018, slack: 0 });
  });

  it('follows the last turn when it is the one that grew: it is the live edge itself', () => {
    expect(resolveAnchor({ ...base, mode: 'hold', holdOnLastTurn: true, maxTop: 1028 })).toEqual({ top: 1028, slack: 0 });
    expect(resolveAnchor({ ...base, mode: 'hold', holdOnLastTurn: true, maxTop: 972 })).toEqual({ top: 1000, slack: 28 });
    expect(resolveAnchor({ ...base, mode: 'hold', holdOnLastTurn: true, maxTop: 1000 })).toEqual({ top: null, slack: 0 });
  });

  it('never moves a list the user is reading further up, and never fights their scrolling', () => {
    const paused: AnchorInput = { ...base, following: false, lastTop: 400, maxTop: 1000 };
    expect(resolveAnchor({ ...paused, maxTop: 1300 })).toEqual({ top: null, slack: 0 }); // captions keep arriving below
    expect(resolveAnchor({ ...paused, mode: 'hold', maxTop: 972 })).toEqual({ top: null, slack: 0 });
    expect(resolveAnchor({ ...paused, mode: 'hold', holdOnLastTurn: true, maxTop: 1028 })).toEqual({ top: null, slack: 0 });
  });

  it('a saved transcript read at its very end keeps its place when a turn above gets shorter', () => {
    expect(resolveAnchor({ ...base, following: false, mode: 'hold', lastTop: 1000, maxTop: 944 })).toEqual({ top: 1000, slack: 56 });
  });
});
