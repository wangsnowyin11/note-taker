import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo/apps/desktop', commandLine: { getSwitchValue: () => '', hasSwitch: () => false } } }));

const { resolveReplayPath, startLaunchReplay } = await import('../src/main/cli');
const { PipelineError } = await import('../src/main/session/seams');

describe('replay file named at launch (M2-D-08)', () => {
  const appDir = '/repo/apps/desktop';

  it('keeps an absolute path', () => {
    expect(resolveReplayPath('/tmp/log.jsonl', '/', appDir, () => false)).toBe('/tmp/log.jsonl');
  });

  it('prefers a file relative to the working directory, as in a shell', () => {
    expect(resolveReplayPath('logs/a.jsonl', '/work', appDir, (p) => p === '/work/logs/a.jsonl')).toBe('/work/logs/a.jsonl');
  });

  it('finds a path relative to the app directory when the working directory is elsewhere', () => {
    // `npm run dev:app` starts the app with "/" as its working directory.
    const exists = (p: string): boolean => p === '/repo/apps/desktop/fixtures/replay/mixed-language.jsonl';
    expect(resolveReplayPath('fixtures/replay/mixed-language.jsonl', '/', appDir, exists)).toBe('/repo/apps/desktop/fixtures/replay/mixed-language.jsonl');
  });

  it('names the app-directory path when the file is nowhere, so the error says where it looked', () => {
    expect(resolveReplayPath('missing.jsonl', '/', appDir, () => false)).toBe('/repo/apps/desktop/missing.jsonl');
  });
});

describe('a launch-time replay that cannot be read (M2-D-08)', () => {
  const options = { file: '/repo/apps/desktop/missing.jsonl', speed: 1, persist: true };

  it('ends in the session error `replay-failed`, without a meeting, and still reports the failure', async () => {
    const run = vi.fn(async (source: { start: (...args: never[]) => Promise<void> }, _options: Record<string, unknown>) => {
      await expect(source.start()).rejects.toSatisfy((err: unknown) => err instanceof PipelineError && err.code === 'replay-failed' && err.message.includes('missing.jsonl') && err.message.includes('ENOENT'));
      return {} as never;
    });
    const start = vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory'));
    await expect(startLaunchReplay({ run } as never, options, start)).rejects.toThrow('ENOENT');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toMatchObject({ mode: 'replay', persist: false });
  });

  it('does nothing extra when the replay starts', async () => {
    const run = vi.fn();
    await startLaunchReplay({ run } as never, options, vi.fn().mockResolvedValue({}));
    expect(run).not.toHaveBeenCalled();
  });
});
