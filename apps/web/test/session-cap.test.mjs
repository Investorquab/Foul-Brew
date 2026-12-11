// Audit hardening: a stolen session key must not be able to post a bond.
import test from "node:test";
import assert from "node:assert/strict";
import { BOND, SESSION_CAP } from "../src/core.mjs";

test("a session key's daily limit is below one bond", () => {
  assert.ok(SESSION_CAP < BOND, `cap ${SESSION_CAP} >= bond ${BOND}`);
  assert.ok(SESSION_CAP >= 20 * 10_001, "still enough for twenty moves at the default gas");
});
