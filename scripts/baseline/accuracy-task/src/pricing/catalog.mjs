import { check } from "../util/assert.mjs";

const PRICES = new Map([
  ["pen", 2.5],
  ["notebook", 7.25],
  ["bag", 40],
  ["lamp", 62.4],
  ["desk", 250],
]);

/** The unit price of a sku. */
export function priceOf(sku) {
  check(PRICES.has(sku), `unknown sku: ${sku}`);
  return PRICES.get(sku);
}

export function skus() {
  return [...PRICES.keys()];
}
