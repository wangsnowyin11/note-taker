import { createContext, useContext } from 'react';
import type { NoteTakerApi } from '@shared/index';

/**
 * The renderer's only capability. Components read it from context instead of
 * `window.noteTaker` so tests can supply a fake.
 */
const ApiContext = createContext<NoteTakerApi | null>(null);

export const ApiProvider = ApiContext.Provider;

export function useApi(): NoteTakerApi {
  const api = useContext(ApiContext);
  if (!api) throw new Error('ApiProvider is missing.');
  return api;
}
