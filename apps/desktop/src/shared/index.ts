/**
 * Shared contract between main, preload and renderer.
 * `./stt` is deliberately not re-exported (main-only, uses Node's Buffer).
 */
export * from './lang';
export * from './domain';
export * from './events';
export * from './commands';
export * from './settings';
export * from './replay';
export * from './llm';
export * from './assistant'; // M3 assistant (Explain and Ask)
export * from './hotkeys';
export * from './afterMeeting';
export * from './setup'; // M4-A
export * from './glossary'; // M4 glossary and "this is me"
