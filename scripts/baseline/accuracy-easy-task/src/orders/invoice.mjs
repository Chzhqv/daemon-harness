import { formatMoney } from "../money/format.mjs";
import { discountFor } from "../pricing/discount.mjs";
import { lineTotal, subtotal } from "./lines.mjs";
import { orderTotal } from "./total.mjs";

/** The invoice as lines of text: one per order line, then subtotal, discount and total. */
export function invoiceLines(order) {
  const sub = subtotal(order.lines);
  const off = discountFor(order.customer, sub);
  const out = order.lines.map((line) => `${line.qty} x ${line.sku}: ${formatMoney(lineTotal(line))}`);
  out.push(`Subtotal: ${formatMoney(sub)}`);
  if (off > 0) out.push(`Discount (${Math.round(off * 100)}%): -${formatMoney(sub * off)}`);
  out.push(`Total: ${formatMoney(orderTotal(order))}`);
  return out;
}
