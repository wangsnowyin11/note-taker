import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStorage } from 'electron';
import { isProviderKeyId, type ProviderKeyId } from '@shared/settings';
import type { SecureStore } from './types';

/**
 * Provider keys encrypted with Electron `safeStorage` and kept in one JSON file
 * of base64 ciphertexts. On macOS the encryption key lives in the login
 * Keychain; on Windows safeStorage uses DPAPI, so this class serves both.
 *
 * Everything is lazy: the Keychain is not touched until a key is first read or
 * written, so launching the app never triggers a Keychain prompt by itself.
 */
export class SafeStorageStore implements SecureStore {
  private cache: Record<string, string> | null = null;

  constructor(private readonly file: () => string) {}

  isAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  has(id: ProviderKeyId): boolean {
    return Object.hasOwn(this.load(), id);
  }

  list(): ProviderKeyId[] {
    return Object.keys(this.load()).sort();
  }

  get(id: ProviderKeyId): string | null {
    const ciphertext = this.load()[id];
    if (ciphertext === undefined) return null;
    return safeStorage.decryptString(Buffer.from(ciphertext, 'base64'));
  }

  set(id: ProviderKeyId, value: string): void {
    assertKeyId(id);
    if (!this.isAvailable()) throw new Error('Secure storage is not available on this system.');
    const next = { ...this.load(), [id]: safeStorage.encryptString(value).toString('base64') };
    this.save(next);
  }

  delete(id: ProviderKeyId): void {
    const current = this.load();
    if (!Object.hasOwn(current, id)) return;
    const next = { ...current };
    delete next[id];
    this.save(next);
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    let parsed: unknown = {};
    try {
      parsed = JSON.parse(readFileSync(this.file(), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, string] => isProviderKeyId(entry[0]) && typeof entry[1] === 'string',
    );
    this.cache = Object.fromEntries(entries);
    return this.cache;
  }

  private save(next: Record<string, string>): void {
    const file = this.file();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
    this.cache = next;
  }
}

function assertKeyId(id: string): void {
  if (!isProviderKeyId(id)) throw new Error('Invalid provider key name.');
}
