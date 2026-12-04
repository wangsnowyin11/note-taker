// @vitest-environment jsdom
/** M4: the Glossary section of Settings, a meeting's own terms, and the "This is me" action. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GlossaryEntry, GlossaryView, NoteTakerApi, Speaker } from '@shared/index';
import { GlossarySettings, keytermLimitNote } from './GlossarySettings';
import { MeetingTerms } from './MeetingTerms';
import { SessionBar } from './SessionBar';
import { SpeakerLabel } from './SpeakerLabel';
import { IDLE_SESSION } from '@shared/index';

afterEach(cleanup);

/** A glossary held in memory behind the real command shapes. */
function fakeGlossary(initial: Partial<GlossaryView> = {}) {
  let n = 0;
  const state: GlossaryView = { entries: [], meetingEntries: [], suggestions: [], ...initial };
  const view = (): GlossaryView => ({ entries: [...state.entries], meetingEntries: [...state.meetingEntries], suggestions: [...state.suggestions] });
  const api = {
    get: vi.fn(async () => view()),
    add: vi.fn(async (req: { term: string; note?: string; meetingId?: string | null; replaceSpelling?: boolean }) => {
      // As the main process does (M4-D-05): a term that differs only in case is the same entry; its spelling changes only on request.
      const scope = req.meetingId ? state.meetingEntries : state.entries;
      const existing = scope.find((e) => e.term.toLowerCase() === req.term.trim().toLowerCase());
      if (existing) {
        const typed = req.term.trim();
        if (req.replaceSpelling) existing.term = typed;
        if (req.note !== undefined) existing.note = req.note.trim();
        return { ...existing, updatedExisting: true as const, ...(existing.term !== typed ? { typedSpelling: typed } : {}) };
      }
      const entry: GlossaryEntry = { id: `g${++n}`, term: req.term.trim(), note: (req.note ?? '').trim(), ...(req.meetingId ? { meetingId: req.meetingId } : {}) };
      (req.meetingId ? state.meetingEntries : state.entries).push(entry);
      state.suggestions = state.suggestions.filter((name) => name !== entry.term);
      return entry;
    }),
    update: vi.fn(async (req: { id: string; term: string; note: string }) => {
      state.entries = state.entries.map((e) => (e.id === req.id ? { ...e, ...req } : e));
      return req;
    }),
    remove: vi.fn(async (id: string) => {
      state.entries = state.entries.filter((e) => e.id !== id);
      state.meetingEntries = state.meetingEntries.filter((e) => e.id !== id);
    }),
    import: vi.fn(async (req: { text: string; mode: 'add' | 'replace' }) => {
      const lines = req.text.split('\n').filter(Boolean);
      if (req.mode === 'replace') state.entries = [];
      for (const line of lines) state.entries.push({ id: `g${++n}`, term: line.split('=')[0]!.trim(), note: (line.split('=')[1] ?? '').trim() });
      return { added: lines.length, updated: 0, skipped: 1, view: view() };
    }),
  };
  return { api: api as unknown as NoteTakerApi['glossary'] & typeof api, state };
}
const settle = (): Promise<void> => act(async () => void (await Promise.resolve()));
const type = (element: Element, value: string): void => void fireEvent.change(element, { target: { value } });

describe('Settings > Glossary', () => {
  it('lists the terms, and adds one with its note', async () => {
    const g = fakeGlossary({ entries: [{ id: 'a', term: 'ARR', note: 'annual recurring revenue; keep as ARR' }] });
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    const list = screen.getByRole('list', { name: 'Glossary terms' });
    expect(within(list).getByText('ARR')).toBeTruthy();
    expect(within(list).getByText('annual recurring revenue; keep as ARR')).toBeTruthy();
    // It says when a change takes effect.
    expect(screen.getByText(/to speech recognition from the next meeting you start/)).toBeTruthy();

    const add = screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    type(screen.getByLabelText('Term'), 'Kestrel');
    type(screen.getByLabelText('Note (optional)'), 'the Q3 project');
    fireEvent.click(add);
    await settle();
    expect(g.api.add).toHaveBeenCalledWith({ term: 'Kestrel', note: 'the Q3 project' });
    expect(within(screen.getByRole('list', { name: 'Glossary terms' })).getByText('Kestrel')).toBeTruthy();
    expect((screen.getByLabelText('Term') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('glossary-count').textContent).toBe('2 of 500 terms.');
  });

  it('edits a term in place (Escape cancels) and deletes one', async () => {
    const g = fakeGlossary({ entries: [{ id: 'a', term: 'ARR', note: '' }, { id: 'b', term: 'Kestrel', note: 'project' }] });
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Edit ARR' }));
    const form = screen.getByRole('form', { name: 'Edit ARR' });
    fireEvent.keyDown(within(form).getByLabelText('Note'), { key: 'Escape' });
    expect(screen.queryByRole('form', { name: 'Edit ARR' })).toBeNull();
    expect(g.api.update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit ARR' }));
    type(within(screen.getByRole('form', { name: 'Edit ARR' })).getByLabelText('Note'), 'annual recurring revenue');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(g.api.update).toHaveBeenCalledWith({ id: 'a', term: 'ARR', note: 'annual recurring revenue' });
    expect(screen.getByText('annual recurring revenue')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Kestrel' }));
    await settle();
    expect(g.api.remove).toHaveBeenCalledWith('b');
    expect(screen.queryByText('Kestrel')).toBeNull();
  });

  it('offers the names given to speakers as one-click terms', async () => {
    const g = fakeGlossary({ suggestions: ['Priya', 'Tom'] });
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '+ Priya' }));
    await settle();
    expect(g.api.add).toHaveBeenCalledWith({ term: 'Priya' });
    expect(screen.queryByRole('button', { name: '+ Priya' })).toBeNull();
    expect(screen.getByRole('button', { name: '+ Tom' })).toBeTruthy();
  });

  it('exports the list as text, and imports text by adding or (after a second click) replacing', async () => {
    const g = fakeGlossary({ entries: [{ id: 'a', term: 'ARR', note: 'revenue' }, { id: 'b', term: 'Kestrel', note: '' }] });
    const { container } = render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    const details = container.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    const text = screen.getByRole('textbox', { name: /One term per line/ }) as HTMLTextAreaElement;
    expect(text.value).toBe('ARR = revenue\nKestrel');

    type(text, 'Nguyen = sounds like: win');
    fireEvent.click(screen.getByRole('button', { name: 'Add these lines' }));
    await settle();
    expect(g.api.import).toHaveBeenLastCalledWith({ text: 'Nguyen = sounds like: win', mode: 'add' });
    expect(screen.getByTestId('glossary-imported').textContent).toBe('1 added, 0 updated, 1 skipped (repeated, or over the limit of 500).');
    // The box now shows the glossary as it is.
    expect(text.value).toBe('ARR = revenue\nKestrel\nNguyen = sounds like: win');

    type(text, 'Only this');
    fireEvent.click(screen.getByRole('button', { name: 'Replace the glossary with this text…' }));
    expect(g.api.import).toHaveBeenCalledTimes(1); // nothing is replaced by the first click
    fireEvent.click(screen.getByRole('button', { name: 'Replace all 3 terms' }));
    await settle();
    expect(g.api.import).toHaveBeenLastCalledWith({ text: 'Only this', mode: 'replace' });
    expect(within(screen.getByRole('list', { name: 'Glossary terms' })).getAllByRole('listitem')).toHaveLength(1);
  });

  it('says which terms the chosen speech provider will not get', async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({ id: `g${i}`, term: i === 0 ? 'x'.repeat(60) : `term ${i}`, note: '' }));
    const g = fakeGlossary({ entries });
    const { rerender } = render(<GlossarySettings api={g.api} provider="assemblyai" />);
    await settle();
    expect(screen.getByTestId('glossary-limit').textContent).toBe(
      'AssemblyAI takes 100 terms of at most 50 characters each: the last 19 terms in this list are not sent to it, and 1 term is too long for it. Terms higher in the list go first. All terms still apply to translation and summaries.',
    );
    // Another provider, another limit: everything fits.
    rerender(<GlossarySettings api={g.api} provider="speechmatics" />);
    expect(screen.queryByTestId('glossary-limit')).toBeNull();
    expect(keytermLimitNote('mock', entries)).toBeNull();
    expect(keytermLimitNote('deepgram', Array.from({ length: 200 }, (_, i) => ({ term: `Kubernetes cluster ${i}` })))).toMatch(/^Deepgram takes about 450 tokens .* the last \d+ terms in this list are not sent to it\./);
  });

  it('shows why a change was refused', async () => {
    const g = fakeGlossary();
    g.api.add.mockRejectedValueOnce(new Error('The glossary is full (500 terms). Remove some first.'));
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    type(screen.getByLabelText('Term'), 'One more');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toContain('The glossary is full');
  });
});

describe('M4-D-05: adding a term that is already saved', () => {
  it('says that the existing term was updated, keeps its spelling, and changes the spelling only when asked', async () => {
    const g = fakeGlossary({ entries: [{ id: 'a', term: 'Zanzibar', note: 'our billing platform' }] });
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    expect(screen.queryByTestId('glossary-add-notice')).toBeNull();

    type(screen.getByLabelText('Term'), 'zanzibar');
    type(screen.getByLabelText('Note (optional)'), 'the new billing platform');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await settle();
    await settle();
    const notice = screen.getByTestId('glossary-add-notice');
    expect(notice.textContent).toContain('Updated the existing term “Zanzibar”.');
    expect(notice.textContent).toContain('Its spelling was kept: it is what speech recognition is given.');
    expect(notice.getAttribute('role')).toBe('status');
    const list = screen.getByRole('list', { name: 'Glossary terms' });
    expect(within(list).getByText('Zanzibar')).toBeTruthy();
    expect(within(list).getByText('the new billing platform')).toBeTruthy();
    expect(g.state.entries).toHaveLength(1);

    fireEvent.click(within(notice).getByRole('button', { name: 'Use “zanzibar” instead' }));
    await settle();
    await settle();
    expect(g.api.add).toHaveBeenLastCalledWith({ term: 'zanzibar', note: 'the new billing platform', replaceSpelling: true });
    expect(within(screen.getByRole('list', { name: 'Glossary terms' })).getByText('zanzibar')).toBeTruthy();
    // Now the spelling is the typed one: updated, with nothing left to ask.
    expect(screen.getByTestId('glossary-add-notice').textContent).toBe('Updated the existing term “zanzibar”.');
  });

  it('adding it again without a note leaves the saved note alone; a new term shows no notice', async () => {
    const g = fakeGlossary({ entries: [{ id: 'a', term: 'Zanzibar', note: 'our billing platform' }] });
    render(<GlossarySettings api={g.api} provider="deepgram" />);
    await settle();
    type(screen.getByLabelText('Term'), 'Zanzibar');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await settle();
    await settle();
    expect(g.api.add).toHaveBeenLastCalledWith({ term: 'Zanzibar' });
    expect(g.state.entries[0]!.note).toBe('our billing platform');
    expect(screen.getByTestId('glossary-add-notice').textContent).toBe('Updated the existing term “Zanzibar”.');
    type(screen.getByLabelText('Term'), 'Kestrel');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await settle();
    await settle();
    expect(screen.queryByTestId('glossary-add-notice')).toBeNull();
  });
});

describe('Terms of one meeting', () => {
  it('before Start: collects terms that go out with Start, and Enter in the field does not start the meeting', () => {
    const onStart = vi.fn();
    render(<SessionBar session={IDLE_SESSION} defaultScenario="room" busy={false} onStart={onStart} onStop={() => {}} />);
    fireEvent.click(screen.getByTestId('terms-button'));
    expect(screen.getByTestId('terms-popover').textContent).toContain('when you press Start');
    const field = screen.getByLabelText(/Term, optionally followed by/);
    type(field, 'Kestrel = the Q3 project');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onStart).not.toHaveBeenCalled();
    type(field, 'Nguyen');
    fireEvent.click(within(screen.getByTestId('terms-popover')).getByRole('button', { name: 'Add' }));
    type(field, 'kestrel = renamed');
    fireEvent.keyDown(field, { key: 'Enter' }); // the same term again replaces it
    expect(screen.getByTestId('terms-button').textContent).toBe('Terms (2)');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Nguyen' }));

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(onStart).toHaveBeenCalledWith({ scenario: 'room', title: '', keyterms: ['kestrel = renamed'] });
    // The next meeting starts with none.
    expect(screen.getByTestId('terms-button').textContent).toBe('Terms');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(onStart).toHaveBeenLastCalledWith({ scenario: 'room', title: '' });
  });

  it('during a meeting: shows that meeting’s terms, adds and removes them, and says when speech recognition follows', async () => {
    const g = fakeGlossary({ meetingEntries: [{ id: 'm1', term: 'Kestrel', note: 'project', meetingId: 'meet' }] });
    render(<MeetingTerms mode="meeting" meetingId="meet" api={g.api} />);
    await settle();
    expect(g.api.get).toHaveBeenCalledWith({ meetingId: 'meet' });
    expect(screen.getByTestId('terms-button').textContent).toBe('Terms (1)');
    fireEvent.click(screen.getByTestId('terms-button'));
    expect(screen.getByTestId('terms-popover').textContent).toContain('speech recognition uses it from the next meeting you start');
    type(screen.getByLabelText(/Term, optionally followed by/), 'ARR = annual recurring revenue');
    fireEvent.click(within(screen.getByTestId('terms-popover')).getByRole('button', { name: 'Add' }));
    await settle();
    expect(g.api.add).toHaveBeenCalledWith({ term: 'ARR', note: 'annual recurring revenue', meetingId: 'meet' });
    expect(screen.getByTestId('terms-button').textContent).toBe('Terms (2)');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Kestrel' }));
    await settle();
    expect(g.api.remove).toHaveBeenCalledWith('m1');
    expect(screen.queryByText('Kestrel')).toBeNull();
    // Escape closes the panel.
    fireEvent.keyDown(screen.getByTestId('terms-popover'), { key: 'Escape' });
    expect(screen.getByTestId('terms-popover').hidden).toBe(true);
  });
});

describe('"This is me" on a speaker label', () => {
  const TWO: Speaker = { speakerKey: 'ch0:1', displayName: null, isSelf: false, ordinal: 2 };

  it('marks a speaker as me, and unmarks the one who is', () => {
    const onSetSelf = vi.fn();
    const { rerender } = render(<SpeakerLabel speaker={TWO} fallback="ch0:1" onRename={() => {}} onSetSelf={onSetSelf} />);
    const mark = screen.getByRole('button', { name: 'Speaker 2: this is me' });
    expect(mark.textContent).toBe('This is me');
    expect(mark.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mark);
    expect(onSetSelf).toHaveBeenCalledWith('ch0:1', true);

    rerender(<SpeakerLabel speaker={{ ...TWO, isSelf: true }} fallback="ch0:1" onRename={() => {}} onSetSelf={onSetSelf} />);
    expect(screen.getByRole('button', { name: 'Me. Rename speaker' })).toBeTruthy();
    const unmark = screen.getByRole('button', { name: 'Me is marked as me. Unmark' });
    expect(unmark.textContent).toBe('Not me');
    fireEvent.click(unmark);
    expect(onSetSelf).toHaveBeenLastCalledWith('ch0:1', false);
  });

  it('is not offered where it does not apply (an online meeting, a read-only label)', () => {
    render(<SpeakerLabel speaker={TWO} fallback="ch0:1" onRename={() => {}} />);
    expect(screen.queryByTestId('speaker-me')).toBeNull();
    cleanup();
    render(<SpeakerLabel speaker={TWO} fallback="ch0:1" onSetSelf={() => {}} />);
    expect(screen.queryByTestId('speaker-me')).toBeNull();
  });
});
