// The relayer: takes anonymous proofs from players' browsers and sends them from its own key,
// so the chain sees one relayer address for every ticket, night move and reveal.
//
// Each proof is checked here first, against public inputs rebuilt from the table's on-chain
// state, so a bad or stale proof costs the relayer nothing. The relayer cannot change a proof:
// the realm rebuilds the same public inputs and verifies again.
//
// It also runs the house bots, funds no-wallet burners for bot tables, and serves table reads.
//
// env: RPC_URL, REALM, RELAYER_KEY_FILE, BOTS_KEY_FILE, SPONSOR_KEY_FILE (json with mnemonics),
//      ZK_DIR, DATA_DIR, HOST, PORT, ALLOW_ORIGIN, TRUST_PROXY (use x-forwarded-for for rate limits)
import http from "node:http";
import fs from "node:fs";
import * as snarkjs from "snarkjs";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { Sender, connect, readTable, tableCount, qeval, height } from "./chain.mjs";
import { House } from "./bots.mjs";
import { expectedPublics } from "./publics.mjs";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:26657";
const REALM = process.env.REALM ?? "gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew";
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const ORIGIN = process.env.ALLOW_ORIGIN ?? "*";
const VK_DIR = process.env.ZK_DIR ?? new URL("../../../zk/", import.meta.url).pathname; // proving and verifying keys
const MAX_BODY = 16 * 1024;

const PHASE = { TICKETS: 1, NIGHT: 3, REVEAL: 5, END_REVEAL: 6 };
const KINDS = {
  ticket: { func: "Ticket", circuit: "ticket", phases: [PHASE.TICKETS], gas: 30_000_000 },
  night: { func: "NightMove", circuit: "move", phases: [PHASE.NIGHT], gas: 30_000_000 },
  reveal: { func: "RevealRole", circuit: "move", phases: [PHASE.REVEAL, PHASE.END_REVEAL], gas: 30_000_000 },
};

const log = (s) => console.log(`${new Date().toISOString()} ${s}`);
const vk = { ticket: JSON.parse(fs.readFileSync(VK_DIR + "ticket_vk.json")), move: JSON.parse(fs.readFileSync(VK_DIR + "move_vk.json")) };
const provider = await connect(RPC);
const relayer = await Sender.fromMnemonic(provider, JSON.parse(fs.readFileSync(process.env.RELAYER_KEY_FILE)).mnemonic, { log });
const seen = new Set(); // nullifiers already accepted by this process
const DATA = process.env.DATA_DIR ?? new URL("../data/", import.meta.url).pathname;
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const keyFile = (env) => (process.env[env] ? JSON.parse(fs.readFileSync(process.env[env], "utf8")) : null);

const botKeys = keyFile("BOTS_KEY_FILE");
const house = botKeys
  ? await new House({ provider, pkg: REALM, relayer, dataFile: DATA + "house.json", buildDir: VK_DIR, log,
      bots: await Promise.all(botKeys.map((k) => Sender.fromMnemonic(provider, k.mnemonic, { log }))) }).init()
  : null;
const sponsorKey = keyFile("SPONSOR_KEY_FILE");
const sponsor = sponsorKey ? await Sender.fromMnemonic(provider, sponsorKey.mnemonic, { log }) : null;

class Refused extends Error {}

async function relay(kind, body) {
  const k = KINDS[kind];
  const table = Number(body.table);
  if (!Number.isSafeInteger(table) || table < 1) throw new Refused("bad table");
  const pub = body.publicSignals;
  if (!Array.isArray(pub) || pub.length !== (kind === "ticket" ? 6 : 9) || !pub.every((x) => /^\d{1,78}$/.test(String(x)))) {
    throw new Refused("bad public signals");
  }
  const nul = fb.hex32(pub[0]);
  if (seen.has(`${table}/${nul}`)) throw new Refused("this proof was already relayed");

  const t = await readTable(provider, REALM, table);
  if (!k.phases.includes(t.phase)) throw new Refused("the table is not in the phase for this proof");
  const want = expectedPublics(kind, t).map(String);
  if (want.some((w, i) => w !== String(pub[i + 2]))) throw new Refused("proof is for a different table state");
  if ((await qeval(provider, REALM, `tables[${table - 1}].used["${nul}"]`)).startsWith("(true")) {
    throw new Refused("this proof was already used");
  }
  let valid = false;
  try {
    valid = await snarkjs.groth16.verify(vk[k.circuit], pub.map(String), body.proof, { info() {}, warn() {}, error() {}, debug() {} });
  } catch {}
  if (!valid) throw new Refused("invalid proof");

  let proofHex;
  try {
    proofHex = fb.proofHex(body.proof);
  } catch {
    throw new Refused("bad proof encoding");
  }
  const out = BigInt(pub[1]);
  const args = kind === "ticket"
    ? [table, nul, out.toString(16).padStart(20, "0"), proofHex]
    : [table, nul, Number(out), proofHex];
  seen.add(`${table}/${nul}`);
  try {
    const r = await relayer.call(REALM, k.func, args, { gas: k.gas });
    log(`${kind} table ${table}: ${r.ambiguous ? "landed" : `h=${r.height} gas=${r.gasUsed}`}`);
    return { ok: true, hash: r.hash ?? null, height: r.height ?? null };
  } catch (e) {
    if (!e.landed) seen.delete(`${table}/${nul}`);
    throw new Refused(`the chain refused it: ${String(e.message).replace(/\s+/g, " ").slice(0, 200)}`);
  }
}

// ---- No-wallet burners ----
// A burner gets one grant: the bond, gas and the storage deposit for one game at a bot table.
const GRANT = 1_000_000;
const SPONSOR_FILE = DATA + "sponsored.json";
const sponsored = fs.existsSync(SPONSOR_FILE) ? JSON.parse(fs.readFileSync(SPONSOR_FILE, "utf8")) : { addrs: {}, days: {} };
const hits = new Map(); // ip -> timestamps, for rate limits

function limit(ip, key, max, windowMs) {
  const k = `${key}/${ip}`;
  const now = Date.now();
  const xs = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
  if (xs.length >= max) return false;
  xs.push(now);
  hits.set(k, xs);
  return true;
}

async function fundBurner(ip, body) {
  if (!sponsor) throw new Refused("no-wallet play is off on this relayer");
  const addr = String(body.address ?? "");
  if (!/^g1[02-9ac-hj-np-z]{38}$/.test(addr)) throw new Refused("bad address");
  if (sponsored.addrs[addr]) throw new Refused("this burner was already funded");
  const day = new Date().toISOString().slice(0, 10);
  if ((sponsored.days[day] ?? 0) >= 300) throw new Refused("today's no-wallet seats are used up; try Adena");
  if (!limit(ip, "sponsor", 3, 24 * 3600 * 1000)) throw new Refused("too many burners from here today");
  sponsored.addrs[addr] = Date.now();
  sponsored.days[day] = (sponsored.days[day] ?? 0) + 1;
  fs.writeFileSync(SPONSOR_FILE, JSON.stringify(sponsored), { mode: 0o600 });
  const r = await sponsor.transfer(addr, GRANT);
  log(`funded burner ${addr}`);
  return { ok: true, amount: GRANT, height: r.height ?? null };
}

// ---- Reads, cached briefly so many browsers cost one chain query ----
const cache = new Map();
async function cached(key, ms, f) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.value;
  const value = await f();
  cache.set(key, { at: Date.now(), value });
  return value;
}

function reply(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": ORIGIN, "access-control-allow-headers": "content-type" });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new Refused("too large");
  }
  return JSON.parse(raw || "{}");
}

async function route(req, ip) {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  if (req.method === "GET" && path === "/v1/health") {
    return { ok: true, realm: REALM, relayer: await relayer.address(), sponsor: sponsor ? await sponsor.address() : null,
      bots: house ? house.botAddrs : [], noWallet: Boolean(sponsor && house) };
  }
  if (req.method === "GET" && path === "/v1/tables") {
    return cached("tables", 5000, async () => {
      const n = await tableCount(provider, REALM);
      const ids = [...Array(Math.min(n, 20)).keys()].map((i) => n - i);
      const tables = await Promise.all(ids.map((id) => readTable(provider, REALM, id, { logTail: 0 }).catch(() => null)));
      return { count: n, tables: tables.filter(Boolean).map(({ id, size, slow, invite, phase, seats, winner }) =>
        ({ id, size, slow, invite, phase, seated: seats.length, players: seats.map((x) => x.addr), house: house ? seats.some((x) => house.botAddrs.includes(x.addr)) : false, winner })) };
    });
  }
  let m = /^\/v1\/table\/(\d{1,12})$/.exec(path);
  if (req.method === "GET" && m) {
    const id = Number(m[1]);
    return cached(`t/${id}`, 1500, async () => {
      const [t, h] = await Promise.all([readTable(provider, REALM, id).catch(() => { throw new Refused("no such table"); }), cached("height", 2500, () => height(provider))]);
      return { ...t, height: h };
    });
  }
  if (path === "/v1/house") {
    if (!house) throw new Refused("house bots are off on this relayer");
    if (req.method === "GET") return { waiting: house.waiting() };
    if (req.method === "POST") {
      const w = house.waiting();
      if (w.length) return { table: w[0] };
      if (!limit(ip, "house", 4, 3600 * 1000)) throw new Refused("too many new tables from here; try again later");
      return { table: await house.open() };
    }
  }
  if (req.method === "POST" && path === "/v1/sponsor") return fundBurner(ip, await readBody(req));
  m = /^\/v1\/(ticket|night|reveal)$/.exec(path);
  if (req.method === "POST" && m) {
    if (!limit(ip, "proof", 120, 3600 * 1000)) throw new Refused("too many proofs from here");
    return relay(m[1], await readBody(req));
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return reply(res, 204, {});
  const ip = (process.env.TRUST_PROXY && String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim()) || req.socket.remoteAddress;
  try {
    const out = await route(req, ip);
    if (out === null) return reply(res, 404, { error: "not found" });
    reply(res, 200, out);
  } catch (e) {
    if (e instanceof Refused) return reply(res, 400, { error: e.message });
    if (e instanceof SyntaxError) return reply(res, 400, { error: "bad json" });
    log(`error: ${e.stack ?? e}`);
    reply(res, 500, { error: String(e.message ?? "relayer error").slice(0, 200) });
  }
});
server.listen(PORT, HOST, async () => log(`relayer ${await relayer.address().catch(() => "?")} on :${PORT} for ${REALM}`));

if (house) {
  const loop = async () => {
    await house.tick().catch((e) => log(`house: ${e.message}`));
    setTimeout(loop, 3000);
  };
  loop();
}
