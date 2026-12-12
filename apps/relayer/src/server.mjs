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
import { createHash } from "node:crypto";
import * as snarkjs from "snarkjs";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { Sender, connectWithRetry, readTable, tableCount, qeval, height } from "./chain.mjs";
import { House } from "./bots.mjs";
import { makeRelay, Refused, clientIp } from "./relay.mjs";
import { makeCache } from "./cache.mjs";
import { makeSponsorBook } from "./sponsor.mjs";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:26657";
const REALM = process.env.REALM ?? "gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew";
// Table talk needs a realm that takes Say on quick tables (r/foulbrew_v2 and later). Off by
// default, so the bots never send a line the realm would refuse.
const TALK = process.env.TABLE_TALK === "1";
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const ORIGIN = process.env.ALLOW_ORIGIN ?? "*";
const VK_DIR = process.env.ZK_DIR ?? new URL("../../../zk/", import.meta.url).pathname; // proving and verifying keys
const MAX_BODY = 16 * 1024;

const log = (s) => console.log(`${new Date().toISOString()} ${s}`);
const vk = { ticket: JSON.parse(fs.readFileSync(VK_DIR + "ticket_vk.json")), move: JSON.parse(fs.readFileSync(VK_DIR + "move_vk.json")) };
const provider = await connectWithRetry(RPC, { log });
const relayer = await Sender.fromMnemonic(provider, JSON.parse(fs.readFileSync(process.env.RELAYER_KEY_FILE)).mnemonic, { log });
const DATA = process.env.DATA_DIR ?? new URL("../data/", import.meta.url).pathname;
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const keyFile = (env) => (process.env[env] ? JSON.parse(fs.readFileSync(process.env[env], "utf8")) : null);

const botKeys = keyFile("BOTS_KEY_FILE");
const house = botKeys
  ? await new House({ provider, pkg: REALM, relayer, dataFile: DATA + `house-${REALM.split("/").pop()}.json`, buildDir: VK_DIR, log, talk: TALK,
      bots: await Promise.all(botKeys.map((k) => Sender.fromMnemonic(provider, k.mnemonic, { log }))) }).init()
  : null;
const sponsorKey = keyFile("SPONSOR_KEY_FILE");
const sponsor = sponsorKey ? await Sender.fromMnemonic(provider, sponsorKey.mnemonic, { log }) : null;

const relay = makeRelay({
  readTable: (id) => readTable(provider, REALM, id),
  isUsed: async (table, nul) => (await qeval(provider, REALM, `tables[${table - 1}].used["${nul}"]`)).startsWith("(true"),
  verify: (circuit, pub, proof) => snarkjs.groth16.verify(vk[circuit], pub, proof, { info() {}, warn() {}, error() {}, debug() {} }),
  send: (func, args, gas) => relayer.call(REALM, func, args, { gas }),
  log,
});

// ---- No-wallet burners ----
// A burner gets one grant: the bond, gas and the storage deposit for one game at a bot table.
const GRANT = 1_000_000;
const SPONSOR_FILE = DATA + "sponsored.json";
const sponsorBook = makeSponsorBook(fs.existsSync(SPONSOR_FILE) ? JSON.parse(fs.readFileSync(SPONSOR_FILE, "utf8")) : {});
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
  sponsorBook.take(addr, ip);
  fs.writeFileSync(SPONSOR_FILE, JSON.stringify(sponsorBook.state), { mode: 0o600 });
  const r = await sponsor.transfer(addr, GRANT);
  log(`funded burner ${addr}`);
  return { ok: true, amount: GRANT, height: r.height ?? null };
}

// ---- Reads, cached briefly so many browsers cost one chain query ----
const cached = makeCache();
const knownTables = () => cached("count", 5000, () => tableCount(provider, REALM));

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
    return { ok: true, realm: REALM, talk: TALK, relayer: await relayer.address(), sponsor: sponsor ? await sponsor.address() : null,
      bots: house ? house.botAddrs : [], noWallet: Boolean(sponsor && house) };
  }
  if (req.method === "GET" && path === "/v1/tables") {
    return cached("tables", 5000, async () => {
      const n = await knownTables();
      const ids = [...Array(Math.min(n, 20)).keys()].map((i) => n - i);
      const tables = await Promise.all(ids.map((id) => readTable(provider, REALM, id, { logTail: 0 }).catch(() => null)));
      return { count: n, tables: tables.filter(Boolean).map(({ id, size, slow, invite, phase, creator, seats, winner }) =>
        ({ id, size, slow, invite, phase, creator, seated: seats.length, players: seats.map((x) => x.addr), house: house ? seats.some((x) => house.botAddrs.includes(x.addr)) : false, winner })) };
    });
  }
  let m = /^\/v1\/table\/(\d{1,12})$/.exec(path);
  if (req.method === "GET" && m) {
    const id = Number(m[1]);
    // Only tables that exist reach the chain; any other id is answered here.
    // A table opened in the last few seconds may be newer than the cached count: look again,
    // but only for ids just past it.
    let n = await knownTables();
    if (id > n && id <= n + 5) n = await tableCount(provider, REALM);
    if (id < 1 || id > n) throw new Refused("no such table");
    return cached(`t/${id}`, 1500, async () => {
      const [t, h] = await Promise.all([readTable(provider, REALM, id, { logTail: 100 }).catch(() => { throw new Refused("no such table"); }), cached("height", 2500, () => height(provider))]);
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
  if (req.method === "POST" && path === "/v1/host") {
    if (!house) throw new Refused("hosting is off on this relayer");
    const body = await readBody(req);
    if (!limit(ip, "host", 4, 3600 * 1000)) throw new Refused("too many new tables from here; try again later");
    if (!limit("all", "host", 120, 24 * 3600 * 1000)) throw new Refused("the house has opened enough tables today; try tomorrow");
    try {
      return { table: await house.host(Number(body.size), String(body.inviteHash ?? "")) };
    } catch (e) {
      throw new Refused(String(e.message ?? e).split("\n")[0].slice(0, 160));
    }
  }
  if (req.method === "POST" && path === "/v1/house/fill") {
    if (!house) throw new Refused("house bots are off on this relayer");
    const body = await readBody(req);
    const id = Number(body.table);
    const invite = String(body.invite ?? "");
    if (!Number.isSafeInteger(id) || id < 1 || id > await knownTables()) throw new Refused("no such table");
    const t = await readTable(provider, REALM, id, { logTail: 0 });
    // A private table: only someone holding its invite code may bring the house in.
    if (t.invite && createHash("sha256").update(invite).digest("hex") !== t.inviteHash) throw new Refused("wrong invite code");
    if (!limit(ip, "fill", 6, 3600 * 1000)) throw new Refused("too many requests from here; try again later");
    try {
      return { seated: await house.fill(id, invite) };
    } catch (e) {
      throw new Refused(String(e.message ?? e).split("\n")[0].slice(0, 160));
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
  const ip = clientIp(req, Boolean(process.env.TRUST_PROXY));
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
