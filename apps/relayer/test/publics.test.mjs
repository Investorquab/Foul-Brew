import { test } from "node:test";
import assert from "node:assert/strict";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { expectedPublics } from "../src/publics.mjs";
import { goUnquote } from "../src/chain.mjs";

const h10 = (x) => BigInt(x).toString(16).padStart(20, "0");
const ids = [11n, 22n, 33n, 44n, 55n], tickets = [101n, 202n, 303n, 404n, 505n], roles = [0, 1, 0, 0, 2];
const table = (alive) => ({ id: 9, round: 2, roles, seats: ids.map((x, i) => ({ id: h10(x), alive: alive[i] })), tickets: tickets.map(h10) });

test("ticket publics match what the prover commits to", () => {
  const inp = fb.ticketInput({ tableId: 9n, seats: ids, idSecret: 1n, ticketSecret: 2n, seat: 0 });
  assert.deepEqual(expectedPublics("ticket", table([1, 1, 1, 1, 1])).map(String), [inp.ctx, ...inp.seats]);
});

test("night publics leave dead seats out; reveal publics keep them", () => {
  const alive = [true, false, true, true, true];
  const living = ids.map((x, i) => (alive[i] ? x : 0n));
  const night = fb.moveInput({ tableId: 9n, round: 2, mode: fb.MODE.NIGHT, roles, seats: living, tickets, idSecret: 1n, ticketSecret: 2n, seat: 0, slot: 0 });
  assert.deepEqual(expectedPublics("night", table(alive)).map(String), [night.ctx, ...night.seats, ...night.tickets]);
  const rev = fb.moveInput({ tableId: 9n, round: 0, mode: fb.MODE.REVEAL, roles, seats: ids, tickets, idSecret: 1n, ticketSecret: 2n, seat: 0, slot: 0 });
  assert.deepEqual(expectedPublics("reveal", table(alive)).map(String), [rev.ctx, ...rev.seats, ...rev.tickets]);
});

test("Go-quoted strings from qeval decode to the original bytes", () => {
  assert.deepEqual([...goUnquote('"Q\\x92\\xe4\\t\\"\\\\é"')], [0x51, 0x92, 0xe4, 9, 34, 92, 0xc3, 0xa9]);
  assert.deepEqual([...goUnquote('"\\x00\\a\\u2028"')], [0, 7, 0xe2, 0x80, 0xa8]);
});
