import { check, isPositiveInt } from "../util/assert.mjs";
import { skus } from "../pricing/catalog.mjs";

/** Throws unless the order has a customer and at least one good line. */
export function validateOrder(order) {
  check(order !== null && typeof order === "object", "an order must be an object");
  check(order.customer !== undefined, "an order needs a customer");
  check(Array.isArray(order.lines) && order.lines.length > 0, "an order needs at least one line");
  const known = new Set(skus());
  for (const line of order.lines) {
    check(known.has(line.sku), `unknown sku: ${line.sku}`);
    check(isPositiveInt(line.qty), `bad quantity for ${line.sku}: ${line.qty}`);
  }
  return order;
}
