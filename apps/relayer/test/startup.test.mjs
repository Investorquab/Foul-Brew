// A relayer started while the chain's RPC is down must keep trying, not hang for ever.
import test from "node:test";
import assert from "node:assert/strict";
import { connectWithRetry } from "../src/chain.mjs";

test("an RPC that hangs is given up on and tried again", async () => {
  let calls = 0;
  const create = () => (++calls < 3 ? new Promise(() => {}) : Promise.resolve("provider"));
  const got = await connectWithRetry("http://x", { create, timeoutMs: 30, waitMs: 1, log: () => {} });
  assert.equal(got, "provider");
  assert.equal(calls, 3);
});

test("an RPC that answers 502 is tried again", async () => {
  let calls = 0;
  const create = async () => { if (++calls < 4) throw new Error("Bad status on response: 502"); return "provider"; };
  assert.equal(await connectWithRetry("http://x", { create, timeoutMs: 1000, waitMs: 1, log: () => {} }), "provider");
  assert.equal(calls, 4);
});
