// Backups of a table's secrets: a good one loads, a wrong or tampered one is refused.
import test from "node:test";
import assert from "node:assert/strict";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { Seat } from "../src/core.mjs";

const h10 = (x) => BigInt(x).toString(16).padStart(20, "0");
const memStore = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v) }; };
const newSeat = (table, store = memStore()) => new Seat({ table, signer: { address: async () => "g1me" }, prover: null, relayer: null, store });

async function backup(table) {
  const idSecret = fb.randomSecret(), ticketSecret = fb.randomSecret();
  const secrets = { idSecret: String(idSecret), ticketSecret: String(ticketSecret), seed: "ab".repeat(32),
    idCommit: h10(await fb.idCommit(idSecret)), ticketCommit: h10(await fb.ticketCommit(idSecret, ticketSecret)) };
  return { secrets, text: JSON.stringify({ table, ...secrets }) };
}

test("a backup for this table and seat loads", async () => {
  const { secrets, text } = await backup(7);
  const seat = newSeat(7);
  await seat.me();
  seat.state = { seats: [{ addr: "g1me", id: secrets.idCommit }] };
  assert.equal(seat.hasSecrets(), false);
  await seat.importSecrets(text);
  assert.equal(seat.hasSecrets(), true);
  assert.equal(seat.secrets.ticketCommit, secrets.ticketCommit);
  assert.equal(newSeat(7, { get: () => null, set() {} }).hasSecrets(), false);
});

test("wrong table, wrong seat, tampered or junk backups are refused", async () => {
  const { secrets, text } = await backup(7);
  const seat = newSeat(7);
  await seat.me();
  await assert.rejects(() => newSeat(8).importSecrets(text), /for table 7, not table 8/);
  await assert.rejects(() => seat.importSecrets("not json"), /not a Foul Brew backup/);
  await assert.rejects(() => seat.importSecrets(JSON.stringify({ ...JSON.parse(text), idSecret: "12345" })), /does not add up/);
  seat.state = { seats: [{ addr: "g1me", id: "0".repeat(19) + "1" }] };
  await assert.rejects(() => seat.importSecrets(text), /different seat/);
  assert.equal(seat.hasSecrets(), false, secrets.idCommit);
});
