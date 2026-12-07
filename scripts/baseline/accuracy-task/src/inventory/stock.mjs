import { check, isPositiveInt } from "../util/assert.mjs";

export function createStock(initial = {}) {
  const have = new Map(Object.entries(initial));
  return {
    available(sku) {
      return have.get(sku) ?? 0;
    },
    take(sku, qty) {
      check(isPositiveInt(qty), `bad quantity: ${qty}`);
      if (this.available(sku) < qty) throw new RangeError(`not enough ${sku}`);
      have.set(sku, this.available(sku) - qty);
    },
    put(sku, qty) {
      check(isPositiveInt(qty), `bad quantity: ${qty}`);
      have.set(sku, this.available(sku) + qty);
    },
  };
}
