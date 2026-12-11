// Checking a player's proof before the relayer pays to send it. The chain functions are
// passed in, so the checks run the same in the server and in tests.
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { expectedPublics } from "./publics.mjs";

export class Refused extends Error {}

// BN254 scalar field order. A signal at or above it aliases a smaller one; the realm refuses
// such signals, so the relayer must never pay to send one.
const R = 21888242871839275222246405745257275088548364400416722157935180291035263297281n;

const PHASE = { TICKETS: 1, NIGHT: 3, REVEAL: 5, END_REVEAL: 6 };
export const KINDS = {
  ticket: { func: "Ticket", circuit: "ticket", phases: [PHASE.TICKETS], gas: 30_000_000 },
  night: { func: "NightMove", circuit: "move", phases: [PHASE.NIGHT], gas: 30_000_000 },
  reveal: { func: "RevealRole", circuit: "move", phases: [PHASE.REVEAL, PHASE.END_REVEAL], gas: 30_000_000 },
};

// deps: readTable(id), isUsed(table, nullifierHex), verify(circuit, pub, proof), send(func, args, gas), log(s)
export function makeRelay({ readTable, isUsed, verify, send, log = () => {} }) {
  const seen = new Set(); // nullifiers already accepted by this process

  return async function relay(kind, body) {
    const k = KINDS[kind];
    const table = Number(body.table);
    if (!Number.isSafeInteger(table) || table < 1) throw new Refused("bad table");
    const pub = body.publicSignals;
    if (!Array.isArray(pub) || pub.length !== (kind === "ticket" ? 6 : 9) || !pub.every((x) => /^\d{1,78}$/.test(String(x)))) {
      throw new Refused("bad public signals");
    }
    if (!pub.every((x) => BigInt(x) < R)) throw new Refused("public signal out of range");
    const nul = fb.hex32(pub[0]);
    const key = `${table}/${nul}`;
    // Claim the nullifier before any await, so copies of one proof that arrive together
    // cannot all pass the checks and each make the relayer pay for a send.
    if (seen.has(key)) throw new Refused("this proof was already relayed");
    seen.add(key);
    let keep = false;
    try {
      const t = await readTable(table);
      if (!k.phases.includes(t.phase)) throw new Refused("the table is not in the phase for this proof");
      const want = expectedPublics(kind, t).map(String);
      if (want.some((w, i) => w !== String(pub[i + 2]))) throw new Refused("proof is for a different table state");
      if (await isUsed(table, nul)) {
        keep = true;
        throw new Refused("this proof was already used");
      }
      let valid = false;
      try {
        valid = await verify(k.circuit, pub.map(String), body.proof);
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
      try {
        const r = await send(k.func, args, k.gas);
        keep = true;
        log(`${kind} table ${table}: ${r.ambiguous ? "landed" : `h=${r.height} gas=${r.gasUsed}`}`);
        return { ok: true, hash: r.hash ?? null, height: r.height ?? null };
      } catch (e) {
        if (e.landed) keep = true;
        throw new Refused(`the chain refused it: ${String(e.message).replace(/\s+/g, " ").slice(0, 200)}`);
      }
    } finally {
      // A refused or failed proof may be sent again (say, after a flaky node); a landed one never.
      if (!keep) seen.delete(key);
    }
  };
}

// The address rate limits count. Behind a proxy (TRUST_PROXY), the last X-Forwarded-For entry is
// the one our own proxy added; earlier entries come from the client and can say anything.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xs = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (xs.length) return xs[xs.length - 1];
  }
  return req.socket.remoteAddress;
}
