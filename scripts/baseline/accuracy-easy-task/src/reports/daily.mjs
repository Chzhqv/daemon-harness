import { sum } from "../money/add.mjs";
import { dayOf, eachDay } from "../dates/range.mjs";
import { orderTotal } from "../orders/total.mjs";

/** The total sold on each day from `start` to `end`: [{ day, total, orders }], a day without orders included. */
export function dailyTotals(orders, start, end) {
  return eachDay(start, end).map((day) => {
    const ofDay = orders.filter((o) => dayOf(o.at) === day);
    return { day, total: sum(ofDay.map(orderTotal)), orders: ofDay.length };
  });
}
