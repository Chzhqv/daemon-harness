/** Throws a TypeError with `message` unless `cond` holds. */
export function check(cond, message) {
  if (!cond) throw new TypeError(message);
}

export function isPositiveInt(n) {
  return Number.isInteger(n) && n > 0;
}
