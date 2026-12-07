# Pricing

- `priceOf(sku)` is the unit price from the catalog; an unknown sku throws.
- `discountFor(customer, subtotal)` is the share of the subtotal taken off, **as a fraction between 0 and 1**
  (`0.1` means ten percent). Tiers: bronze 0, silver 0.05, gold 0.1. Orders of 500 or more get 0.02 on top.
- `taxFor(region, amount)` is the tax on an amount that has already been discounted.
- An order's total is: subtotal, less the discount, plus tax on what is left, rounded to cents.
