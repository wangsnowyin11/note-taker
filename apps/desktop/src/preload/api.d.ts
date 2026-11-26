import type { NoteTakerApi } from '@shared/commands';

declare global {
  interface Window {
    /** Provided by the preload script. The renderer's only way to reach the main process. */
    readonly noteTaker: NoteTakerApi;
  }
}

export {};
