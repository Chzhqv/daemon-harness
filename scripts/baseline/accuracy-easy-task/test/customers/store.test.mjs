import test from "node:test";
import assert from "node:assert/strict";
import { createCustomers } from "../../src/customers/store.mjs";

test("adds customers and records what they spend", () => {
  const customers = createCustomers();
  const ann = customers.add(" Ann ", "north");
  assert.equal(ann.name, "Ann");
  assert.equal(customers.recordSpend(ann.id, 120), 120);
  assert.equal(customers.size(), 1);
  assert.throws(() => customers.get("cus-0"), /unknown customer/);
});
