// Shared spirit-stone purchase pricing (pure module, no imports):
// the server market and the client shops must agree on the tiered
// price rise, so both import these multipliers from this one file.
//
// Prices were raised sharply, tiered by value so basics stay
// affordable while rare goods are genuinely expensive. The multiplier
// applies on top of each shop's existing markup; sell prices are
// unchanged, and exploration/task stone income was doubled to match.

/** Market goods: multiplier by the good's base (sell) value. */
export function buyPriceMul(basePrice: number): number {
  if (basePrice <= 35) return 1.8;
  if (basePrice <= 120) return 2.6;
  if (basePrice <= 400) return 3.6;
  return 5;
}

/** Technique/xinfa learning prices （藏經閣再漲價）: entry techniques stay
 *  affordable after a session or two of exploration, high tiers are a
 *  long-term goal. 火球術 60→240、藤蔓纏繞 120→480、金剛護體 150→600、
 *  風刃連斬 380→1900、萬劍歸宗 1200→7800。 */
export function learnPriceMul(basePrice: number): number {
  if (basePrice <= 150) return 4;
  if (basePrice <= 450) return 5;
  if (basePrice <= 1300) return 6.5;
  return 8;
}

/** Staple corner （回春丹/乾糧）: gentler rise, never soft-locks healing. */
export const STAPLE_PRICE_MUL = 1.5;

/** Forged artifacts on the market. */
export const ARTIFACT_PRICE_MUL = 4;

/** Region intel (market old intel and shop intel alike). */
export const INTEL_PRICE_MUL = 3;
