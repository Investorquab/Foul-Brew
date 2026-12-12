// The player's side of a Foul Brew table, with no UI: secrets, automatic moves and choices.
// The browser app and the Node end-to-end test both drive this module.
//
// Secrets (identity, ticket, seed) are made and kept on the player's device. They leave it
// only inside zero-knowledge proofs, except the seed, which is revealed on purpose after the
// tickets are in.
import * as fb from "../../../circuits/lib/foulbrew.mjs";

export const PHASE = { OPEN: 0, TICKETS: 1, SEEDS: 2, NIGHT: 3, DAY: 4, REVEAL: 5, END: 6, OVER: 7, CANCELLED: 8 };
export const PHASE_NAMES = ["Open", "Tickets", "Seeds", "Night", "Day", "Reveal", "Last reveals", "Over", "Cancelled"];
export const ROLE_NAMES = ["Gnome", "Spiker", "Herbalist"];
export const SKIP = 15;
export const BOND = 500_000;
// A session key pays fees only (coins always go through the wallet itself), so its daily limit
// stays below one bond: a stolen session key cannot take a seat.
export const MAX_SAY = 140;
export const cleanLine = (t) => String(t ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
export const SESSION_CAP = 400_000;

const h10 = (x) => BigInt(x).toString(16).padStart(20, "0");
const big = (h) => BigInt("0x" + h);
const randHex = (n) => {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
};

async function sha256hex(hex) {
  const d = await globalThis.crypto.subtle.digest("SHA-256", fb.fromHex(hex));
  return fb.toHex(new Uint8Array(d));
}

export class Relayer {
  constructor(base) {
    this.base = base.replace(/\/$/, "");
  }
  async #req(method, path, body) {
    const r = await fetch(this.base + path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({ error: `relayer answered ${r.status}` }));
    if (!r.ok) throw new Error(j.error ?? `relayer answered ${r.status}`);
    return j;
  }
  health() { return this.#req("GET", "/v1/health"); }
  tables() { return this.#req("GET", "/v1/tables"); }
  table(id) { return this.#req("GET", `/v1/table/${id}`); }
  house() { return this.#req("POST", "/v1/house", {}); }
  sponsor(address) { return this.#req("POST", "/v1/sponsor", { address }); }
  host(size, inviteHash) { return this.#req("POST", "/v1/host", { size, inviteHash }); }
  fill(table, invite) { return this.#req("POST", "/v1/house/fill", { table, invite }); }
  proof(kind, body) { return this.#req("POST", `/v1/${kind}`, body); }
}

// signer: { address(): Promise<string>, call(func, args, { send, gas }): Promise<result> }
// prover: (circuit, input) => Promise<{ proof, publicSignals }>
// store:  { get(key): string|null, set(key, value) }
export class Seat {
  constructor({ table, signer, prover, relayer, store, onEvent = () => {} }) {
    Object.assign(this, { table, signer, prover, relayer, store, onEvent });
    this.key = `foulbrew/v1/${table}`;
    this.secrets = JSON.parse(store.get(this.key) ?? "null");
    this.state = null;
    this.sending = new Set();
    this.done = new Set(JSON.parse(store.get(this.key + "/done") ?? "[]"));
  }

  #save() {
    this.store.set(this.key, JSON.stringify(this.secrets));
    this.store.set(this.key + "/done", JSON.stringify([...this.done]));
  }

  async me() {
    if (!this.addr) this.addr = await this.signer.address();
    return this.addr;
  }

  seatIndex(s = this.state) {
    return s ? s.seats.findIndex((x) => x.addr === this.addr) : -1;
  }

  slot(s = this.state) {
    return this.secrets?.ticketCommit && s ? s.tickets.indexOf(this.secrets.ticketCommit) : -1;
  }

  role(s = this.state) {
    const k = this.slot(s);
    return k >= 0 && s.roles.length ? s.roles[k] : null;
  }

  // Take a seat with the bond. Makes the secrets first and keeps them before sending.
  async sit(invite = "") {
    await this.me();
    if (!this.secrets) {
      const idSecret = fb.randomSecret(), ticketSecret = fb.randomSecret(), seed = randHex(32);
      this.secrets = { idSecret: String(idSecret), ticketSecret: String(ticketSecret), seed,
        idCommit: h10(await fb.idCommit(idSecret)), ticketCommit: h10(await fb.ticketCommit(idSecret, ticketSecret)) };
      this.#save();
    }
    const seedCommit = await sha256hex(this.secrets.seed);
    this.onEvent("sending", "Taking a seat");
    await this.signer.call("Sit", [this.table, this.secrets.idCommit, seedCommit, invite], { send: BOND, gas: 7_500_000 });
    this.onEvent("sent", "Seated");
  }

  async refresh() {
    await this.me();
    this.state = await this.relayer.table(this.table);
    return this.state;
  }

  // Moves that need no choice: the ticket, the seed, and reveals when the rules call for them.
  async auto() {
    const s = this.state;
    const me = this.seatIndex();
    if (!s || me < 0 || !this.secrets) return;
    if (s.phase === PHASE.TICKETS && !s.tickets.includes(this.secrets.ticketCommit)) {
      await this.#once("ticket", () => this.#prove("ticket", "ticket", fb.ticketInput({ tableId: BigInt(s.id), seats: s.seats.map((x) => big(x.id)),
        idSecret: BigInt(this.secrets.idSecret), ticketSecret: BigInt(this.secrets.ticketSecret), seat: me })));
    }
    if (s.phase === PHASE.SEEDS && !s.seats[me].seed) {
      await this.#once("seed", async () => {
        this.onEvent("sending", "Revealing your deal seed");
        await this.signer.call("RevealSeed", [s.id, this.secrets.seed], { gas: 9_000_000 });
      });
    }
    const mustReveal = (s.phase === PHASE.REVEAL && s.pending === me) || s.phase === PHASE.END;
    if (mustReveal && !s.seats[me].revealed) {
      await this.#once(`reveal`, () => this.#prove("reveal", "move", fb.moveInput({ tableId: BigInt(s.id), round: 0, mode: fb.MODE.REVEAL, roles: s.roles,
        seats: s.seats.map((x) => big(x.id)), tickets: s.tickets.map(big), idSecret: BigInt(this.secrets.idSecret),
        ticketSecret: BigInt(this.secrets.ticketSecret), seat: me, slot: this.slot() })));
    }
  }

  nightDone(s = this.state) {
    return this.done.has(`night${s?.round}`);
  }

  // Tonight's move. target: a seat to poison or protect, or null to sleep. Gnomes always sleep;
  // every move is a proof of the same shape, so nobody can tell which kind was sent.
  async night(target) {
    const s = this.state;
    const me = this.seatIndex();
    if (s.phase !== PHASE.NIGHT || !s.seats[me]?.alive) throw new Error("no night move to make");
    const role = this.role();
    const act = role !== fb.ROLE.GNOME && target !== null && target !== undefined ? 1 : 0;
    const choice = act ? target : (me + 1) % s.size;
    await this.#once(`night${s.round}`, () => this.#prove("night", "move", fb.moveInput({ tableId: BigInt(s.id), round: s.round, mode: fb.MODE.NIGHT,
      roles: s.roles, seats: s.seats.map((x) => (x.alive ? big(x.id) : 0n)), tickets: s.tickets.map(big),
      idSecret: BigInt(this.secrets.idSecret), ticketSecret: BigInt(this.secrets.ticketSecret), seat: me, slot: this.slot(), act, choice })), true);
  }

  async vote(target) {
    this.onEvent("sending", target === SKIP ? "Voting to skip" : `Voting against mug ${target}`);
    await this.signer.call("Vote", [this.table, target], { gas: 6_500_000 });
    this.onEvent("sent", "Vote cast");
  }

  // One line of table talk for the day. The realm keeps each seat's latest line, signed by
  // the seat's own address, and refuses anything over MAX_SAY bytes or with a line break.
  async say(text) {
    const line = cleanLine(text);
    if (!line) throw new Error("Write something first.");
    if (new TextEncoder().encode(line).length > MAX_SAY) throw new Error(`Keep it under ${MAX_SAY} characters.`);
    await this.signer.call("Say", [this.table, line], { gas: 8_000_000 });
  }

  async closePhase() {
    await this.signer.call("ClosePhase", [this.table], { gas: 10_000_000 });
  }

  async #once(key, f, remember = false) {
    if (this.sending.has(key) || (remember && this.done.has(key))) return;
    this.sending.add(key);
    try {
      await f();
      if (remember) {
        this.done.add(key);
        this.#save();
      }
    } finally {
      this.sending.delete(key);
    }
  }

  async #prove(kind, circuit, input) {
    const label = { ticket: "your anonymous ticket", night: "tonight's proof", reveal: "your reveal proof" }[kind];
    this.onEvent("proving", `Making ${label}`);
    const t0 = performance.now();
    const { proof, publicSignals } = await this.prover(circuit, input);
    this.onEvent("proved", `Proof ready in ${Math.round(performance.now() - t0)} ms`, { kind, ms: performance.now() - t0 });
    this.onEvent("sending", `Sending ${label} through the relayer`);
    const r = await this.relayer.proof(kind, { table: this.table, proof, publicSignals });
    this.onEvent("sent", `Relayed${r.height ? ` at block ${r.height}` : ""}`);
  }

  // A backup of this table's secrets, for moving to another device.
  exportSecrets() {
    return JSON.stringify({ table: this.table, ...this.secrets });
  }

  hasSecrets() {
    return Boolean(this.secrets?.idSecret);
  }

  // Restore a backup made by exportSecrets. It must be for this table and match this seat's
  // identity commitment on chain, so a wrong file cannot be loaded by mistake.
  async importSecrets(text) {
    let b;
    try { b = JSON.parse(text); } catch { throw new Error("That file is not a Foul Brew backup."); }
    if (String(b.table) !== String(this.table)) throw new Error(`That backup is for table ${b.table}, not table ${this.table}.`);
    for (const k of ["idSecret", "ticketSecret", "seed", "idCommit", "ticketCommit"]) {
      if (typeof b[k] !== "string" || !b[k]) throw new Error("That backup is missing part of the secrets.");
    }
    const idCommit = h10(await fb.idCommit(BigInt(b.idSecret)));
    if (idCommit !== b.idCommit) throw new Error("That backup does not add up: its secret does not match its commitment.");
    const me = this.seatIndex();
    if (me >= 0 && this.state && big(this.state.seats[me].id) !== big(idCommit)) throw new Error("That backup belongs to a different seat.");
    const { idSecret, ticketSecret, seed, ticketCommit } = b;
    this.secrets = { idSecret, ticketSecret, seed, idCommit, ticketCommit };
    this.#save();
  }
}
