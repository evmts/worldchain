import { Buffer } from 'node:buffer';

/** Two spawns, eight gems and mirrored walls, so neither corner has an advantage. */
export const DEFAULT_MAP = (() => {
  const rows = ['2..4....', '.1..1.4.', '...4..1.', '4....1..', '..1....4', '.1..4...', '.4.1..1.', '....4..3'];
  const tile = { '.': 0, 1: 1, 2: 2, 3: 3, 4: 4 };
  return new Uint8Array([...Buffer.from('GEM1'), ...rows.join('').split('').map((c) => tile[c])]);
})();

/** Block interval of a new network. Limits counted in blocks last four times as long as at 500 ms. */
export const DEFAULT_EPOCH_MS = 2000;
