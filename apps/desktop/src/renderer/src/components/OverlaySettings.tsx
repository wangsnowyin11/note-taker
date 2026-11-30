import { useId } from 'react';
import {
  DEFAULT_HOTKEYS,
  HOTKEY_ACTIONS,
  HOTKEY_INFO,
  OVERLAY_OPACITY_RANGE,
  OVERLAY_TEXT_SCALE_RANGE,
  acceleratorFromKeyEvent,
  formatAccelerator,
  type HotkeyAction,
  type HotkeyStatus,
  type SettingsPatch,
  type SettingsView as SettingsData,
} from '@shared/index';
import { useEffect, useState } from 'react';
import { useApi } from '../api';
import { plainReason } from '../lib/failures';

type Props = {
  view: SettingsData;
  /** Applies a patch; rejects (after showing the reason) when the main process refuses it. */
  onChange: (patch: SettingsPatch) => Promise<void>;
};

const percent = (value: number): string => `${Math.round(value * 100)}%`;

/** Settings > Overlay (workstream G): how the compact caption strip looks and behaves. */
export function OverlaySettings({ view, onChange }: Props): React.JSX.Element {
  const ids = { opacity: useId(), scale: useId(), click: useId(), clickHelp: useId(), capture: useId(), captureHelp: useId() };
  const { settings } = view;
  const set = (patch: SettingsPatch): void => void onChange(patch).catch(() => undefined);
  return (
    <>
      <h2>Overlay</h2>
      <p className="field-help">
        A small caption strip that stays on top of other apps. Show or hide it with the Overlay button at the top of this
        window, the menu-bar icon, or its shortcut below. Drag it by its top bar; resize it from its edges.
      </p>
      <div className="field">
        <label htmlFor={ids.opacity}>Background opacity</label>
        <div className="range-row">
          <input
            id={ids.opacity}
            type="range"
            {...OVERLAY_OPACITY_RANGE}
            value={settings.overlayOpacity}
            onChange={(e) => set({ overlayOpacity: Number(e.target.value) })}
          />
          <output htmlFor={ids.opacity}>{percent(settings.overlayOpacity)}</output>
        </div>
      </div>
      <div className="field">
        <label htmlFor={ids.scale}>Text size</label>
        <div className="range-row">
          <input
            id={ids.scale}
            type="range"
            {...OVERLAY_TEXT_SCALE_RANGE}
            value={settings.overlayTextScale}
            onChange={(e) => set({ overlayTextScale: Number(e.target.value) })}
          />
          <output htmlFor={ids.scale}>{percent(settings.overlayTextScale)}</output>
        </div>
      </div>
      <div className="field field-check">
        <input
          id={ids.capture}
          type="checkbox"
          checked={settings.overlayHideFromCapture}
          aria-describedby={ids.captureHelp}
          onChange={(e) => set({ overlayHideFromCapture: e.target.checked })}
        />
        <label htmlFor={ids.capture}>Hide from screen sharing</label>
        <p id={ids.captureHelp} className="field-help">
          Asks macOS to leave the overlay out of screen sharing, recordings and screenshots. Not every sharing app honours
          this: check with a test share before relying on it.
        </p>
      </div>
      <div className="field field-check">
        <input
          id={ids.click}
          type="checkbox"
          checked={settings.overlayClickThrough}
          aria-describedby={ids.clickHelp}
          onChange={(e) => set({ overlayClickThrough: e.target.checked })}
        />
        <label htmlFor={ids.click}>Let clicks pass through</label>
        <p id={ids.clickHelp} className="field-help">
          Clicks on the caption text go to the window behind the overlay. Its top bar and buttons still work; resize it
          with this turned off.
        </p>
      </div>
    </>
  );
}

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
const STATUS_TEXT: Partial<Record<HotkeyStatus['state'], string>> = {
  unavailable: 'Taken by another app',
  suspended: 'Paused while recording',
};

/**
 * Settings > Shortcuts (workstream G): global hotkeys. "Change" records the
 * next key combination; while it records, the hotkeys themselves are switched
 * off so pressing the current one does not trigger it.
 */
export function HotkeySettings({ view, onChange }: Props): React.JSX.Element {
  const api = useApi();
  const [status, setStatus] = useState<HotkeyStatus[]>([]);
  const [recording, setRecording] = useState<HotkeyAction | null>(null);
  /** Why the last change to a shortcut was refused, shown next to that shortcut. */
  const [problem, setProblem] = useState<{ action: HotkeyAction; text: string } | null>(null);
  const hotkeys = view.settings.hotkeys;

  // Registration results change with the settings.
  useEffect(() => {
    let cancelled = false;
    void api.hotkeys.getStatus().then((next) => !cancelled && setStatus(next));
    return () => {
      cancelled = true;
    };
  }, [api, hotkeys]);

  const stopRecording = (): void => {
    setRecording(null);
    void api.hotkeys.setSuspended(false).then(setStatus);
  };
  const startRecording = (action: HotkeyAction): void => {
    setRecording(action);
    void api.hotkeys.setSuspended(true).then(setStatus);
  };
  // Leaving Settings mid-recording must not leave the hotkeys switched off.
  useEffect(() => () => void api.hotkeys.setSuspended(false), [api]);

  const save = (action: HotkeyAction, accelerator: string | null): void => {
    onChange({ hotkeys: { ...hotkeys, [action]: accelerator } }).then(
      () => setProblem(null),
      (err: unknown) => setProblem({ action, text: plainReason(err) ?? 'That shortcut could not be saved.' }),
    );
  };

  return (
    <>
      <h2>Shortcuts</h2>
      <p className="field-help">These work in any app while Note Taker is running. Press Change, then the new key combination.</p>
      <div className="hotkey-restore">
        <button
          type="button"
          className="button"
          disabled={HOTKEY_ACTIONS.every((action) => hotkeys[action] === DEFAULT_HOTKEYS[action])}
          onClick={() => {
            onChange({ hotkeys: { ...DEFAULT_HOTKEYS } }).then(
              () => setProblem(null),
              () => undefined,
            );
          }}
        >
          Restore defaults
        </button>
      </div>
      {HOTKEY_ACTIONS.map((action) => {
        const info = HOTKEY_INFO[action];
        const accelerator = hotkeys[action];
        const state = status.find((s) => s.action === action)?.state;
        const isRecording = recording === action;
        return (
          <div className="field hotkey-field" key={action} data-testid={`hotkey-${action}`}>
            <span className="field-label">{info.label}</span>
            <div className="hotkey-row">
              {isRecording ? (
                <button
                  type="button"
                  className="button hotkey-recording"
                  autoFocus
                  aria-label={`Press the new shortcut for ${info.label}. Escape cancels.`}
                  onBlur={stopRecording}
                  onKeyDown={(e) => {
                    // Every key belongs to the recorder here, Escape included.
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) return stopRecording();
                    const next = acceleratorFromKeyEvent(e.nativeEvent);
                    if (!next) return; // only modifiers so far, or not a usable combination
                    stopRecording();
                    if (next !== accelerator) save(action, next);
                  }}
                >
                  Press keys… (Esc cancels)
                </button>
              ) : (
                <>
                  <kbd className="hotkey-keys" data-testid="hotkey-keys">
                    {accelerator ? formatAccelerator(accelerator, isMac) : 'None'}
                  </kbd>
                  {info.available && state && STATUS_TEXT[state] && (
                    <span className="badge badge-warn" data-testid="hotkey-status">
                      {STATUS_TEXT[state]}
                    </span>
                  )}
                  <button type="button" className="button" disabled={!info.available} aria-label={`Change the shortcut for ${info.label}`} onClick={() => startRecording(action)}>
                    Change
                  </button>
                  {accelerator && info.available && (
                    <button type="button" className="button button-quiet" aria-label={`Remove the shortcut for ${info.label}`} onClick={() => save(action, null)}>
                      Clear
                    </button>
                  )}
                </>
              )}
            </div>
            {problem?.action === action && (
              <p className="form-error hotkey-problem" role="alert">
                {problem.text}
              </p>
            )}
            <p className="field-help">
              {info.description}
              {state === 'unavailable' && ' Another app or macOS itself already uses this combination, so it does not work here: choose another.'}
            </p>
          </div>
        );
      })}
    </>
  );
}
