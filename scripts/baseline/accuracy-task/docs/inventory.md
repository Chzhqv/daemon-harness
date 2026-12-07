# Inventory

- `createStock(initial)` holds a quantity per sku. `take` throws when there is not enough.
- `reserve(stock, lines)` takes every line or none: when one line cannot be taken, what was taken is put back.
