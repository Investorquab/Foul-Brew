// The relayer: takes anonymous proofs from players' browsers and sends them from its own key,
// so the chain sees one relayer address for every ticket, night move and reveal.
//
// Each proof is checked here first, against public inputs rebuilt from the table's on-chain
// state, so a bad or stale proof costs the relayer nothing. The relayer cannot change a proof:
// the realm rebuilds the same public inputs and verifies again.
//
// env: RPC_URL, REALM, RELAYER_KEY_FILE (json with a mnemonic), PORT, ALLOW_ORIGIN
import http from "node:http";
import fs from "node:fs";
import * as snarkjs from "snarkjs";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { Sender, connect, readTable, qeval } from "./chain.mjs";
import { expectedPublics } from "./publics.mjs";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:26657";
const REALM = process.env.REALM ?? "gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew";
const PORT = Number(process.env.PORT ?? 8787);
const ORIGIN = process.env.ALLOW_ORIGIN ?? "*";
const VK_DIR = process.env.VK_DIR ?? new URL("../../../circuits/build/", import.meta.url).pathname;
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
  if (!(await snarkjs.groth16.verify(vk[k.circuit], pub.map(String), body.proof))) throw new Refused("invalid proof");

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

function reply(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": ORIGIN, "access-control-allow-headers": "content-type" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return reply(res, 204, {});
  if (req.method === "GET" && req.url === "/v1/health") {
    return reply(res, 200, { ok: true, relayer: await relayer.address(), realm: REALM });
  }
  const m = /^\/v1\/(ticket|night|reveal)$/.exec(req.url ?? "");
  if (req.method !== "POST" || !m) return reply(res, 404, { error: "not found" });
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return reply(res, 413, { error: "too large" });
  }
  try {
    reply(res, 200, await relay(m[1], JSON.parse(raw)));
  } catch (e) {
    if (e instanceof Refused) return reply(res, 400, { error: e.message });
    if (e instanceof SyntaxError) return reply(res, 400, { error: "bad json" });
    log(`error: ${e.stack ?? e}`);
    reply(res, 500, { error: "relayer error" });
  }
});
server.listen(PORT, async () => log(`relayer ${await relayer.address().catch(() => "?")} on :${PORT} for ${REALM}`));
