# Money

- Amounts are plain numbers in the currency's main unit (dollars, not cents).
- `roundCents(x)` rounds to the nearest cent, halves up for the values we use: `0.126` is `0.13`, `0.124` is `0.12`.
- `sum(list)` adds and then rounds once.
- `formatMoney(x, currency)` is `"USD 12.30"`: the code, a space, two decimals.
