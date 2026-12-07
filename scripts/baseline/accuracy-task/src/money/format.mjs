import { roundCents } from "./round.mjs";

/** "USD 12.30": the currency code, a space, two decimals. */
export function formatMoney(amount, currency = "USD") {
  return `${currency} ${roundCents(amount).toFixed(2)}`;
}
