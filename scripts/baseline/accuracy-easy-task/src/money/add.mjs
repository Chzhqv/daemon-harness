import { roundCents } from "./round.mjs";

/** The sum of a list of amounts, rounded once at the end. */
export function sum(amounts) {
  let total = 0;
  for (const a of amounts) total += a;
  return roundCents(total);
}
