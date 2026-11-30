import { HOTKEY_ACTIONS, HOTKEY_INFO, type HotkeyAction, type HotkeySettings, type HotkeyStatus } from '@shared/hotkeys';

/** The part of Electron's `globalShortcut` this needs; a fake stands in for it in tests. */
export type ShortcutRegistry = {
  /** False when the operating system refuses the shortcut (another app has it). */
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
};

/**
 * Registers the user's global hotkeys and reports, per action, whether the
 * operating system accepted it. Two of our own actions can never share a
 * shortcut (settings validation rejects that); a shortcut another app already
 * holds shows up here as `unavailable`.
 */
export class HotkeyService {
  private hotkeys: HotkeySettings | null = null;
  private registered = new Map<HotkeyAction, string>();
  private refused = new Set<HotkeyAction>();
  /**
   * Who asked for the hotkeys to be switched off (a window recording a shortcut),
   * by an id of the caller's choosing. Suspended while anyone is in here; an owner
   * that goes away is released, so the hotkeys can never stay off by accident.
   */
  private readonly suspenders = new Set<number>();
  private get suspended(): boolean {
    return this.suspenders.size > 0;
  }

  constructor(
    private readonly registry: ShortcutRegistry,
    /** Runs an action. Must not throw. */
    private readonly run: (action: HotkeyAction) => void,
  ) {}

  /** Replaces all registrations with the given table. */
  apply(hotkeys: HotkeySettings): HotkeyStatus[] {
    this.hotkeys = { ...hotkeys };
    this.unregisterAll();
    if (!this.suspended) this.registerAll();
    return this.status();
  }

  /**
   * While suspended nothing is registered, so a shortcut being recorded in Settings
   * does not fire. `owner` identifies who asked (the window's id); only that owner's
   * own request is lifted by `false`.
   */
  setSuspended(suspended: boolean, owner = 0): HotkeyStatus[] {
    const before = this.suspended;
    if (suspended) this.suspenders.add(owner);
    else this.suspenders.delete(owner);
    this.afterSuspensionChange(before);
    return this.status();
  }

  /** The owner closed, reloaded or crashed: whatever it suspended is switched back on. */
  release(owner: number): HotkeyStatus[] {
    const before = this.suspended;
    this.suspenders.delete(owner);
    this.afterSuspensionChange(before);
    return this.status();
  }

  private afterSuspensionChange(before: boolean): void {
    if (before === this.suspended) return;
    this.unregisterAll();
    if (!this.suspended) this.registerAll();
  }

  status(): HotkeyStatus[] {
    return HOTKEY_ACTIONS.map((action) => {
      const accelerator = this.hotkeys?.[action] ?? null;
      let state: HotkeyStatus['state'];
      if (!HOTKEY_INFO[action].available) state = 'reserved';
      else if (accelerator === null) state = 'disabled';
      else if (this.suspended) state = 'suspended';
      else state = this.registered.get(action) === accelerator ? 'registered' : 'unavailable';
      return { action, accelerator, state };
    });
  }

  dispose(): void {
    this.suspenders.clear();
    this.unregisterAll();
    this.hotkeys = null;
  }

  private registerAll(): void {
    if (!this.hotkeys) return;
    for (const action of HOTKEY_ACTIONS) {
      const accelerator = this.hotkeys[action];
      if (accelerator === null || !HOTKEY_INFO[action].available) continue;
      let ok = false;
      try {
        ok = this.registry.register(accelerator, () => this.run(action));
      } catch {
        ok = false; // an accelerator this OS cannot express
      }
      if (ok) this.registered.set(action, accelerator);
      else this.refused.add(action);
    }
  }

  private unregisterAll(): void {
    for (const accelerator of this.registered.values()) {
      try {
        this.registry.unregister(accelerator);
      } catch {
        // already gone
      }
    }
    this.registered.clear();
    this.refused.clear();
  }
}
