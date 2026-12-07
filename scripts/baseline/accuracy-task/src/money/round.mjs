/** Rounds an amount to cents. See docs/money.md. */
export function roundCents(amount) {
  return Math.round(amount * 100 + 1e-9) / 100;
}
