/**
 * Puts "after the meeting" together for the app: the notes service, the
 * commands (with Electron's clipboard and save dialog), and the two hooks the
 * main process calls (a session ended; the bookmark hotkey was pressed).
 */
import { writeFile } from 'node:fs/promises';
import { clipboard, dialog, type BrowserWindow } from 'electron';
import type { AfterMeetingUiEvent } from '@shared/afterMeeting';
import type { SessionSnapshot } from '@shared/domain';
import type { AfterMeetingCommands } from '../ipc/handlers';
import type { LlmClient } from '../llm/types';
import { createLogger } from '../log';
import type { SettingsStore } from '../settings/settingsStore';
import type { Store } from '../store';
import { addBookmark, buildExport, removeBookmark, saveExport, searchMeetings, updateBookmark } from './meetingActions';
import { NotesService } from './notesService';

const log = createLogger('notes');

export type AfterMeeting = {
  notes: NotesService;
  commands: AfterMeetingCommands;
  /** Call with every session snapshot: notes are written when a live meeting ends. */
  sessionChanged(session: SessionSnapshot): void;
  /** The global bookmark hotkey: marks "now" in the meeting in session. */
  bookmarkNow(): void;
  dispose(): void;
};

export function createAfterMeeting(deps: {
  store: Store;
  llm: LlmClient;
  settings: Pick<SettingsStore, 'get'>;
  getSession: () => SessionSnapshot;
  broadcast: (event: AfterMeetingUiEvent) => void;
  /** The window a save dialog belongs to, if one is open. */
  getDialogParent: () => BrowserWindow | null;
}): AfterMeeting {
  const { store, broadcast } = deps;
  const notes = new NotesService({ store, llm: deps.llm, broadcast, getSettings: () => deps.settings.get() });
  const bookmarkDeps = { store, getSession: deps.getSession, broadcast };
  const formatDate = (at: number): string => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
  const exportDeps = { store, formatDate };

  let previous: SessionSnapshot | null = null;
  return {
    notes,
    commands: {
      'bookmarks.add': (req) => addBookmark(bookmarkDeps, req),
      'bookmarks.update': (req) => updateBookmark(bookmarkDeps, req),
      'bookmarks.remove': (req) => removeBookmark(bookmarkDeps, req),
      'notes.get': (meetingId) => notes.view(meetingId),
      'notes.generate': (req) => notes.generate(req.meetingId, req.lang),
      'notes.cancel': (req) => notes.cancel(req.meetingId, req.lang),
      'notes.copy': (req) => clipboard.writeText(buildExport(exportDeps, req).markdown),
      'notes.export': (req) =>
        saveExport(
          {
            ...exportDeps,
            chooseFile: async (suggestedName) => {
              const options = { defaultPath: suggestedName, filters: [{ name: 'Markdown', extensions: ['md'] }] };
              const parent = deps.getDialogParent();
              const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
              return result.canceled || !result.filePath ? null : result.filePath;
            },
            writeFile: (path, content) => writeFile(path, content, 'utf8'),
          },
          req,
        ),
      'meetings.search': (req) => searchMeetings(store, req.query),
      cancelMeeting: (meetingId) => notes.cancelMeeting(meetingId),
    },
    sessionChanged: (session) => {
      const before = previous;
      previous = session;
      const wasRunning = before !== null && before.meetingId !== null && before.status !== 'idle' && before.status !== 'error';
      const ended = session.status === 'idle' || session.status === 'error';
      if (wasRunning && ended) notes.onSessionEnded(before.meetingId!, before.mode);
    },
    bookmarkNow: () => {
      try {
        addBookmark(bookmarkDeps, {});
      } catch (err) {
        // Pressed with no meeting in progress: nothing to mark.
        log.info(`bookmark hotkey: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    dispose: () => notes.dispose(),
  };
}
