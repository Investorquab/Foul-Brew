// The deal check passes on an honest table and fails when anything is changed.
import test from "node:test";
import assert from "node:assert/strict";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { verifyDeal } from "../src/verify.mjs";

const hex = fb.toHex;
function honestTable(id = 12, size = 5) {
  const seeds = Array.from({ length: size }, (_, i) => Uint8Array.from({ length: 32 }, (_, k) => (i * 31 + k * 7) & 255));
  const tickets = Array.from({ length: size }, (_, i) => BigInt(1000 + i * 7919));
  const seed = fb.dealSeed(BigInt(id), seeds, tickets);
  return {
    id, size,
    seats: seeds.map((s) => ({ seedHex: hex(s), seedCommit: hex(fb.sha256Bytes(s)) })),
    tickets: tickets.map((x) => x.toString(16).padStart(20, "0")),
    dealSeed: hex(seed),
    roles: fb.deal(size, seed),
  };
}
const oks = (r) => r.checks.map((c) => c.ok);

test("an honest table passes every check", () => {
  for (const size of [5, 6, 7, 8]) {
    const r = verifyDeal(honestTable(3, size));
    assert.equal(r.ready, true);
    assert.deepEqual(oks(r), [true, true, true, true], `size ${size}`);
  }
});

test("before the deal there is nothing to check", () => {
  assert.equal(verifyDeal({ ...honestTable(), roles: [] }).ready, false);
});

test("a changed seed, ticket, deal seed or role is caught", () => {
  const t = honestTable();
  const seedSwap = structuredClone(t); seedSwap.seats[2].seedHex = "ff" + seedSwap.seats[2].seedHex.slice(2);
  assert.equal(verifyDeal(seedSwap).checks[0].ok, false);
  const ticketSwap = structuredClone(t); ticketSwap.tickets[0] = "0".repeat(19) + "1";
  assert.equal(verifyDeal(ticketSwap).checks[1].ok, false);
  const rolesSwap = structuredClone(t); const k = rolesSwap.roles.indexOf(1); rolesSwap.roles[k] = 0; rolesSwap.roles[(k + 1) % 5] = 1;
  assert.equal(verifyDeal(rolesSwap).checks[2].ok, false);
  const otherTable = structuredClone(t); otherTable.id = 13;
  assert.equal(verifyDeal(otherTable).checks[1].ok, false);
});
