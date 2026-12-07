# Orders

An order is `{ customer, lines, coupon?, shipping? }`.

## Coupons

- `order.coupon` is an amount of money off: `15` is fifteen off. An order without one has a coupon of `0`.
- It comes off after the customer's discount and before tax.
- What is left never goes below zero.

## Shipping

- `shippingCost(order)` is what shipping costs for an order; `orderTotal` adds it.
- `order.shipping` is `"standard"` (costs 6) or `"express"` (costs 15). An order without it is collected
  in the shop and pays no shipping. Any other value throws `unknown shipping: <value>`.
- Standard shipping is free when the goods come to 100 or more. Express is never free.
- Shipping is added after tax and is not taxed.

## Savings

- `savings(order)` is the money the customer's discount took off the subtotal, rounded to cents: a gold
  customer with a subtotal of 200 saved 20. A coupon is not a saving.

## How the parts fit

`orderTotal(order)` works in this order:

1. the subtotal of the lines
2. less the customer's discount
3. less the coupon, not below zero: this is what the goods come to
4. plus tax on that amount
5. plus shipping, judged on the amount of step 3
6. rounded to cents
