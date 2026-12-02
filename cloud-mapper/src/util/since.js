// Change windows: `30m`, `6h`, `2d`. Resource Graph keeps changes for 14 days, so that is the cap.

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };
export const MAX_SINCE_MS = 14 * UNIT_MS.d;

/** @returns {number} the window in milliseconds; throws on anything else */
export function parseSince(text) {
  const m = /^(\d{1,5})([mhd])$/.exec(String(text));
  const ms = m ? Number(m[1]) * UNIT_MS[m[2]] : NaN;
  if (!(ms > 0) || ms > MAX_SINCE_MS) throw new Error('--since must be a window like 30m, 6h or 2d, at most 14d');
  return ms;
}
