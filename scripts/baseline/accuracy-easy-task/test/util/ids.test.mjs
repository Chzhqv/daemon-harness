import test from "node:test";
import assert from "node:assert/strict";
import { newId, resetIds } from "../../src/util/ids.mjs";

test("ids grow and carry their prefix", () => {
  resetIds();
  assert.equal(newId("ord"), "ord-1");
  assert.equal(newId("cus"), "cus-2");
});
