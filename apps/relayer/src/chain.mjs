// Talking to the chain: a retry-safe sender and state reads through qeval.
//
// A transaction is signed once with a fixed sequence number and the same bytes are resent
// until the chain's sequence moves past it. A transaction can therefore run at most once,
// however often a flaky node times out or answers from a stale height.
import { GnoJSONRPCProvider, GnoWallet, MsgCall, decodeTxMessages } from "@gnolang/gno-js-client";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TRANSIENT = /fetch failed|timeout|timed out|deadline|ECONN|socket|502|503|504|Unexpected token|unauthorized|signature|sequence|already exists|unknown address|abci_query|EOF/i;

export async function connect(url) {
  return GnoJSONRPCProvider.create(url);
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p.finally(() => clearTimeout(t)), new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timed out")), ms); })]);
}

const errText = (e) => [e?.name, e?.message, e?.log].filter(Boolean).join(": ");

export class Sender {
  constructor(provider, wallet, { gasPrice = 0.001, log = () => {} } = {}) {
    this.provider = provider;
    this.wallet = wallet;
    this.gasPrice = gasPrice; // ugnot per gas
    this.log = log;
    this.seq = null;
    this.queue = Promise.resolve();
  }

  static async fromMnemonic(provider, mnemonic, opts) {
    const w = await GnoWallet.fromMnemonic(mnemonic);
    w.connect(provider);
    return new Sender(provider, w, opts);
  }

  address() {
    return this.wallet.getAddress();
  }

  // The highest sequence any of a few reads reports. A lagging node can only report lower.
  async chainSeq(reads = 3) {
    let best = -1;
    for (let i = 0; i < reads; i++) {
      try {
        best = Math.max(best, await withTimeout(this.wallet.getAccountSequence(), 15000));
      } catch {}
    }
    return best;
  }

  async ready() {
    if (this.seq !== null) return;
    for (let i = 0; i < 20 && (this.accountNumber === undefined || this.seq === null); i++) {
      try {
        this.accountNumber ??= await withTimeout(this.wallet.getAccountNumber(), 15000);
        const s = await this.chainSeq();
        if (s >= 0) this.seq = s;
      } catch (e) {
        this.log(`account read failed: ${errText(e)}`);
        await sleep(3000);
      }
    }
    if (this.seq === null) throw new Error("could not read the account");
  }

  // Calls are queued so one key never has two transactions in flight.
  call(pkg, func, args, opts = {}) {
    const run = this.queue.then(() => this.#call(pkg, func, args, opts));
    this.queue = run.catch(() => {});
    return run;
  }

  async #call(pkg, func, args, { send = 0, gas = 5_000_000, tries = 40 } = {}) {
    await this.ready();
    const seq = this.seq;
    const caller = await this.address();
    const msg = { caller, send: send ? `${send}ugnot` : "", max_deposit: "", pkg_path: pkg, func, args: args.map(String) };
    const fee = { gas_wanted: BigInt(gas), gas_fee: `${Math.ceil(gas * this.gasPrice) + 1}ugnot` };
    const tx = { messages: [{ type_url: "/vm.m_call", value: MsgCall.encode(msg).finish() }], fee, memo: "", signatures: [] };
    let signed;
    for (let i = 0; !signed; i++) {
      try {
        signed = await this.wallet.signTransaction(tx, decodeTxMessages, { accountNumber: String(this.accountNumber), sequence: String(seq) });
      } catch (e) {
        if (i > 10) throw e;
        await sleep(2000);
      }
    }
    let last = "";
    for (let attempt = 1; attempt <= tries; attempt++) {
      const t0 = Date.now();
      try {
        const res = await withTimeout(this.wallet.sendTransaction(signed, "broadcast_tx_commit"), 90000);
        this.seq = seq + 1;
        return { ok: true, hash: res.hash, height: Number(res.height), gasUsed: Number(res.deliver_tx?.GasUsed ?? 0), ms: Date.now() - t0, attempt };
      } catch (e) {
        last = errText(e);
      }
      // Did this transaction land anyway? Only this sender uses the key, so a moved sequence means it did.
      const now = await this.chainSeq();
      if (now > seq) {
        this.seq = now;
        if (TRANSIENT.test(last) && !/VM|panic|out of gas|insufficient/i.test(last)) {
          return { ok: true, ambiguous: true, attempt, note: last };
        }
        const err = new Error(last);
        err.landed = true;
        throw err;
      }
      if (!TRANSIENT.test(last)) throw new Error(last);
      this.log(`${func}: retry ${attempt} (${last.slice(0, 120)})`);
      await sleep(3000);
    }
    throw new Error(`gave up: ${last}`);
  }
}

// ---- Reading a table through qeval ----

export function qnum(s) {
  const m = /^\(\s*(-?\d+)/.exec(s);
  if (!m) throw new Error(`not a number: ${s}`);
  return Number(m[1]);
}

export async function qeval(provider, pkg, expr, tries = 20) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await withTimeout(provider.evaluateExpression(pkg, expr), 20000);
    } catch (e) {
      last = e;
      await sleep(2000);
    }
  }
  throw last;
}

export async function height(provider) {
  for (let i = 0; ; i++) {
    try {
      return Number((await withTimeout(provider.getStatus(), 15000)).sync_info.latest_block_height);
    } catch (e) {
      if (i > 20) throw e;
      await sleep(2000);
    }
  }
}

// qeval prints a string as a Go-quoted literal. Reading string(byteSlice) and undoing the
// quoting gives back the raw bytes of any []byte field, without a getter in the realm.
export function goUnquote(lit) {
  const out = [];
  const enc = new TextEncoder();
  for (let i = 1; i < lit.length - 1; i++) {
    const c = lit[i];
    if (c !== "\\") {
      const cp = lit.codePointAt(i);
      out.push(...enc.encode(String.fromCodePoint(cp)));
      if (cp > 0xffff) i++;
      continue;
    }
    const n = lit[++i];
    const simple = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34, "'": 39 };
    if (n in simple) out.push(simple[n]);
    else if (n === "x") { out.push(parseInt(lit.substr(i + 1, 2), 16)); i += 2; }
    else if (n === "u") { out.push(...enc.encode(String.fromCodePoint(parseInt(lit.substr(i + 1, 4), 16)))); i += 4; }
    else if (n === "U") { out.push(...enc.encode(String.fromCodePoint(parseInt(lit.substr(i + 1, 8), 16)))); i += 8; }
    else if (n >= "0" && n <= "7") { out.push(parseInt(lit.substr(i, 3), 8)); i += 2; }
    else throw new Error(`bad escape \\${n}`);
  }
  return Uint8Array.from(out);
}

export async function qbytes(provider, pkg, expr) {
  const s = await qeval(provider, pkg, `string(${expr})`);
  const m = /^\(("(?:[^"\\]|\\.)*") string\)$/s.exec(s.trim());
  if (!m) throw new Error(`not a string: ${s.slice(0, 80)}`);
  return goUnquote(m[1]);
}

export const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// Everything a client or the relayer needs to build or check a proof for a table.
export async function readTable(provider, pkg, id) {
  const t = `tables[${id - 1}]`;
  const [phase, round, size, nSeats, nTickets, deadline] = await Promise.all(
    ["Phase", "Round", "Size", "len(" + t + ".Seats)", "len(" + t + ".Tickets)", "Deadline"].map((f) =>
      qeval(provider, pkg, f.startsWith("len(") ? f : `${t}.${f}`).then(qnum)));
  const seats = await Promise.all([...Array(nSeats).keys()].map(async (i) => ({
    id: hex(await qbytes(provider, pkg, `${t}.Seats[${i}].ID`)),
    alive: (await qeval(provider, pkg, `${t}.Seats[${i}].Alive`)).startsWith("(true"),
    addr: /g1[0-9a-z]{38}/.exec(await qeval(provider, pkg, `${t}.Seats[${i}].Addr`))?.[0],
  })));
  const tickets = await Promise.all([...Array(nTickets).keys()].map(async (k) => hex(await qbytes(provider, pkg, `${t}.Tickets[${k}]`))));
  const roles = [...(await qbytes(provider, pkg, `${t}.Roles`))];
  return { id, phase, round, size, deadline, seats, tickets, roles };
}
