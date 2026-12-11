// Plays one whole 5-seat game on a live chain: five player keys sit and vote in public,
// and a separate relayer key sends every ticket, night proof and reveal, so the chain never
// sees which seat sent which proof.
// usage: node scripts/live-game.mjs <rpc-url> <realm-path> <players.json> <relayer.json> <out.json>
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { Sender, connect, qeval, qnum, height, sleep } from "../src/chain.mjs";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import * as snarkjs from "../../../circuits/node_modules/snarkjs/main.js";

const [rpc, pkg, playersFile, relayerFile, outFile] = process.argv.slice(2);
const N = 5;
const B = new URL("../../../circuits/build/", import.meta.url).pathname;
const record = { rpc, pkg, startedAt: new Date().toISOString(), steps: [], proofMs: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(record, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2), { mode: 0o600 });
const say = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

const prov = await connect(rpc);
const keys = JSON.parse(fs.readFileSync(playersFile)).slice(0, N);
const players = await Promise.all(keys.map((k) => Sender.fromMnemonic(prov, k.mnemonic, { log: say })));
const relayer = await Sender.fromMnemonic(prov, JSON.parse(fs.readFileSync(relayerFile)).mnemonic, { log: say });

async function step(label, sender, func, args, opts) {
  const r = await sender.call(pkg, func, args, opts);
  record.steps.push({ label, func, from: await sender.address(), ...r });
  save();
  say(`${label}: ${r.ambiguous ? "landed (reply lost)" : `ok h=${r.height} gas=${r.gasUsed}`}`);
  return r;
}
const prove = async (c, input) => {
  const t0 = Date.now();
  const r = await snarkjs.groth16.fullProve(input, `${B}${c}_js/${c}.wasm`, `${B}${c}.zkey`);
  record.proofMs.push({ circuit: c, ms: Date.now() - t0 });
  return { proof: fb.proofHex(r.proof), nul: fb.hex32(r.publicSignals[0]), out: BigInt(r.publicSignals[1]) };
};
const h10 = (x) => BigInt(x).toString(16).padStart(20, "0");
const rnd = () => BigInt("0x" + randomBytes(31).toString("hex"));

const PHASE = ["open", "tickets", "seeds", "night", "day", "reveal", "end reveal", "over", "cancelled"];
let id;
const phase = async () => qnum(await qeval(prov, pkg, `tables[${id - 1}].Phase`));
async function waitPhase(want, label) {
  for (let i = 0; ; i++) {
    const p = await phase();
    if (want.includes(p)) return p;
    if (i % 10 === 0) say(`waiting for ${want.map((w) => PHASE[w]).join("/")} (${label}); now ${PHASE[p]}`);
    await sleep(3000);
  }
}

// Secrets live only in this process and the private record.
const ids = [...Array(N)].map(rnd), tix = [...Array(N)].map(rnd);
const seeds = [...Array(N)].map(() => randomBytes(32));
const idc = await Promise.all(ids.map(fb.idCommit));
record.secrets = { ids, tix, seeds: seeds.map((s) => s.toString("hex")) };

// 1. Open a table and find its id: the next id before the call, checked against the creator after.
const before = qnum(await qeval(prov, pkg, "nextID"));
await step("open table", players[0], "NewTable", [N, false, ""], { gas: 6_000_000 });
id = before;
const creator = await qeval(prov, pkg, `tables[${id - 1}].Creator`);
if (!creator.includes(await players[0].address())) throw new Error(`table ${id} is not ours: ${creator}`);
record.table = id;
say(`table ${id}`);

// Ticket proofs need only the seat commitments, so they are made before anyone sits.
const ticketOrder = [...Array(N).keys()].sort(() => Math.random() - 0.5);
const ticketProofs = {};
for (const s of ticketOrder) ticketProofs[s] = await prove("ticket", fb.ticketInput({ tableId: BigInt(id), seats: idc, idSecret: ids[s], ticketSecret: tix[s], seat: s }));

// 2. Seats, in order, each with the 0.5 GNOT bond.
for (let s = 0; s < N; s++) {
  const sc = createHash("sha256").update(seeds[s]).digest("hex");
  await step(`seat ${s} sits`, players[s], "Sit", [id, h10(idc[s]), sc, ""], { send: 500_000, gas: 8_000_000 });
}
await waitPhase([1], "tickets");

// 3. The relayer sends the tickets in a shuffled order; arrival order is the slot order.
const tickets = [];
for (const s of ticketOrder) {
  const p = ticketProofs[s];
  await step(`ticket (from the relayer)`, relayer, "Ticket", [id, p.nul, h10(p.out), p.proof], { gas: 40_000_000 });
  tickets.push(p.out);
}
const slotOf = (s) => ticketOrder.indexOf(s);
await waitPhase([2], "seeds");

// 4. Seeds, all at once.
await Promise.all(players.map((pl, s) => step(`seat ${s} reveals its seed`, pl, "RevealSeed", [id, seeds[s].toString("hex")], { gas: 12_000_000 })));
await waitPhase([3], "night 1");
const roles = fb.deal(N, fb.dealSeed(BigInt(id), seeds, tickets));
const roleOf = (s) => roles[slotOf(s)];
const S = [...Array(N).keys()].find((s) => roleOf(s) === 1);
const H = [...Array(N).keys()].find((s) => roleOf(s) === 2);
const G = [...Array(N).keys()].filter((s) => roleOf(s) === 0);
record.roles = { bySlot: roles, ticketOrder, spiker: S, herbalist: H, gnomes: G };
save();
say(`dealt (known only to this script): spiker ${S}, herbalist ${H}, gnomes ${G}`);

const alive = new Set([...Array(N).keys()]);
async function night(round, poison, protect) {
  const living = idc.map((c, i) => (alive.has(i) ? c : 0n));
  const moves = [];
  for (const s of [...alive]) {
    const r = roleOf(s);
    const act = (r === 1 && poison >= 0) || (r === 2 && protect >= 0) ? 1 : 0;
    const choice = r === 1 ? Math.max(poison, 0) : r === 2 ? Math.max(protect, 0) : (s + 1) % N;
    moves.push(await prove("move", fb.moveInput({ tableId: BigInt(id), round, mode: fb.MODE.NIGHT, roles, seats: living, tickets,
      idSecret: ids[s], ticketSecret: tix[s], seat: s, slot: slotOf(s), act, choice })));
  }
  moves.sort(() => Math.random() - 0.5);
  for (const m of moves) await step(`night ${round} proof (from the relayer)`, relayer, "NightMove", [id, m.nul, Number(m.out), m.proof], { gas: 40_000_000 });
}
async function reveal(s, end) {
  const p = await prove("move", fb.moveInput({ tableId: BigInt(id), round: 0, mode: fb.MODE.REVEAL, roles, seats: idc, tickets,
    idSecret: ids[s], ticketSecret: tix[s], seat: s, slot: slotOf(s) }));
  await step(`seat ${s} reveals${end ? " at the end" : ""} (from the relayer)`, relayer, "RevealRole", [id, p.nul, Number(p.out), p.proof], { gas: 40_000_000 });
}
async function vote(target) {
  await Promise.all([...alive].map((s) => step(`seat ${s} votes ${target}`, players[s], "Vote", [id, target], { gas: 10_000_000 })));
}

// Night 1: the Spiker poisons a Gnome and the Herbalist saves that Gnome.
await night(1, G[0], G[0]);
await waitPhase([4], "day 1");
// Day 1: the table throws out a Gnome, who reveals.
await vote(G[1]); alive.delete(G[1]);
await waitPhase([5], "reveal"); await reveal(G[1]);
// Night 2: the Spiker poisons another Gnome; the Herbalist guards themself. The Gnome dies.
await waitPhase([3], "night 2");
await night(2, G[2], H); alive.delete(G[2]);
await waitPhase([5], "reveal"); await reveal(G[2]);
// Day 2: the table throws out the Spiker. The Gnomes win, and everyone left reveals.
await waitPhase([4], "day 2");
await vote(S); alive.delete(S);
await waitPhase([5], "reveal"); await reveal(S);
await waitPhase([6], "end reveal");
for (const s of [...alive].sort()) await reveal(s, true);
await waitPhase([7], "over");

record.winner = await qeval(prov, pkg, `tables[${id - 1}].Winner`);
record.finishedAt = new Date().toISOString();
record.endHeight = await height(prov);
save();
say(`game over: ${record.winner}`);
await globalThis.curve_bn128?.terminate();
