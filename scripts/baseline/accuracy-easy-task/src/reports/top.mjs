/** The skus sold most, by quantity: [{ sku, qty }], highest first, ties by sku. */
export function topSkus(orders, limit = 3) {
  const qty = new Map();
  for (const order of orders) for (const line of order.lines) qty.set(line.sku, (qty.get(line.sku) ?? 0) + line.qty);
  return [...qty.entries()]
    .map(([sku, q]) => ({ sku, qty: q }))
    .sort((a, b) => b.qty - a.qty || a.sku.localeCompare(b.sku))
    .slice(0, limit);
}
