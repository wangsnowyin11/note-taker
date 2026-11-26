import type { Speaker } from '@shared/index';

/** Number of `--speaker-N` colours defined in styles.css. */
export const SPEAKER_COLOR_COUNT = 8;

/**
 * Stable colour slot for a speaker: "self" has its own colour; others get one
 * by order of first appearance, so a rename never changes the colour.
 */
export function speakerColorClass(speaker: Pick<Speaker, 'speakerKey' | 'isSelf' | 'ordinal'> | undefined): string {
  if (!speaker) return 'speaker-unknown';
  if (speaker.isSelf) return 'speaker-self';
  const slot = speaker.ordinal > 0 ? speaker.ordinal - 1 : hash(speaker.speakerKey);
  return `speaker-${(slot % SPEAKER_COLOR_COUNT) + 1}`;
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}
