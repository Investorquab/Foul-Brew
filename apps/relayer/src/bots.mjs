// House bots: our own players for tables against one human. Each bot holds its own secrets and
// decides from those and from public table state only, so the bots cannot pool what they know.
// Bots' proofs go out through the relayer like anyone else's. Every bot move is an ordinary,
// checked transaction; the realm treats a bot exactly like a person.
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import * as snarkjs from "snarkjs";
import * as fb from "../../../circuits/lib/foulbrew.mjs";
import { readTable, height, sleep } from "./chain.mjs";
import { lastNight, chooseSuspect, openingLine, voteLine } from "./talk.mjs";

const PH = { OPEN: 0, TICKETS: 1, SEEDS: 2, NIGHT: 3, DAY: 4, REVEAL: 5, END: 6, OVER: 7, CANCELLED: 8 };
const SIZE = 5;
const WAIT_FOR_HUMAN_MS = 15 * 60 * 1000;
const rnd = () => BigInt("0x" + randomBytes(31).toString("hex"));
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const h10 = (x) => BigInt(x).toString(16).padStart(20, "0");

export class House {
  // bots: Sender[] (one per bot key); relayer: the relayer's Sender, which sends every proof.
  constructor({ provider, pkg, bots, relayer, dataFile, buildDir, log = console.log, talk = false }) {
    Object.assign(this, { provider, pkg, bots, relayer, dataFile, buildDir, log, talk });
    this.tables = fs.existsSync(dataFile) ? JSON.parse(fs.readFileSync(dataFile, "utf8")) : {};
    this.busy = new Set();
    this.botAddrs = [];
    // Tables the house opened for someone else to host. Kept so a new house table is never
    // mistaken for one of these, and so table creation runs one at a time.
    this.hostedFile = dataFile.replace(/\.json$/, "") + "-hosted.json";
    this.hosted = new Set(fs.existsSync(this.hostedFile) ? JSON.parse(fs.readFileSync(this.hostedFile, "utf8")) : []);
    this.creating = Promise.resolve();
  }

  async init() {
    this.botAddrs = await Promise.all(this.bots.map((b) => b.address()));
    return this;
  }

  save() {
    fs.writeFileSync(this.dataFile, JSON.stringify(this.tables), { mode: 0o600 });
  }

  // House tables still waiting for their human.
  waiting() {
    return Object.values(this.tables).filter((t) => t.status === "waiting").map((t) => t.id);
  }

  // Open a table, seat the bots, and leave the last seat for a person.
  async open() {
    const count = Object.values(this.tables).filter((t) => t.status === "waiting" || t.status === "opening").length;
    if (count >= 3) throw new Error("enough house tables are already waiting");
    const key = `pending-${Date.now()}`;
    this.tables[key] = { status: "opening" };
    try {
      const id = await this.#create(SIZE, "");
      const t = { id, status: "seating", createdAt: Date.now(), bots: this.bots.slice(0, SIZE - 1).map(() => ({
        idSecret: String(rnd()), ticketSecret: String(rnd()), seed: randomBytes(32).toString("hex"), done: {} })) };
      delete this.tables[key];
      this.tables[id] = t;
      this.save();
      for (let i = 0; i < t.bots.length; i++) {
        const b = t.bots[i];
        b.idCommit = h10(await fb.idCommit(BigInt(b.idSecret)));
        const seedCommit = createHash("sha256").update(Buffer.from(b.seed, "hex")).digest("hex");
        await this.bots[i].call(this.pkg, "Sit", [id, b.idCommit, seedCommit, ""], { send: 500_000, gas: 8_000_000 });
      }
      t.status = "waiting";
      t.waitingSince = Date.now();
      this.save();
      this.log(`house table ${id} is waiting for a player`);
      return id;
    } finally {
      delete this.tables[key];
    }
  }

  // Seat house bots in the empty seats of a table someone else opened (friends who are short of
  // players). Needs the table's invite code when it has one, like any other player.
  async fill(id, invite = "") {
    if (Object.values(this.tables).some((t) => t.id === id)) throw new Error("the house is already at this table");
    const s = await readTable(this.provider, this.pkg, id, { logTail: 0 });
    if (s.phase !== PH.OPEN) throw new Error("this table is not taking seats");
    const empty = s.size - s.seats.length;
    if (s.seats.length === 0) throw new Error("sit down first; the house fills seats around people");
    if (empty < 1) throw new Error("this table is full");
    if (empty > this.bots.length) throw new Error(`the house has ${this.bots.length} bots; find ${empty - this.bots.length} more players first`);
    const t = { id, status: "seating", createdAt: Date.now(), guest: true, bots: this.bots.slice(0, empty).map(() => ({
      idSecret: String(rnd()), ticketSecret: String(rnd()), seed: randomBytes(32).toString("hex"), done: {} })) };
    this.tables[id] = t;
    this.save();
    try {
      for (let i = 0; i < t.bots.length; i++) {
        const b = t.bots[i];
        b.idCommit = h10(await fb.idCommit(BigInt(b.idSecret)));
        const seedCommit = createHash("sha256").update(Buffer.from(b.seed, "hex")).digest("hex");
        await this.bots[i].call(this.pkg, "Sit", [id, b.idCommit, seedCommit, invite], { send: 500_000, gas: 8_000_000 });
      }
    } catch (e) {
      // Whoever did sit stays and plays; the rest of the seats stay open for people.
      this.log(`house fill at ${id}: ${String(e.message ?? e).slice(0, 160)}`);
      throw e;
    } finally {
      t.status = "playing";
      this.save();
    }
    this.log(`house bots filled ${empty} seats at table ${id}`);
    return empty;
  }

  // Open an empty private table for a person to host: they share the invite link with friends.
  // The house pays the table's fee and storage deposit; it takes no seat.
  async host(size, inviteHash) {
    if (!Number.isInteger(size) || size < 5 || size > 8) throw new Error("tables have 5 to 8 seats");
    if (!/^[0-9a-f]{64}$/.test(inviteHash)) throw new Error("bad invite hash");
    const id = await this.#create(size, inviteHash);
    this.hosted.add(id);
    fs.writeFileSync(this.hostedFile, JSON.stringify([...this.hosted].slice(-500)), { mode: 0o600 });
    this.log(`hosted table ${id} (${size} seats) opened`);
    return id;
  }

  // NewTable from the first bot, one at a time, and find the id it got.
  #create(size, inviteHash) {
    const run = this.creating.then(async () => {
      const before = await this.#nextID();
      await this.bots[0].call(this.pkg, "NewTable", [size, false, inviteHash], { gas: 6_000_000 });
      return this.#findOurTable(before);
    });
    this.creating = run.catch(() => {});
    return run;
  }

  async #nextID() {
    const { qeval, qnum } = await import("./chain.mjs");
    return qnum(await qeval(this.provider, this.pkg, "nextID"));
  }

  async #findOurTable(from) {
    const me = this.botAddrs[0];
    for (let tries = 0; tries < 30; tries++) {
      const n = await this.#nextID();
      for (let id = n - 1; id >= from; id--) {
        const s = await readTable(this.provider, this.pkg, id, { logTail: 0 });
        if (s.creator === me && s.seats.length === 0 && !this.hosted.has(id) && !Object.values(this.tables).some((t) => t.id === id)) return id;
      }
      await sleep(2000);
    }
    throw new Error("could not find the new table");
  }

  // One pass over every live house table. Call it every few seconds.
  async tick() {
    const live = Object.values(this.tables).filter((t) => t.id && !["over", "cancelled", "abandoned"].includes(t.status));
    await Promise.all(live.filter((t) => !this.busy.has(t.id)).map(async (t) => {
      this.busy.add(t.id);
      try {
        await this.#step(t);
      } catch (e) {
        this.log(`house table ${t.id}: ${String(e.message ?? e).slice(0, 200)}`);
      } finally {
        this.busy.delete(t.id);
        this.save();
      }
    }));
  }

  async #step(t) {
    const s = await readTable(this.provider, this.pkg, t.id, { logTail: 12 });
    const now = await height(this.provider);
    const seatOf = (i) => s.seats.findIndex((x) => x.addr === this.botAddrs[i]);

    if (s.phase === PH.OVER || s.phase === PH.CANCELLED) {
      t.status = s.phase === PH.OVER ? "over" : "cancelled";
      this.log(`house table ${t.id}: ${s.winner}`);
      return;
    }
    if (s.phase > PH.OPEN && now > s.deadline) {
      await this.bots[0].call(this.pkg, "ClosePhase", [t.id], { gas: 10_000_000 }).catch(() => {});
      return;
    }

    switch (s.phase) {
      case PH.OPEN:
        if (t.status === "waiting" && Date.now() - t.waitingSince > WAIT_FOR_HUMAN_MS) {
          for (let i = 0; i < t.bots.length; i++) {
            if (seatOf(i) >= 0) await this.bots[i].call(this.pkg, "Leave", [t.id], { gas: 6_000_000 }).catch(() => {});
          }
          t.status = "abandoned";
        }
        return;
      case PH.TICKETS:
        t.status = "playing";
        return this.#eachBot(t, s, async (b, i) => {
          if (b.done.ticket) return;
          await sleep(500 + Math.random() * 4000);
          const p = await this.#prove("ticket", fb.ticketInput({ tableId: BigInt(t.id), seats: s.seats.map((x) => BigInt("0x" + x.id)),
            idSecret: BigInt(b.idSecret), ticketSecret: BigInt(b.ticketSecret), seat: seatOf(i) }));
          b.ticketCommit = h10(p.out);
          await this.relayer.call(this.pkg, "Ticket", [t.id, p.nul, b.ticketCommit, p.proof], { gas: 30_000_000 });
          b.done.ticket = true;
        }, true);
      case PH.SEEDS:
        return this.#eachBot(t, s, async (b, i) => {
          if (s.seats[seatOf(i)].seed) return;
          await this.bots[i].call(this.pkg, "RevealSeed", [t.id, b.seed], { gas: 12_000_000 });
        });
      case PH.NIGHT:
        return this.#eachBot(t, s, async (b, i) => {
          const me = seatOf(i);
          if (!s.seats[me].alive || b.done[`night${s.round}`]) return;
          await sleep(1000 + Math.random() * 8000);
          const slot = s.tickets.indexOf(b.ticketCommit);
          const role = s.roles[slot];
          const others = s.seats.map((x, k) => k).filter((k) => k !== me && s.seats[k].alive);
          let act = 0, choice = (me + 1) % s.size;
          if (role === fb.ROLE.SPIKER) { act = 1; choice = pick(others); }
          if (role === fb.ROLE.HERBALIST) { act = 1; choice = Math.random() < 0.3 ? me : pick(others); }
          const living = s.seats.map((x) => (x.alive ? BigInt("0x" + x.id) : 0n));
          const p = await this.#prove("move", fb.moveInput({ tableId: BigInt(t.id), round: s.round, mode: fb.MODE.NIGHT, roles: s.roles, seats: living,
            tickets: s.tickets.map((x) => BigInt("0x" + x)), idSecret: BigInt(b.idSecret), ticketSecret: BigInt(b.ticketSecret), seat: me, slot, act, choice }));
          await this.relayer.call(this.pkg, "NightMove", [t.id, p.nul, Number(p.out), p.proof], { gas: 30_000_000 });
          b.done[`night${s.round}`] = true;
        }, true);
      case PH.DAY: {
        // Each living bot opens the day with one line naming its suspect, picked from public facts.
        const alive = s.seats.map((x, k) => k).filter((k) => s.seats[k].alive);
        const night = lastNight(s.log);
        await this.#eachBot(t, s, async (b, i) => {
          const me = seatOf(i);
          if (!this.talk || !s.seats[me].alive || b.done[`say${s.round}`]) return;
          b.suspect = { round: s.round, seat: chooseSuspect({ me, alive, night }) };
          await sleep(2000 + Math.random() * 10000);
          await this.bots[i].call(this.pkg, "Say", [t.id, openingLine({ me, suspect: b.suspect.seat, night, round: s.round })], { gas: 8_000_000 }).catch(() => {});
          b.done[`say${s.round}`] = true;
        });
        // A bot votes once a day. It waits a while for the people at the table to vote, then
        // mostly follows one of their votes, unless that vote is against the bot itself. A bot
        // never votes for itself.
        const people = s.seats.map((x, k) => k).filter((k) => !this.botAddrs.includes(s.seats[k].addr) && s.seats[k].alive);
        const waitedEnough = !t.dayStart || t.dayStart.round !== s.round ? false : Date.now() - t.dayStart.at > 45_000;
        if (!t.dayStart || t.dayStart.round !== s.round) t.dayStart = { round: s.round, at: Date.now() };
        if (!waitedEnough && people.some((k) => s.seats[k].vote < 0)) return;
        return this.#eachBot(t, s, async (b, i) => {
          const me = seatOf(i);
          if (!s.seats[me].alive || b.done[`day${s.round}`]) return;
          await sleep(500 + Math.random() * 5000);
          const slot = s.tickets.indexOf(b.ticketCommit);
          const others = s.seats.map((x, k) => k).filter((k) => k !== me && s.seats[k].alive);
          const suspect = b.suspect?.round === s.round && others.includes(b.suspect.seat) ? b.suspect.seat : pick(others);
          let target = suspect;
          const leads = people.map((k) => s.seats[k].vote).filter((v) => v >= 0 && v !== me && v !== 15);
          if (leads.length && Math.random() < 0.6) target = pick(leads);
          const accusers = people.filter((k) => s.seats[k].vote === me);
          const hitBack = s.roles[slot] === fb.ROLE.SPIKER && accusers.length > 0; // a cornered Spiker hits back
          if (hitBack) target = pick(accusers);
          await this.bots[i].call(this.pkg, "Vote", [t.id, target], { gas: 10_000_000 });
          if (this.talk) await this.bots[i].call(this.pkg, "Say", [t.id, voteLine({ target, suspect, hitBack })], { gas: 8_000_000 }).catch(() => {});
          b.done[`day${s.round}`] = true;
        });
      }
      case PH.REVEAL:
      case PH.END:
        return this.#eachBot(t, s, async (b, i) => {
          const me = seatOf(i);
          if (s.seats[me].revealed) return;
          if (s.phase === PH.REVEAL && s.pending !== me) return;
          const slot = s.tickets.indexOf(b.ticketCommit);
          const p = await this.#prove("move", fb.moveInput({ tableId: BigInt(t.id), round: 0, mode: fb.MODE.REVEAL, roles: s.roles,
            seats: s.seats.map((x) => BigInt("0x" + x.id)), tickets: s.tickets.map((x) => BigInt("0x" + x)),
            idSecret: BigInt(b.idSecret), ticketSecret: BigInt(b.ticketSecret), seat: me, slot }));
          await this.relayer.call(this.pkg, "RevealRole", [t.id, p.nul, Number(p.out), p.proof], { gas: 30_000_000 });
        }, true);
    }
  }

  // Runs f for every bot seated at this table. Proof work runs one at a time (shuffled) so
  // the order of anonymous proofs says nothing about which bot sent them.
  async #eachBot(t, s, f, serial = false) {
    const idx = t.bots.map((_, i) => i).filter((i) => s.seats.some((x) => x.addr === this.botAddrs[i]));
    idx.sort(() => Math.random() - 0.5);
    if (serial) {
      for (const i of idx) await f(t.bots[i], i);
    } else {
      await Promise.all(idx.map((i) => f(t.bots[i], i)));
    }
  }

  async #prove(c, input) {
    const r = await snarkjs.groth16.fullProve(input, `${this.buildDir}${c}.wasm`, `${this.buildDir}${c}.zkey`);
    return { proof: fb.proofHex(r.proof), nul: fb.hex32(r.publicSignals[0]), out: BigInt(r.publicSignals[1]) };
  }
}
