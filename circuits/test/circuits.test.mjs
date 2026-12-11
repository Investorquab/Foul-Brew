// Circuit tests: valid statements prove and verify; invalid witnesses cannot be proved.
// Needs build/ from scripts/setup.sh.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as snarkjs from "snarkjs";
import * as fb from "../lib/foulbrew.mjs";

const B = new URL("../build/", import.meta.url).pathname;
const art = (c) => ({ wasm: `${B}${c}_js/${c}.wasm`, zkey: `${B}${c}.zkey`, vk: JSON.parse(fs.readFileSync(`${B}${c}_vk.json`)) });
let T, M;

const tableId = 7n;
const ids = [11n, 22n, 33n, 44n, 55n, 66n];
const tix = [101n, 202n, 303n, 404n, 505n, 606n];
const order = [3, 0, 5, 1, 2, 4]; // slot -> seat (only the players know this)
const roles = [2, 0, 0, 0, 1, 0]; // by slot: slot 0 Herbalist (seat 3), slot 4 Spiker (seat 2)
let seats, tickets;
const slotOf = (seat) => order.indexOf(seat);

async function prove(c, input) {
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, c.wasm, c.zkey);
  assert.ok(await snarkjs.groth16.verify(c.vk, publicSignals, proof), "proof does not verify");
  return { proof, pub: publicSignals.map(BigInt) };
}
async function fails(c, input) {
  await assert.rejects(snarkjs.groth16.fullProve(input, c.wasm, c.zkey));
}
const move = (seat, extra) => fb.moveInput({ tableId, round: 1, mode: fb.MODE.NIGHT, roles, seats, tickets,
  idSecret: ids[seat], ticketSecret: tix[seat], seat, slot: slotOf(seat), ...extra });

before(async () => {
  T = art("ticket"); M = art("move");
  seats = await Promise.all(ids.map(fb.idCommit));
  tickets = await Promise.all(order.map((s) => fb.ticketCommit(ids[s], tix[s])));
});

test("ticket: a seated player gets one ticket", async () => {
  const { pub } = await prove(T, fb.ticketInput({ tableId, seats, idSecret: ids[2], ticketSecret: tix[2], seat: 2 }));
  assert.equal(pub[0], await fb.nullifier(ids[2], tableId, fb.MODE.TICKET));
  assert.equal(pub[1], await fb.ticketCommit(ids[2], tix[2]));
});

test("ticket: an outsider cannot get a ticket", async () => {
  await fails(T, fb.ticketInput({ tableId, seats, idSecret: 999n, ticketSecret: 1n, seat: 2 }));
});

test("ticket: an empty seat cannot be claimed", async () => {
  await fails(T, fb.ticketInput({ tableId, seats, idSecret: 0n, ticketSecret: 1n, seat: 7 }));
});

test("night: the Spiker poisons", async () => {
  const { pub } = await prove(M, move(2, { act: 1, choice: 5 }));
  assert.equal(pub[1], BigInt(fb.nightAction(1, 5)));
  assert.equal(pub[0], await fb.nullifier(ids[2], tableId, fb.MODE.NIGHT, 1));
});

test("night: the Herbalist protects", async () => {
  const { pub } = await prove(M, move(3, { act: 1, choice: 0 }));
  assert.equal(pub[1], BigInt(fb.nightAction(2, 0)));
});

test("night: a Gnome acting, a Gnome sleeping and a Spiker passing all look the same", async () => {
  const a = await prove(M, move(0, { act: 1, choice: 4 }));
  const b = await prove(M, move(1, { act: 0 }));
  const c = await prove(M, move(2, { act: 0, choice: 3 }));
  for (const p of [a, b, c]) assert.equal(p.pub[1], 15n);
});

test("night: a dead seat cannot move", async () => {
  const alive = [...seats]; alive[4] = 0n;
  await fails(M, fb.moveInput({ tableId, round: 1, mode: fb.MODE.NIGHT, roles, seats: alive, tickets,
    idSecret: ids[4], ticketSecret: tix[4], seat: 4, slot: slotOf(4), act: 1, choice: 0 }));
});

test("night: nobody can use another player's ticket", async () => {
  await fails(M, move(0, { slot: slotOf(2), act: 1, choice: 5 }));
});

test("night: a target off the table is refused", async () => {
  await fails(M, move(2, { act: 1, choice: 8 }));
});

test("reveal: a player opens seat and slot", async () => {
  const { pub } = await prove(M, move(2, { mode: fb.MODE.REVEAL, round: 0 }));
  assert.equal(pub[1], BigInt(fb.revealAction(2, slotOf(2))));
});

test("unknown modes are refused", async () => {
  await fails(M, move(2, { mode: 3 }));
  await fails(M, move(2, { mode: fb.MODE.TICKET }));
});

test("a proof does not verify for changed public signals", async () => {
  const { proof, pub } = await prove(M, move(2, { act: 1, choice: 5 }));
  const changed = pub.map(String); changed[1] = String(fb.nightAction(1, 4));
  assert.equal(await snarkjs.groth16.verify(M.vk, changed, proof), false);
});

test("packing: values over 80 bits are refused", () => {
  assert.throws(() => fb.pack80([1n << 80n]));
});

// snarkjs keeps curve worker threads alive; close them so the run ends.
after(async () => { await globalThis.curve_bn128?.terminate(); });
