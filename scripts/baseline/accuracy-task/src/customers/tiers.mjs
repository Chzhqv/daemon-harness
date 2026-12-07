/** A customer's tier by what they have spent so far. */
export function tierOf(customer) {
  const spent = customer?.spent ?? 0;
  if (spent >= 2000) return "gold";
  if (spent >= 500) return "silver";
  return "bronze";
}
