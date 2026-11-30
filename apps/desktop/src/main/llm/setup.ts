/** Builds the app's `LlmService` from settings, secure storage and (in dev runs only) test switches. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_KEY_ANTHROPIC } from '@shared/settings';
import { createLogger } from '../log';
import type { SettingsStore } from '../settings/settingsStore';
import { fakeNotesAnswer, isNotesRequest } from '../notes/fakeNotes';
import { TRANSLATION_MODEL } from '../translation/config';
import { AnthropicApiClient } from './anthropicApiClient';
import { ClaudeSubscriptionClient } from './claudeSubscriptionClient';
import { echoTranslation, FakeLlmClient, type FakeScript } from './fakeClient';
import { LlmService } from './index';
import { LlmFailure } from './types';

const log = createLogger('llm');

export function createAppLlm(deps: {
  settings: Pick<SettingsStore, 'get' | 'getProviderKey'>;
  userDataDir: string;
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
}): LlmService {
  const { settings, env } = deps;
  // Dev and automated runs only: a deterministic stand-in, so UI checks need no account and no network.
  const fake = !deps.isPackaged && env.NOTE_TAKER_LLM_BACKEND === 'fake' ? createDevFake(env) : undefined;
  if (fake) log.warn('using the FAKE Claude backend (NOTE_TAKER_LLM_BACKEND=fake)');

  return new LlmService({
    getSettings: () => settings.get(),
    hasApiKey: () => settings.getProviderKey(PROVIDER_KEY_ANTHROPIC) !== null,
    model: TRANSLATION_MODEL,
    override: fake,
    backends: {
      'claude-subscription': () => {
        // The helper runs in an empty directory of our own: no project, no settings files, nothing to read.
        const cwd = join(deps.userDataDir, 'claude-helper');
        mkdirSync(cwd, { recursive: true });
        return new ClaudeSubscriptionClient({
          processEnv: env,
          cwd,
          // Dev override for a Claude Code binary elsewhere; normally the one bundled with the SDK is used.
          executablePath: (!deps.isPackaged && env.NOTE_TAKER_CLAUDE_PATH) || undefined,
        });
      },
      'anthropic-api': () => new AnthropicApiClient({ getApiKey: () => settings.getProviderKey(PROVIDER_KEY_ANTHROPIC) }),
    },
  });
}

/**
 * `NOTE_TAKER_FAKE_LLM_DELAY_MS`: time to the first text (default 120).
 * `NOTE_TAKER_FAKE_LLM_FAIL_ONCE`: the first request whose sentences contain this text fails once ("overloaded").
 */
function createDevFake(env: NodeJS.ProcessEnv): FakeLlmClient {
  const delay = Number(env.NOTE_TAKER_FAKE_LLM_DELAY_MS ?? 120);
  const echo = echoTranslation({ firstDelayMs: Number.isFinite(delay) ? delay : 120, chunkDelayMs: 12 });
  let failOnce = env.NOTE_TAKER_FAKE_LLM_FAIL_ONCE || null;
  const script: FakeScript = (req, index) => {
    // Translation requests only: an Explain or Ask request that merely quotes that sentence as context is not the target.
    if (failOnce && /<sentences\b/.test(req.messages.at(-1)?.content ?? '') && (req.messages.at(-1)?.content ?? '').includes(failOnce)) {
      failOnce = null;
      return { firstDelayMs: 60, error: new LlmFailure('overloaded') };
    }
    // M3 assistant, for UI checks: an explanation that names what was asked, and an answer with two citations
    // (or "not in the meeting" for a question about the budget).
    const user = req.messages.at(-1)?.content ?? '';
    const explained = /<explain kind="(\w+)">([\s\S]*?)<\/explain>/.exec(user);
    if (explained) return { chunks: ['⟦explain ', `${explained[1]}⟧ `, explained[2]!], firstDelayMs: Number.isFinite(delay) ? delay : 120, chunkDelayMs: 12 };
    const question = /<question>([\s\S]*?)<\/question>/.exec(user);
    if (question) {
      const missing = /budget/i.test(question[1]!);
      return { chunks: missing ? ['NOT_', 'FOUND\n', '⟦not mentioned in the meeting⟧'] : ['FOUND\n', '⟦answer⟧ ', question[1]!, ' [1]', '[2]'], firstDelayMs: Number.isFinite(delay) ? delay : 120, chunkDelayMs: 12 };
    }
    // M3 "After the meeting": meeting notes have their own deterministic stand-in.
    if (isNotesRequest(req)) return fakeNotesAnswer(req);
    return echo(req, index);
  };
  return new FakeLlmClient(script);
}
