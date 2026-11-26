import type { ProviderKeyId } from '@shared/settings';
import type { SecureStore } from '../src/main/platform/types';

/** In-memory stand-in for the OS secure store. `encrypted` shows what would be on disk. */
export class FakeSecureStore implements SecureStore {
  readonly values = new Map<string, string>();
  available = true;
  isAvailable(): boolean {
    return this.available;
  }
  has(id: ProviderKeyId): boolean {
    return this.values.has(id);
  }
  list(): ProviderKeyId[] {
    return [...this.values.keys()].sort();
  }
  get(id: ProviderKeyId): string | null {
    return this.values.get(id) ?? null;
  }
  set(id: ProviderKeyId, value: string): void {
    if (!this.available) throw new Error('Secure storage is not available on this system.');
    this.values.set(id, value);
  }
  delete(id: ProviderKeyId): void {
    this.values.delete(id);
  }
}
