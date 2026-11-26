/**
 * Minimal main-process logger. Rule: never pass a provider key, an
 * Authorization header or a URL containing a token to these functions.
 */
type Level = 'debug' | 'info' | 'warn' | 'error';

function write(level: Level, scope: string, message: string, detail?: unknown): void {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${scope}: ${message}`;
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (detail === undefined) sink(line);
  else sink(line, detail instanceof Error ? (detail.stack ?? detail.message) : detail);
}

export type Logger = Record<Level, (message: string, detail?: unknown) => void>;

export function createLogger(scope: string): Logger {
  return {
    debug: (message, detail) => write('debug', scope, message, detail),
    info: (message, detail) => write('info', scope, message, detail),
    warn: (message, detail) => write('warn', scope, message, detail),
    error: (message, detail) => write('error', scope, message, detail),
  };
}
