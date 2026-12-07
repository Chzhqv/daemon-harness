/** Takes every line from stock, or none. Returns true when all were taken. */
export function reserve(stock, lines) {
  const taken = [];
  for (const line of lines) {
    try {
      stock.take(line.sku, line.qty);
      taken.push(line);
    } catch {
      for (const t of taken) stock.put(t.sku, t.qty);
      return false;
    }
  }
  return true;
}
