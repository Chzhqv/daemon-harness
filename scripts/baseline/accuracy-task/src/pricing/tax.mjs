import { check } from "../util/assert.mjs";

const RATES = { none: 0, north: 0.08, south: 0.2 };

/** The tax on an amount in a region. */
export function taxFor(region, amount) {
  check(region in RATES, `unknown region: ${region}`);
  return amount * RATES[region];
}

export function regions() {
  return Object.keys(RATES);
}
