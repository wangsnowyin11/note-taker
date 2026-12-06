import { useEffect, useState } from 'react';

/** True while the window matches the CSS media query. False where `matchMedia` does not exist (tests). */
export function useMediaQuery(query: string): boolean {
  const read = (): boolean => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = (): void => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Below this the side region is a sheet under the captions and the bar keeps its secondary items in the menu (styles.css). */
export const NARROW_WINDOW = '(max-width: 799px)';
