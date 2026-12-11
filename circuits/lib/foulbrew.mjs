// Shared helpers for Foul Brew proofs: secrets, commitments, packing and proof formatting.
// Used by the web client, the relayer, the bot runner and the tests, so every party builds
// exactly the same public inputs that the realm builds on chain.
import { buildPoseidon } from "circomlibjs";

export const N = 8;
export const MODE = { TICKET: 0, NIGHT: 1, REVEAL: 2 };
export const ROLE = { GNOME: 0, SPIKER: 1, HERBALIST: 2 };
export const NO_TARGET = 15;
const MASK80 = (1n << 80n) - 1n;

let P;
export async function poseidon() {
  if (!P) P = await buildPoseidon();
  return (...xs) => P.F.toObject(P(xs.map(BigInt)));
}

export const trunc80 = (x) => BigInt(x) & MASK80;

// A random secret below the BN254 scalar field (248 bits is enough and always in range).
export function randomSecret() {
  const b = new Uint8Array(31);
  globalThis.crypto.getRandomValues(b);
  return BigInt("0x" + Buffer.from(b).toString("hex"));
}

export async function idCommit(idSecret) {
  const h = await poseidon();
  return trunc80(h(idSecret));
}

export async function ticketCommit(idSecret, ticketSecret) {
  const h = await poseidon();
  return trunc80(h(idSecret, ticketSecret));
}

export async function nullifier(idSecret, tableId, mode, round = 0) {
  const h = await poseidon();
  return mode === MODE.TICKET ? h(idSecret, tableId, 1) : h(idSecret, tableId, mode, round);
}

// Three 80-bit values per field element, least significant first; 8 values -> 3 elements.
export function pack80(values) {
  const v = [...values].map(BigInt);
  if (v.length > N) throw new Error("too many values");
  while (v.length < 9) v.push(0n);
  const out = [];
  for (let k = 0; k < 3; k++) {
    let x = 0n;
    for (let j = 2; j >= 0; j--) {
      if (v[3 * k + j] > MASK80) throw new Error("value over 80 bits");
      x = (x << 80n) | v[3 * k + j];
    }
    out.push(x);
  }
  return out;
}

// tableId (64 bits) | round (16) | mode (4) | roles (2 bits per slot)
export function packCtx({ tableId, round = 0, mode, roles = [] }) {
  let x = BigInt(tableId) & ((1n << 64n) - 1n);
  if (BigInt(tableId) !== x) throw new Error("tableId over 64 bits");
  x |= BigInt(round) << 64n;
  x |= BigInt(mode) << 80n;
  roles.forEach((r, s) => { x |= BigInt(r) << BigInt(84 + 2 * s); });
  return x;
}

export const nightAction = (kind, target) => kind * 16 + (kind === 0 ? NO_TARGET : target);
export const revealAction = (seat, slot) => seat * 16 + slot;

export const hex32 = (n) => BigInt(n).toString(16).padStart(64, "0");

// Proof as the realm takes it: 8 values, 64 hex chars each, concatenated (512 chars).
export function proofHex(p) {
  return [p.pi_a[0], p.pi_a[1], p.pi_b[0][1], p.pi_b[0][0], p.pi_b[1][1], p.pi_b[1][0], p.pi_c[0], p.pi_c[1]]
    .map(hex32).join("");
}

export function ticketInput({ tableId, seats, idSecret, ticketSecret, seat }) {
  return {
    ctx: packCtx({ tableId, mode: MODE.TICKET }).toString(),
    seats: pack80(seats).map(String),
    idSecret: String(idSecret), ticketSecret: String(ticketSecret), seat: String(seat),
  };
}

export function moveInput({ tableId, round, mode, roles, seats, tickets, idSecret, ticketSecret, seat, slot, act = 0, choice = 0 }) {
  return {
    ctx: packCtx({ tableId, round, mode, roles }).toString(),
    seats: pack80(seats).map(String),
    tickets: pack80(tickets).map(String),
    idSecret: String(idSecret), ticketSecret: String(ticketSecret),
    seat: String(seat), slot: String(slot), act: String(act), choice: String(choice),
  };
}
