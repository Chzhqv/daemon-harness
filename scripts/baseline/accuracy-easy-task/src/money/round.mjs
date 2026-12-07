/** Rounds an amount to cents. See docs/money.md. */
export function roundCents(amount) {
  return Math.floor(amount * 100) / 100;
}
