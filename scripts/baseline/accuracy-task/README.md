# shopkit

A small order library for a shop: prices, discounts, tax, stock, invoices and daily reports.
No dependencies. Tests use `node:test` and run with `npm test`.

## Layout

- `src/money/`: rounding, sums and formatting of amounts
- `src/dates/`: day strings (`YYYY-MM-DD`, UTC) and ranges of days
- `src/pricing/`: the catalog, customer discounts, tax by region
- `src/orders/`: order lines, validation, totals, invoices
- `src/inventory/`: stock and reservations
- `src/customers/`: customers and their tiers
- `src/reports/`: totals per day
- `docs/`: the rules each area follows (`docs/orders.md`: coupons, shipping and savings, new in 0.4 and not built yet)

Read `docs/` before changing behaviour: the tests follow those rules.
