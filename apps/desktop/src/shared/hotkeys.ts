/**
 * Global hotkeys (M2, workstream G): the actions, their defaults, and the pure
 * rules for what counts as a valid shortcut. Shortcuts are stored as Electron
 * accelerators in one canonical spelling, e.g. `Control+Alt+S`.
 *
 * Shared by main (registration, settings validation) and the renderer (the
 * Settings screen records and displays them). No Electron or DOM import.
 */

/** `bookmark` became available in M3 ("After the meeting"). */
export const HOTKEY_ACTIONS = ['toggleSession', 'toggleOverlay', 'translateLatest', 'bookmark', /* M3-H */ 'catchUp', /* M4 */ 'explainLatest'] as const;
export type HotkeyAction = (typeof HOTKEY_ACTIONS)[number];

export type HotkeyInfo = {
  label: string;
  description: string;
  /** False for an action that is reserved for a later phase. */
  available: boolean;
};

export const HOTKEY_INFO: Record<HotkeyAction, HotkeyInfo> = {
  toggleSession: { label: 'Start or stop listening', description: 'Starts a meeting with your default meeting type, or stops the one in progress.', available: true },
  toggleOverlay: { label: 'Show or hide the overlay', description: 'The small always-on-top caption strip.', available: true },
  translateLatest: { label: 'Translate the latest turn', description: 'Switches the most recent turn to your language, or back.', available: true },
  bookmark: { label: 'Bookmark this moment', description: 'Marks "this matters" at the current point of the meeting; it shows in the transcript and in the notes.', available: true },
  /* M3-H */
  catchUp: { label: 'Catch me up', description: 'A short summary of the last minutes of the meeting, in your language.', available: true },
  /* M4 */
  explainLatest: { label: 'Explain the latest sentence', description: 'Opens the full window with an explanation of the sentence that was just said. No shortcut is set until you choose one.', available: true },
};

/** null = no shortcut for that action. */
export type HotkeySettings = Record<HotkeyAction, string | null>;

/** Control+Option is rarely taken by macOS or by meeting apps, and is Ctrl+Alt on Windows. */
export const DEFAULT_HOTKEYS: HotkeySettings = {
  toggleSession: 'Control+Alt+S',
  toggleOverlay: 'Control+Alt+O',
  translateLatest: 'Control+Alt+T',
  bookmark: 'Control+Alt+B',
  /* M3-H */
  catchUp: 'Control+Alt+C',
  /* M4: optional, so it takes no key combination until the user gives it one. */
  explainLatest: null,
};

const MODIFIERS = ['Control', 'Alt', 'Shift', 'Command'] as const;
type Modifier = (typeof MODIFIERS)[number];
const MODIFIER_ALIASES: Record<string, Modifier> = {
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  command: 'Command',
  cmd: 'Command',
  meta: 'Command',
  super: 'Command',
};
const NAMED_KEYS = ['Space', 'Up', 'Down', 'Left', 'Right'] as const;

function normalizeKey(token: string): string | null {
  if (/^[a-z0-9]$/i.test(token)) return token.toUpperCase();
  const fn = /^f(\d{1,2})$/i.exec(token);
  if (fn && Number(fn[1]) >= 1 && Number(fn[1]) <= 24) return `F${Number(fn[1])}`;
  return NAMED_KEYS.find((name) => name.toLowerCase() === token.toLowerCase()) ?? null;
}

/**
 * The canonical spelling of an accelerator (`Control+Alt+Shift+Command+KEY`
 * order), or null if it is not a usable global shortcut: exactly one key, and
 * at least one of Control / Alt / Command unless the key is a function key.
 */
export function normalizeAccelerator(text: unknown): string | null {
  if (typeof text !== 'string' || text.length > 60) return null;
  const tokens = text.split('+').map((t) => t.trim());
  if (tokens.some((t) => t === '')) return null;
  const mods = new Set<Modifier>();
  let key: string | null = null;
  for (const token of tokens) {
    const mod = MODIFIER_ALIASES[token.toLowerCase()];
    if (mod) {
      if (mods.has(mod)) return null;
      mods.add(mod);
      continue;
    }
    const normalized = normalizeKey(token);
    if (!normalized || key !== null) return null;
    key = normalized;
  }
  if (key === null) return null;
  const strong = mods.has('Control') || mods.has('Alt') || mods.has('Command');
  if (!strong && !/^F\d+$/.test(key)) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join('+');
}

/** The part of a DOM KeyboardEvent that matters here. */
export type KeyEventLike = { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean };

/**
 * The accelerator a key press stands for, or null while only modifiers are
 * down or the combination is not usable. Reads `code` (the physical key), not
 * `key`: with Option held, macOS reports another character for `key`.
 */
export function acceleratorFromKeyEvent(event: KeyEventLike): string | null {
  const { code } = event;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) key = code;
  else if (code === 'Space') key = 'Space';
  else if (/^Arrow(Up|Down|Left|Right)$/.test(code)) key = code.slice(5);
  if (key === null) return null;
  const mods = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Command'].filter(Boolean);
  return normalizeAccelerator([...mods, key].join('+'));
}

/**
 * Shortcuts that must stay with the app's own menu or with every Mac app:
 * taking them as a global hotkey would break them everywhere.
 */
const APP_MENU_ACCELERATORS = ['Shift+Command+1', 'Shift+Command+2', 'Shift+Command+3', 'Shift+Command+4', 'Control+Command+F'];

export function reservedReason(accelerator: string): string | null {
  const parts = accelerator.split('+');
  const mods = parts.slice(0, -1);
  if (mods.length === 1 && (mods[0] === 'Command' || mods[0] === 'Control')) {
    return 'it would replace a standard shortcut (such as copy, paste or quit) in every app';
  }
  if (APP_MENU_ACCELERATORS.includes(accelerator)) return 'it is used by a menu item of this app';
  return null;
}

export type HotkeyValidation = { ok: true; hotkeys: HotkeySettings } | { ok: false; reason: string };

/**
 * Checks a complete hotkey table: known actions only, valid spelling, nothing
 * reserved, and no shortcut used twice. `reason` is a sentence for the user;
 * `mac` chooses how a shortcut is spelled in it (⌃⌥S or Ctrl+Alt+S).
 */
export function validateHotkeys(value: unknown, mac = false): HotkeyValidation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'Shortcut settings are not valid.' };
  const input = value as Record<string, unknown>;
  const hotkeys = { ...DEFAULT_HOTKEYS };
  const usedBy = new Map<string, HotkeyAction>();
  for (const action of HOTKEY_ACTIONS) {
    const raw = input[action];
    if (raw === null || raw === undefined) {
      hotkeys[action] = raw === null ? null : DEFAULT_HOTKEYS[action];
      if (hotkeys[action] === null) continue;
    } else {
      const normalized = normalizeAccelerator(raw);
      if (!normalized) {
        return { ok: false, reason: `Shortcut for "${HOTKEY_INFO[action].label}" is not valid: use Control, Option or Command together with a letter, digit or function key.` };
      }
      hotkeys[action] = normalized;
    }
    const accelerator = hotkeys[action]!;
    const reserved = reservedReason(accelerator);
    if (reserved) return { ok: false, reason: `Shortcut ${formatAccelerator(accelerator, mac)} cannot be used: ${reserved}.` };
    const other = usedBy.get(accelerator);
    if (other) {
      return { ok: false, reason: `Shortcut ${formatAccelerator(accelerator, mac)} is already used for "${HOTKEY_INFO[other].label}".` };
    }
    usedBy.set(accelerator, action);
  }
  return { ok: true, hotkeys };
}

const MAC_SYMBOLS: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘', Up: '↑', Down: '↓', Left: '←', Right: '→' };
const OTHER_NAMES: Record<string, string> = { Control: 'Ctrl', Command: 'Win' };

/** `Control+Alt+S` as the user reads it: `⌃⌥S` on a Mac, `Ctrl+Alt+S` elsewhere. */
export function formatAccelerator(accelerator: string, mac: boolean): string {
  const parts = accelerator.split('+');
  return mac ? parts.map((p) => MAC_SYMBOLS[p] ?? p).join('') : parts.map((p) => OTHER_NAMES[p] ?? p).join('+');
}

/** What happened when a shortcut was registered with the operating system. */
export type HotkeyStatus = {
  action: HotkeyAction;
  accelerator: string | null;
  /**
   * registered: works. unavailable: the OS refused it (another app has it).
   * disabled: no shortcut set. reserved: the action is not available yet.
   * suspended: hotkeys are switched off while a new one is being recorded.
   */
  state: 'registered' | 'unavailable' | 'disabled' | 'reserved' | 'suspended';
};
