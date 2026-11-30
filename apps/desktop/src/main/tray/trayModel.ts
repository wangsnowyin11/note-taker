/**
 * What the menu-bar (tray) item shows for a session state. Pure, so the
 * mapping is unit-tested; `tray.ts` turns it into an Electron Tray.
 */
import type { SessionError, SessionSnapshot, SessionStatus } from '@shared/domain';

/** `working` covers starting and stopping: not yet, or no longer, listening. */
export type TrayState = 'idle' | 'working' | 'listening' | 'reconnecting' | 'error';

export function trayState(status: SessionStatus): TrayState {
  switch (status) {
    case 'idle':
      return 'idle';
    case 'starting':
    case 'stopping':
      return 'working';
    case 'listening':
      return 'listening';
    case 'reconnecting':
      return 'reconnecting';
    case 'error':
      return 'error';
  }
}

export type TrayItemId = 'status' | 'start' | 'stop' | 'show-window' | 'toggle-overlay' | 'quit';
export type TrayItem =
  | { kind: 'separator' }
  | { kind: 'item'; id: TrayItemId; label: string; enabled: boolean; checked?: boolean };

export type TrayModel = {
  state: TrayState;
  /** First line of the menu and the tooltip: what the app is doing, in words. */
  statusLabel: string;
  tooltip: string;
  items: TrayItem[];
};

const STATUS_LABEL: Record<SessionStatus, string> = {
  idle: 'Not listening',
  starting: 'Starting…',
  listening: 'Listening',
  reconnecting: 'Listening (reconnecting to the speech service…)',
  stopping: 'Stopping…',
  error: 'Stopped: something went wrong',
};

/** One short line per error code: what stopped the session, in the menu bar's own words. */
export const TRAY_ERROR_LABEL: Record<SessionError['code'], string> = {
  'pipeline-unavailable': 'Stopped: live captions are not available in this build',
  'mic-permission': 'Stopped: the microphone is not allowed',
  'system-audio-permission': 'Stopped: system audio capture is not allowed',
  'audio-failed': 'Stopped: audio capture failed',
  'stt-auth': 'Stopped: the speech service key is missing or was not accepted',
  'stt-failed': 'Stopped: the speech service could not be reached',
  'replay-failed': 'Stopped: the replay log could not be played',
  internal: 'Stopped: something went wrong',
};

export function trayModel(
  session: Pick<SessionSnapshot, 'status' | 'mode' | 'keepingRawAudio'> & Partial<Pick<SessionSnapshot, 'error'>>,
  overlayVisible: boolean,
): TrayModel {
  const { status } = session;
  const running = status !== 'idle' && status !== 'error';
  let statusLabel = STATUS_LABEL[status];
  if (status === 'error' && session.error) statusLabel = TRAY_ERROR_LABEL[session.error.code] ?? STATUS_LABEL.error;
  if (running && session.mode === 'replay') statusLabel += ' (replay)';
  if (running && session.keepingRawAudio) statusLabel += ' · keeping audio';
  return {
    state: trayState(status),
    statusLabel,
    tooltip: `Note Taker: ${statusLabel}`,
    items: [
      { kind: 'item', id: 'status', label: statusLabel, enabled: false },
      { kind: 'separator' },
      { kind: 'item', id: 'start', label: 'Start Listening', enabled: !running },
      { kind: 'item', id: 'stop', label: 'Stop Listening', enabled: running && status !== 'stopping' },
      { kind: 'separator' },
      { kind: 'item', id: 'show-window', label: 'Show Window', enabled: true },
      { kind: 'item', id: 'toggle-overlay', label: 'Show Overlay', enabled: true, checked: overlayVisible },
      { kind: 'separator' },
      { kind: 'item', id: 'quit', label: 'Quit Note Taker', enabled: true },
    ],
  };
}
