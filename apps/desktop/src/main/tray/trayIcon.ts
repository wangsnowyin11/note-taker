/**
 * The menu-bar icon, drawn in code: no image files to ship, and every state
 * differs in SHAPE, because a macOS template image is one colour.
 *
 *   idle          a ring
 *   working       a ring with a small dot
 *   listening     a solid disc
 *   reconnecting  a ring, left half filled
 *   error         a ring with a diagonal bar
 *
 * Returns 32-bit pixels, black with alpha (identical in RGBA and BGRA order).
 */
import type { TrayState } from './trayModel';

/** Coverage (0..1) of the icon at a point, in a 16-unit box centred on (8, 8). */
function coverage(state: TrayState, x: number, y: number): number {
  const dx = x - 8;
  const dy = y - 8;
  const r = Math.hypot(dx, dy);
  const ring = r <= 6.5 && r >= 5;
  switch (state) {
    case 'idle':
      return ring ? 1 : 0;
    case 'working':
      return ring || r <= 1.8 ? 1 : 0;
    case 'listening':
      return r <= 6.5 ? 1 : 0;
    case 'reconnecting':
      return ring || (r <= 6.5 && dx <= 0) ? 1 : 0;
    case 'error':
      return ring || (r <= 6.5 && Math.abs(dx + dy) <= 1.1) ? 1 : 0;
  }
}

/** `size` x `size` pixels (16 for 1x, 32 for 2x), 4 bytes each, anti-aliased by 4x4 supersampling. */
export function trayIconBitmap(state: TrayState, size: number): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = 16 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let sum = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          sum += coverage(state, (px + (sx + 0.5) / 4) * scale, (py + (sy + 0.5) / 4) * scale);
        }
      }
      pixels[(py * size + px) * 4 + 3] = Math.round((sum / 16) * 255);
    }
  }
  return pixels;
}
