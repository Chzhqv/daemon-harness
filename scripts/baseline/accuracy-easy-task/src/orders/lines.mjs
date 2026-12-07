import { priceOf } from "../pricing/catalog.mjs";

/** One line's price: unit price times quantity. */
export function lineTotal(line) {
  return priceOf(line.sku) * line.qty;
}

/** The order's subtotal before discount and tax, not rounded. */
export function subtotal(lines) {
  return lines.reduce((total, line) => total + lineTotal(line), 0);
}
