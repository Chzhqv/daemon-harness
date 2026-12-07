import { tierOf } from "../customers/tiers.mjs";

const BY_TIER = { bronze: 0, silver: 0.05, gold: 0.1 };
const BIG_ORDER = 500;
const BIG_ORDER_EXTRA = 0.02;

/** The share of the subtotal a customer gets off. See docs/pricing.md. */
export function discountFor(customer, subtotal) {
  const base = BY_TIER[tierOf(customer)];
  return subtotal >= BIG_ORDER ? base + BIG_ORDER_EXTRA : base;
}
