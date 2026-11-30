import { describe, expect, it } from 'vitest';
import type { NotesEntry, StoredBookmark, UiEvent } from '@shared/index';
import { parseInline, parseMarkdown } from '../src/renderer/src/lib/markdown';
import { bookmarksReducer, NO_BOOKMARKS, NO_NOTES, notesReducer } from '../src/renderer/src/state/afterMeeting';

const mark = (id: number, atMs: number, label = ''): StoredBookmark => ({ meetingId: 'm1', atMs, label, id });
const changed = (bookmarks: StoredBookmark[], meetingId = 'm1'): UiEvent => ({ type: 'bookmarks.changed', meetingId, bookmarks });

describe('bookmarks reducer', () => {
  const open = bookmarksReducer(NO_BOOKMARKS, { kind: 'meeting', meetingId: 'm1' });

  it('takes the stored list and each later complete list, in time order', () => {
    const loaded = bookmarksReducer(open, { kind: 'loaded', meetingId: 'm1', bookmarks: [mark(2, 9_000), mark(1, 1_000, 'a')] });
    expect(loaded.bookmarks.map((b) => b.id)).toEqual([1, 2]);
    const added = bookmarksReducer(loaded, { kind: 'event', event: changed([mark(1, 1_000, 'a'), mark(2, 9_000), mark(3, 12_000)]) });
    expect(added.bookmarks.map((b) => b.id)).toEqual([1, 2, 3]);
    const relabelled = bookmarksReducer(added, { kind: 'event', event: changed([mark(1, 1_000, 'price'), mark(3, 12_000)]) });
    expect(relabelled.bookmarks).toEqual([mark(1, 1_000, 'price'), mark(3, 12_000)]);
  });

  it('is idempotent, and keeps its identity when nothing changed', () => {
    const event = changed([mark(1, 1_000)]);
    const once = bookmarksReducer(open, { kind: 'event', event });
    expect(bookmarksReducer(once, { kind: 'event', event })).toBe(once);
    // The stored list arriving after the event that already carried it changes nothing.
    expect(bookmarksReducer(once, { kind: 'loaded', meetingId: 'm1', bookmarks: [mark(1, 1_000)] })).toBe(once);
  });

  it('ignores another meeting, other events, and a bookmark without an id', () => {
    expect(bookmarksReducer(open, { kind: 'event', event: changed([mark(1, 1)], 'm2') })).toBe(open);
    expect(bookmarksReducer(open, { kind: 'event', event: { type: 'overlay.state', state: { visible: true } } })).toBe(open);
    expect(bookmarksReducer(open, { kind: 'loaded', meetingId: 'm2', bookmarks: [mark(1, 1)] })).toBe(open);
    expect(bookmarksReducer(open, { kind: 'loaded', meetingId: 'm1', bookmarks: [{ meetingId: 'm1', atMs: 1, label: '' }] }).bookmarks).toEqual([]);
    // Another meeting starts empty.
    const loaded = bookmarksReducer(open, { kind: 'event', event: changed([mark(1, 1)]) });
    expect(bookmarksReducer(loaded, { kind: 'meeting', meetingId: 'm2' })).toEqual({ meetingId: 'm2', bookmarks: [] });
    expect(bookmarksReducer(loaded, { kind: 'meeting', meetingId: 'm1' })).toBe(loaded);
  });
});

describe('notes reducer', () => {
  const entry = (patch: Partial<NotesEntry>): NotesEntry => ({ lang: 'zh-Hans', state: 'done', markdown: '## 总结', updatedAt: 5, ...patch });
  const progress = (e: NotesEntry, meetingId = 'm1'): UiEvent => ({ type: 'notes.progress', meetingId, entry: e });
  const open = notesReducer(NO_NOTES, { kind: 'meeting', meetingId: 'm1' });

  it('follows a run from the first word to the stored notes', () => {
    let state = notesReducer(open, { kind: 'loaded', view: { meetingId: 'm1', entries: [] } });
    expect(state).toMatchObject({ loaded: true, entries: {} });
    state = notesReducer(state, { kind: 'event', event: progress(entry({ state: 'generating', markdown: '', updatedAt: null })) });
    state = notesReducer(state, { kind: 'event', event: progress(entry({ state: 'generating', markdown: '## 总', updatedAt: null })) });
    expect(state.entries['zh-hans']).toMatchObject({ state: 'generating', markdown: '## 总' });
    state = notesReducer(state, { kind: 'event', event: progress(entry({ markdown: '## 总结\n\n- 要点' })) });
    expect(state.entries['zh-hans']).toMatchObject({ state: 'done', markdown: '## 总结\n\n- 要点', updatedAt: 5 });
  });

  it('keeps a run it already hears about when the stored view arrives late', () => {
    const running = notesReducer(open, { kind: 'event', event: progress(entry({ state: 'generating', markdown: '## New', updatedAt: null })) });
    const loaded = notesReducer(running, { kind: 'loaded', view: { meetingId: 'm1', entries: [entry({ markdown: '## Old' }), entry({ lang: 'en', markdown: '## Summary' })] } });
    expect(loaded.entries['zh-hans']!.markdown).toBe('## New');
    expect(loaded.entries.en!.markdown).toBe('## Summary');
    expect(loaded.loaded).toBe(true);
  });

  it('keeps languages apart, shows a failure with the old text, and ignores other meetings', () => {
    let state = notesReducer(open, { kind: 'loaded', view: { meetingId: 'm1', entries: [entry({})] } });
    state = notesReducer(state, { kind: 'event', event: progress(entry({ lang: 'en', state: 'generating', markdown: 'Sum', updatedAt: null })) });
    expect(Object.keys(state.entries).sort()).toEqual(['en', 'zh-hans']);
    const failed = entry({ state: 'failed', error: { code: 'usage-limit', message: 'Limit reached.' } });
    state = notesReducer(state, { kind: 'event', event: progress(failed) });
    expect(state.entries['zh-hans']).toEqual(failed);
    expect(notesReducer(state, { kind: 'event', event: progress(entry({ markdown: 'x' }), 'm2') })).toBe(state);
    expect(notesReducer(state, { kind: 'loaded', view: { meetingId: 'm2', entries: [] } })).toBe(state);
    expect(notesReducer(state, { kind: 'meeting', meetingId: 'm2' })).toEqual({ meetingId: 'm2', entries: {}, loaded: false });
  });
});

describe('markdown reader', () => {
  it('reads the shape notes come in: headings, bullets, bold owners and citation links', () => {
    const blocks = parseMarkdown('## 总结\n\n会议讨论了发布日期。\n最后决定推迟。\n\n## 行动项\n\n- **Sarah**：通知销售团队 [0:42](#u-abc)\n- 更新计划\n');
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'heading', 'list']);
    expect(blocks[1]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '会议讨论了发布日期。 最后决定推迟。' }] });
    const list = blocks[3] as Extract<(typeof blocks)[number], { type: 'list' }>;
    expect(list.ordered).toBe(false);
    expect(list.items[0]!.content).toEqual([
      { type: 'strong', children: [{ type: 'text', text: 'Sarah' }] },
      { type: 'text', text: '：通知销售团队 ' },
      { type: 'link', href: '#u-abc', children: [{ type: 'text', text: '0:42' }] },
    ]);
  });

  it('nests lists by indentation and reads numbered lists and continuation lines', () => {
    const blocks = parseMarkdown('1. First\n   continued here\n2. Second\n   - inner a\n   - inner b\n- back at the top level\n');
    const list = blocks[0] as Extract<(typeof blocks)[number], { type: 'list' }>;
    expect(list.ordered).toBe(true);
    expect(list.items.map((i) => i.content.map((c) => (c.type === 'text' ? c.text : '')).join(''))).toEqual(['First continued here', 'Second', 'back at the top level']);
    expect(list.items[1]!.children[0]).toMatchObject({ type: 'list', ordered: false, items: [{}, {}] });
  });

  it('treats anything else as text: no HTML, no images, no surprises', () => {
    expect(parseMarkdown('<script>alert(1)</script>')).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: '<script>alert(1)</script>' }] }]);
    expect(parseInline('a * b * c and snake_case_name and 2*3')).toEqual([{ type: 'text', text: 'a * b * c and snake_case_name and 2*3' }]);
    expect(parseInline('`code` and *em* and [x](javascript:alert(1))').map((n) => n.type)).toEqual(['code', 'text', 'em', 'text', 'link', 'text']);
    expect(parseMarkdown('---')).toEqual([{ type: 'rule' }]);
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown('###### deep')[0]).toMatchObject({ type: 'heading', level: 4 });
  });
});
