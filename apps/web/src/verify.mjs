// Check a table's deal from public chain data alone. No wallet, no secrets.
//
// The realm deals roles to ticket slots from one seed: sha256 over the table id, the hash of
// every seat's revealed seed and every anonymous ticket. Anyone can redo that here. If any one
// seat kept its seed secret until the reveal, nobody (us included) could have known the deal
// in advance or steered it.
import * as fb from "../../../circuits/lib/foulbrew.mjs";

const ROLE = ["Gnome", "Spiker", "Herbalist"];
const hex = (b) => fb.toHex(b);

// t: a table as /v1/table/:id returns it. Returns { ready, checks: [{ name, ok, detail }] }.
export function verifyDeal(t) {
  if (!t.roles?.length) return { ready: false, checks: [], why: "The cards are not dealt yet." };
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // 1. Every revealed seed matches the commitment the seat posted when it sat down.
  const bad = t.seats.map((s, i) => [i, s]).filter(([, s]) => hex(fb.sha256Bytes(fb.fromHex(s.seedHex))) !== s.seedCommit);
  add("Each seed matches the commitment made at the seat",
    bad.length === 0,
    bad.length ? `Mismatch at mug ${bad.map(([i]) => i).join(", ")}.` : `${t.seats.length} of ${t.seats.length} seeds hash to their commitments, posted before anyone saw a ticket.`);

  // 2. The deal seed is exactly the mix of those seeds and the tickets.
  const seed = fb.dealSeed(BigInt(t.id), t.seats.map((s) => fb.fromHex(s.seedHex)), t.tickets.map((x) => BigInt("0x" + x)));
  add("The deal seed is the mix of every seed and ticket",
    hex(seed) === t.dealSeed,
    `Recomputed ${hex(seed).slice(0, 16)}…, chain has ${String(t.dealSeed).slice(0, 16)}….`);

  // 3. Dealing from that seed gives the roles the chain uses.
  const roles = fb.deal(t.size, seed);
  add("Shuffling with that seed gives the chain's roles",
    roles.length === t.roles.length && roles.every((r, k) => r === t.roles[k]),
    `Slots: ${roles.map((r, k) => `${k} ${ROLE[r]}`).join(", ")}.`);

  // 4. The counts are the fixed ones for this table size.
  const [sp, hb] = fb.counts(t.size);
  const n = (r) => t.roles.filter((x) => x === r).length;
  add("The right number of each card", n(1) === sp && n(2) === hb && n(0) === t.size - sp - hb,
    `${n(1)} Spiker, ${n(2)} Herbalist, ${n(0)} Gnomes for ${t.size} seats.`);

  return { ready: true, checks, roles, seed: hex(seed) };
}
