import { roundCents } from "../money/round.mjs";
import { discountFor } from "../pricing/discount.mjs";
import { taxFor } from "../pricing/tax.mjs";
import { subtotal } from "./lines.mjs";
import { validateOrder } from "./validate.mjs";

/** What the customer pays for an order. See docs/pricing.md and docs/orders.md. */
export function orderTotal(order) {
  validateOrder(order);
  const sub = subtotal(order.lines);
  const off = discountFor(order.customer, sub);
  const discounted = sub - sub * off;
  const tax = taxFor(regionOf(order), discounted);
  return roundCents(discounted + tax + shippingCost(order));
}

/** The region an order is taxed in. */
export function regionOf(order) {
  return order.customer.region ?? "none";
}

/**
 * What shipping costs for an order. Not built yet: every order is collected in the shop.
 * See docs/orders.md.
 */
export function shippingCost(order) {
  return 0;
}
