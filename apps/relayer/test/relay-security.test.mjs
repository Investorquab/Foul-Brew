// Attacks on the relayer's proof checks, with the chain faked. Each test asserts the attack fails.
import test from "node:test";
import assert from "node:assert/strict";
import { makeRelay } from "../src/relay.mjs";
import { expectedPublics } from "../src/publics.mjs";

const ids = ["37fdb8426fa46ce92bfe", "a7ca175ba4aa8395c8bf", "3cac4ca57ddd3d3b2551", "2292741cd65fd4b4ab83", "70455e0cd15ad961cc62"];
const table = { id: 9, phase: 1, round: 0, roles: [], tickets: [], seats: ids.map((id) => ({ id, alive: true })) };
const proof = { pi_a: ["1", "2", "1"], pi_b: [["3", "4"], ["5", "6"], ["1", "0"]], pi_c: ["7", "8", "1"] };
const body = () => ({ table: 9, proof, publicSignals: ["12345", "999", ...expectedPublics("ticket", table).map(String)] });

// A chain where a nullifier counts as used once a send has landed (one block later).
function fakeChain() {
  const used = new Set();
  let sends = 0;
  const relay = makeRelay({
    readTable: async () => structuredClone(table),
    isUsed: async (_t, nul) => used.has(nul),
    verify: async () => true, // a valid proof from a real seat
    send: async (_f, args) => {
      sends++;
      await new Promise((r) => setTimeout(r, 30));
      if (used.has(args[1])) throw new Error("this proof's nullifier was already used"); // the chain refuses, the fee is spent
      used.add(args[1]);
      return { height: 1, gasUsed: 1 };
    },
  });
  return { relay, sends: () => sends };
}

// F-2: the same valid proof posted many times at once must be sent to the chain once.
// Every extra send fails on chain but still costs the relayer its fee.
test("the same proof sent 20 times at once costs one transaction", async () => {
  const c = fakeChain();
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => c.relay("ticket", body())));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(c.sends(), 1, `the relayer paid for ${c.sends()} transactions`);
});

test("a refused proof can be retried once the first attempt is over", async () => {
  let fail = true;
  const relay = makeRelay({
    readTable: async () => structuredClone(table), isUsed: async () => false, verify: async () => true,
    send: async () => { if (fail) { fail = false; throw new Error("transient"); } return { height: 2 }; },
  });
  await assert.rejects(() => relay("ticket", body()));
  assert.equal((await relay("ticket", body())).ok, true);
});

// A nullifier plus the field order is the same number to the proof system but a new key to
// the chain. The relayer must refuse it before paying for a send.
test("a signal at or above the field order is refused before any send", async () => {
  const R = 21888242871839275222246405745257275088548364400416722157935180291035263297281n;
  const c = fakeChain();
  const b = body();
  b.publicSignals[0] = String(12345n + R);
  await assert.rejects(() => c.relay("ticket", b), /out of range/);
  assert.equal(c.sends(), 0);
});

test("a client cannot pick its own rate-limit address through X-Forwarded-For", async () => {
  const { clientIp } = await import("../src/relay.mjs");
  const req = (xff) => ({ headers: xff ? { "x-forwarded-for": xff } : {}, socket: { remoteAddress: "127.0.0.1" } });
  assert.equal(clientIp(req("6.6.6.6, 203.0.113.7"), true), "203.0.113.7");
  assert.equal(clientIp(req("203.0.113.7"), true), "203.0.113.7");
  assert.equal(clientIp(req(""), true), "127.0.0.1");
  assert.equal(clientIp(req("6.6.6.6"), false), "127.0.0.1");
});
