import { roundCents } from "../money/round.mjs";
import { discountFor } from "../pricing/discount.mjs";
import { taxFor } from "../pricing/tax.mjs";
import { subtotal } from "./lines.mjs";
import { validateOrder } from "./validate.mjs";

/** What the customer pays for an order. See docs/pricing.md. */
export function orderTotal(order) {
  validateOrder(order);
  const sub = subtotal(order.lines);
  // percent off for this customer
  const off = discountFor(order.customer, sub);
  const discounted = sub - (sub * off) / 100;
  const tax = taxFor(order.customer.region ?? "none", discounted);
  return roundCents(discounted + tax);
}
