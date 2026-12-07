import { check } from "../util/assert.mjs";
import { newId } from "../util/ids.mjs";

export function createCustomers() {
  const byId = new Map();
  return {
    add(name, region = "none") {
      check(typeof name === "string" && name.trim() !== "", "a customer needs a name");
      const customer = { id: newId("cus"), name: name.trim(), region, spent: 0 };
      byId.set(customer.id, customer);
      return customer;
    },
    get(id) {
      check(byId.has(id), `unknown customer: ${id}`);
      return byId.get(id);
    },
    recordSpend(id, amount) {
      const customer = this.get(id);
      customer.spent += amount;
      return customer.spent;
    },
    size() {
      return byId.size;
    },
  };
}
