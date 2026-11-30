import {
  PROVIDER_KEY_ANTHROPIC,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  sttProviderKeyId,
  type ProviderKeyId,
  type SettingsView,
  type SttProviderId,
} from '@shared/index';

const STT_PREFIX = sttProviderKeyId('');

/** The speech provider a key id belongs to, when it is one this build knows. */
function sttProviderOf(id: ProviderKeyId): SttProviderId | null {
  return STT_PROVIDER_IDS.find((provider) => sttProviderKeyId(provider) === id) ?? null;
}

/**
 * The provider keys to show fields for:
 *  - every speech provider that needs a key, selected or not, so switching
 *    provider never hides the way back (a provider that needs none has no field);
 *  - the LLM key the contract names;
 *  - any other key that is actually stored, so it can still be removed.
 */
export function providerKeyIds(view: SettingsView): ProviderKeyId[] {
  const ids = new Set<ProviderKeyId>();
  for (const provider of STT_PROVIDER_IDS) {
    if (STT_PROVIDERS[provider].needsKey) ids.add(sttProviderKeyId(provider));
  }
  ids.add(PROVIDER_KEY_ANTHROPIC);
  for (const id of Object.keys(view.providerKeys).sort()) {
    if (view.providerKeys[id]?.isSet) ids.add(id);
  }
  return [...ids];
}

/** True for the key of the speech provider selected now, and for the Claude key when the API-key connection is selected. */
export function isKeyInUse(id: ProviderKeyId, view: SettingsView): boolean {
  if (id === PROVIDER_KEY_ANTHROPIC) return view.settings.llmBackend === 'anthropic-api';
  return id === sttProviderKeyId(view.settings.sttProvider);
}

/** `stt.deepgram` -> "Deepgram (speech-to-text)"; `anthropic` -> "Anthropic". */
export function providerKeyLabel(id: ProviderKeyId): string {
  const known = sttProviderOf(id);
  if (known) return `${STT_PROVIDERS[known].label} (speech-to-text)`;
  const isStt = id.startsWith(STT_PREFIX);
  const name = (isStt ? id.slice(STT_PREFIX.length) : id)
    .split(/[._-]/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ');
  return isStt ? `${name} (speech-to-text)` : name;
}

/** What the key is used for, when the contract says. */
export function providerKeyPurpose(id: ProviderKeyId): string {
  if (id.startsWith(STT_PREFIX)) return 'Turns meeting audio into captions.';
  if (id === PROVIDER_KEY_ANTHROPIC) return 'Claude API key for translation. Only used when the Claude connection above is set to "Claude API key".';
  return '';
}
