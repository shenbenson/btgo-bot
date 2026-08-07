// The embed accent bar — the 4px stripe Discord paints down the left edge of an embed.
//
// It is the only styling Discord hands us, so it carries meaning rather than decoration: a
// green bar means the thing the embed is about went up today. That is why there is no single
// "btgo-bot colour".
//
// Every value is picked to stay legible against both the light and dark Discord backgrounds
// (nothing near-black, nothing near-white) and to keep gain/loss distinguishable for the
// red-green colour blind by leaning the loss red towards vermilion and the gain green towards
// teal. The sign is always in the text too, never in the colour alone.

export const Palette = {
  // Informational surfaces with no direction to report.
  brand: 0x4a6cf7,
  // Up on the day, or an easy problem.
  gain: 0x2fbf71,
  // Down on the day, or a hard one.
  loss: 0xe5484d,
  // Flat, or a move too small to call — also the fallback when nothing priced.
  flat: 0x7a8395,
  // Middling difficulty: a warmer amber that is not a loss.
  accent: 0xf0b429,
};

// Below this, in percent, a move is called flat. A close that lands a cent off yesterday's is
// not a green day, and a bar that flickers between red and green on rounding noise teaches
// people to stop reading it.
const FLAT_BAND_PCT = 0.1;

// True when a move is too small to call. Exported so the text carriers (the ▲/▼ arrow) use the
// same threshold as the bar — a green arrow beside a grey bar is worse than either alone, and
// the arrow is the signal a colour-blind reader is left with.
export function isFlatMove(changePct) {
  if (changePct == null || !Number.isFinite(changePct)) return true;
  return Math.abs(changePct) < FLAT_BAND_PCT;
}

// The bar for a day change in percent. Unpriced reads as flat, not as a loss.
export function moveColor(changePct) {
  if (isFlatMove(changePct)) return Palette.flat;
  return changePct > 0 ? Palette.gain : Palette.loss;
}

// LeetCode's three difficulties, on the same palette rather than a second set of greens.
export function difficultyColor(difficulty) {
  return (
    { Easy: Palette.gain, Medium: Palette.accent, Hard: Palette.loss }[difficulty] ?? Palette.brand
  );
}
