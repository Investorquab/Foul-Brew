// End to end against a running relayer: a no-wallet burner gets funded, joins a house table
// and plays it to the end with the same core module the browser uses.
// usage: node scripts/house-e2e.mjs <relayer-url> <rpc-url> <realm> <out.json>
import fs from "node:fs";
import { Bip39, Random } from "../../relayer/node_modules/@cosmjs/crypto/build/index.js";
import * as snarkjs from "../../../circuits/node_modules/snarkjs/main.js";
import { Sender, connect, sleep } from "../../relayer/src/chain.mjs";
import { Seat, Relayer, PHASE, PHASE_NAMES, ROLE_NAMES, SKIP } from "../src/core.mjs";

const [relayerUrl, rpc, realm, out] = process.argv.slice(2);
const B = new URL("../../../circuits/build/", import.meta.url).pathname;
const say = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const rec = { events: [], proofMs: [] };
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

const provider = await connect(rpc);
const mnemonic = Bip39.encode(Random.getBytes(32)).toString();
const burner = await Sender.fromMnemonic(provider, mnemonic, { log: say });
const addr = await burner.address();
const signer = { address: () => burner.address(), call: (f, a, o) => burner.call(realm, f, a, o) };
const relayer = new Relayer(relayerUrl);
const mem = new Map();

say(`burner ${addr}`);
rec.burner = addr;
await relayer.sponsor(addr);
for (let i = 0; i < 40 && (await burner.wallet.getBalance("ugnot").catch(() => 0)) < 500_000; i++) await sleep(2000);
const { table } = await relayer.house();
say(`house table ${table}`);
rec.table = table;

const seat = new Seat({ table, signer, relayer, store: { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) },
  prover: (c, input) => snarkjs.groth16.fullProve(input, `${B}${c}_js/${c}.wasm`, `${B}${c}.zkey`),
  onEvent: (kind, text, extra) => { say(`  ${text}`); rec.events.push({ at: Date.now(), kind, text }); if (extra?.ms) rec.proofMs.push(extra); } });
await seat.sit();

let last = "";
const voted = new Set();
for (;;) {
  const s = await seat.refresh().catch((e) => (say(`read failed: ${e.message}`), null));
  if (!s) { await sleep(3000); continue; }
  const me = seat.seatIndex();
  const tag = `${PHASE_NAMES[s.phase]} r${s.round} proofs ${s.proofs}`;
  if (tag !== last) { say(`phase ${tag}; my role ${ROLE_NAMES[seat.role()] ?? "?"}`); last = tag; }
  if (s.phase === PHASE.OVER || s.phase === PHASE.CANCELLED) break;
  await seat.auto().catch((e) => say(`auto: ${e.message}`));
  const others = s.seats.map((_, k) => k).filter((k) => k !== me && s.seats[k].alive);
  if (s.phase === PHASE.NIGHT && s.seats[me].alive && !seat.nightDone()) {
    const r = seat.role();
    await seat.night(r === 1 ? pick(others) : r === 2 ? me : null).catch((e) => say(`night: ${e.message}`));
  }
  if (s.phase === PHASE.DAY && s.seats[me].alive && !voted.has(s.round)) {
    voted.add(s.round);
    await seat.vote(pick(others)).catch((e) => say(`vote: ${e.message}`));
  }
  await sleep(2500);
}
const s = seat.state;
rec.winner = s.winner;
rec.myRole = ROLE_NAMES[seat.role()];
fs.writeFileSync(out, JSON.stringify(rec, null, 2));
say(`over: ${s.winner}; I was ${rec.myRole}`);
await globalThis.curve_bn128?.terminate();
