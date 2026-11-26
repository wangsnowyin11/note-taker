import { PROVIDER_KEY_ANTHROPIC, sttProviderKeyId, type ProviderKeyId, type SettingsView } from '@shared/index';

const STT_PREFIX = sttProviderKeyId('');

/**
 * The provider keys to show fields for, derived from the settings contract:
 *  - the key of the selected speech provider (`settings.sttProvider`, an
 *    additive setting owned by the pipeline workstream; absent until it lands);
 *  - the LLM key the contract names;
 *  - every key the store reports, whatever its id.
 */
export function providerKeyIds(view: SettingsView): ProviderKeyId[] {
  const ids = new Set<ProviderKeyId>();
  const sttProvider = (view.settings as Record<string, unknown>)['sttProvider'];
  if (typeof sttProvider === 'string' && sttProvider !== '') ids.add(sttProviderKeyId(sttProvider));
  ids.add(PROVIDER_KEY_ANTHROPIC);
  for (const id of Object.keys(view.providerKeys).sort()) ids.add(id);
  return [...ids];
}

/** `stt.deepgram` -> "Deepgram (speech-to-text)"; `anthropic` -> "Anthropic". */
export function providerKeyLabel(id: ProviderKeyId): string {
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
  if (id === PROVIDER_KEY_ANTHROPIC) return 'Used for translation and summaries in later versions.';
  return '';
}
