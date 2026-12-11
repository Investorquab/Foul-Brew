// Audit F-3: one anonymous GET must not turn into many chain queries.
import test from "node:test";
import assert from "node:assert/strict";
import { qeval } from "../src/chain.mjs";
import { makeCache } from "../src/cache.mjs";

test("a read the chain refuses for good is asked once, not twenty times", async () => {
  let calls = 0;
  const provider = { evaluateExpression: async () => { calls++; throw new Error("panic: runtime error: index out of range [99998] with length 12"); } };
  await assert.rejects(qeval(provider, "gno.land/r/x", "tables[99998]", 20, 0));
  assert.equal(calls, 1, `the chain was asked ${calls} times`);
});

test("a flaky RPC is still retried", async () => {
  let calls = 0;
  const provider = { evaluateExpression: async () => { if (++calls < 3) throw new Error("fetch failed"); return "(1 int)"; } };
  assert.equal(await qeval(provider, "gno.land/r/x", "nextID", 20, 0), "(1 int)");
  assert.equal(calls, 3);
});

test("many browsers asking at once cost one read", async () => {
  const cached = makeCache();
  let calls = 0;
  const f = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return 7; };
  const got = await Promise.all(Array.from({ length: 50 }, () => cached("tables", 5000, f)));
  assert.ok(got.every((x) => x === 7));
  assert.equal(calls, 1, `${calls} reads for one key`);
});

test("a failed read is not kept", async () => {
  const cached = makeCache();
  let calls = 0;
  await assert.rejects(cached("k", 5000, async () => { calls++; throw new Error("x"); }));
  assert.equal(await cached("k", 5000, async () => { calls++; return 1; }), 1);
  assert.equal(calls, 2);
});
