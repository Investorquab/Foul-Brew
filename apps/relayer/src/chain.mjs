// Talking to the chain: a retry-safe sender and state reads through qeval.
//
// A transaction is signed once with a fixed sequence number and the same bytes are resent
// until the chain's sequence moves past it. A transaction can therefore run at most once,
// however often a flaky node times out or answers from a stale height.
import { GnoJSONRPCProvider, GnoWallet, MsgCall, MsgSend, MsgCreateSession, MsgRevokeSession, decodeTxMessages, secp256k1PubKeyToAny } from "@gnolang/gno-js-client";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TRANSIENT = /fetch failed|timeout|timed out|deadline|ECONN|socket|502|503|504|Unexpected token|unauthorized|signature|sequence|already exists|unknown address|abci_query|EOF/i;

export async function connect(url) {
  return GnoJSONRPCProvider.create(url);
}

// Connect, and keep trying while the node is down. Each attempt has a time limit, so an RPC that
// hangs (rather than refusing) cannot stall the caller forever.
export async function connectWithRetry(url, { log = console.log, timeoutMs = 20000, waitMs = 10000, create = connect } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTimeout(create(url), timeoutMs);
    } catch (e) {
      log(`RPC ${url} not reachable (attempt ${attempt}): ${String(e?.message ?? e).slice(0, 120)}; retrying in ${Math.round(waitMs / 1000)} s`);
      await sleep(waitMs);
    }
  }
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p.finally(() => clearTimeout(t)), new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timed out")), ms); })]);
}

const errText = (e) => [e?.name, e?.message, e?.log].filter(Boolean).join(": ");

export class Sender {
  // With session = { master }, this.wallet holds a session key: calls name the master as caller,
  // and the transaction is signed with the session account's number and sequence.
  constructor(provider, wallet, { gasPrice = 0.001, log = () => {}, session = null } = {}) {
    this.provider = provider;
    this.wallet = wallet;
    this.session = session;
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

  // A sender that signs with a session key the master account created for it.
  static async fromSessionKey(provider, privateKey, master, opts) {
    const w = await GnoWallet.fromPrivateKey(privateKey);
    w.connect(provider);
    return new Sender(provider, w, { ...opts, session: { master } });
  }

  address() {
    return this.session ? Promise.resolve(this.session.master) : this.wallet.getAddress();
  }

  signerAddress() {
    return this.wallet.getAddress();
  }

  async #account() {
    if (!this.session) return { number: await this.wallet.getAccountNumber(), seq: await this.wallet.getAccountSequence() };
    const s = await this.provider.getSession(this.session.master, await this.signerAddress());
    return { number: Number(s.account_number ?? 0), seq: Number(s.sequence ?? 0), info: s };
  }

  // The highest sequence any of a few reads reports. A lagging node can only report lower.
  async chainSeq(reads = 3) {
    let best = -1;
    for (let i = 0; i < reads; i++) {
      try {
        best = Math.max(best, (await withTimeout(this.#account(), 15000)).seq);
      } catch {}
    }
    return best;
  }

  async ready() {
    if (this.seq !== null) return;
    for (let i = 0; i < 20 && (this.accountNumber === undefined || this.seq === null); i++) {
      try {
        this.accountNumber ??= (await withTimeout(this.#account(), 15000)).number;
        const s = await this.chainSeq();
        if (s >= 0) this.seq = s;
      } catch (e) {
        this.log(`account read failed: ${errText(e)}`);
        await sleep(3000);
      }
    }
    if (this.seq === null) throw new Error("could not read the account");
  }

  // Transactions are queued so one key never has two in flight.
  #enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  call(pkg, func, args, opts = {}) {
    return this.#enqueue(async () => {
      const caller = await this.address();
      const { send = 0 } = opts;
      const msg = { caller, send: send ? `${send}ugnot` : "", max_deposit: "", pkg_path: pkg, func, args: args.map(String) };
      return this.#send({ type_url: "/vm.m_call", value: MsgCall.encode(msg).finish() }, func, opts);
    });
  }

  // Any other message(s), already encoded as Any.
  raw(message, label, opts = {}) {
    return this.#enqueue(() => this.#send(message, label, opts));
  }

  transfer(to, ugnot, opts = {}) {
    if (this.session) throw new Error("a session key does not send coins");
    return this.#enqueue(async () => {
      const msg = { from_address: await this.address(), to_address: to, amount: `${ugnot}ugnot` };
      return this.#send({ type_url: "/bank.MsgSend", value: MsgSend.encode(msg).finish() }, "send", { gas: 2_000_000, ...opts });
    });
  }

  async #send(message, func, { gas = 5_000_000, tries = 40 } = {}) {
    await this.ready();
    const seq = this.seq;
    const fee = { gas_wanted: BigInt(gas), gas_fee: `${Math.ceil(gas * this.gasPrice) + 1}ugnot` };
    const tx = { messages: Array.isArray(message) ? message : [message], fee, memo: "", signatures: [] };
    let signed;
    for (let i = 0; !signed; i++) {
      try {
        signed = await this.wallet.signTransaction(tx, decodeTxMessages, { accountNumber: String(this.accountNumber), sequence: String(seq) });
        if (this.session) {
          const addr = await this.signerAddress();
          signed = { ...signed, signatures: signed.signatures.map((x) => ({ ...x, session_addr: addr })) };
        }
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

// The VM refused the expression itself (a panic, a missing name): asking again gives the
// same answer, so only network and node trouble is retried.
const REFUSED_READ = /panic|out of range|undefined|unknown (field|package)|invalid expression|VM|cannot|nil pointer/i;

export async function qeval(provider, pkg, expr, tries = 20, wait = 2000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await withTimeout(provider.evaluateExpression(pkg, expr), 20000);
    } catch (e) {
      last = e;
      if (REFUSED_READ.test(errText(e)) && !TRANSIENT.test(errText(e))) break;
      await sleep(wait);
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

// One qeval call that serialises a whole table to JSON inside the VM. qeval accepts a function
// literal, so clients need no getter in the realm and the read is a single round trip.
const SNAPSHOT = (id, logTail) => `func() string {
  t := tables[${id - 1}]
  h := "0123456789abcdef"
  hx := func(b []byte) string { s := ""; for _, c := range b { s += string(h[c>>4]) + string(h[c&15]) }; return s }
  it := func(n int64) string { if n == 0 { return "0" }; m := ""; if n < 0 { m = "-"; n = -n }; s := ""; for n > 0 { s = string(h[n%10]) + s; n /= 10 }; return m + s }
  bo := func(b bool) string { if b { return "true" }; return "false" }
  q := func(s string) string { o := "\\""; for i := 0; i < len(s); i++ { c := s[i]; if c == '"' || c == '\\\\' { o += "\\\\" + string(c) } else if c < 32 { o += " " } else { o += string(c) } }; return o + "\\"" }
  o := "{\\"id\\":" + it(int64(t.ID)) + ",\\"size\\":" + it(int64(t.Size)) + ",\\"slow\\":" + bo(t.Slow) + ",\\"invite\\":" + bo(t.Invite != nil) + ",\\"inviteHash\\":" + q(hx(t.Invite))
  o += ",\\"phase\\":" + it(int64(t.Phase)) + ",\\"round\\":" + it(int64(t.Round)) + ",\\"deadline\\":" + it(t.Deadline)
  o += ",\\"creator\\":" + q(t.Creator.String()) + ",\\"winner\\":" + q(t.Winner) + ",\\"proofs\\":" + it(int64(t.proofs)) + ",\\"pending\\":" + it(int64(t.pending))
  o += ",\\"seats\\":["
  for i, x := range t.Seats {
    if i > 0 { o += "," }
    o += "{\\"addr\\":" + q(x.Addr.String()) + ",\\"id\\":" + q(hx(x.ID)) + ",\\"alive\\":" + bo(x.Alive) + ",\\"revealed\\":" + bo(x.Revealed)
    o += ",\\"slot\\":" + it(int64(x.Slot)) + ",\\"vote\\":" + it(int64(x.Vote)) + ",\\"seed\\":" + bo(x.Seed != nil) + ",\\"seedHex\\":" + q(hx(x.Seed)) + ",\\"seedCommit\\":" + q(hx(x.SeedCommit)) + ",\\"paid\\":" + bo(x.Paid) + ",\\"said\\":" + q(x.Said) + "}"
  }
  o += "],\\"dealSeed\\":" + q(hx(t.Seed)) + ",\\"tickets\\":["
  for i, k := range t.Tickets { if i > 0 { o += "," }; o += q(hx(k)) }
  o += "],\\"roles\\":["
  for i, r := range t.Roles { if i > 0 { o += "," }; o += it(int64(r)) }
  o += "],\\"log\\":["
  from := len(t.Log) - ${logTail}
  if from < 0 { from = 0 }
  for i := from; i < len(t.Log); i++ { if i > from { o += "," }; o += q(t.Log[i]) }
  return o + "]}"
}()`;

export async function readTable(provider, pkg, id, { logTail = 40 } = {}) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("bad table id");
  const s = await qeval(provider, pkg, SNAPSHOT(id, logTail));
  const m = /^\(("(?:[^"\\]|\\.)*") string\)$/s.exec(s.trim());
  if (!m) throw new Error(`no such table or bad read: ${s.slice(0, 120)}`);
  return JSON.parse(new TextDecoder().decode(goUnquote(m[1])));
}

export async function tableCount(provider, pkg) {
  return qnum(await qeval(provider, pkg, "nextID")) - 1;
}

// ---- Session keys (tm2 auth sessions) ----

export const SESSION_SPEND_PERIOD = 86400;

// A new session key: a fresh secp256k1 key whose only power, once the master approves it, is to
// call one realm until it expires, within a daily coin cap.
export async function newSessionKey() {
  const priv = new Uint8Array(32);
  globalThis.crypto.getRandomValues(priv);
  return sessionKeyFrom(priv);
}

export async function sessionKeyFrom(priv) {
  const wallet = await GnoWallet.fromPrivateKey(priv);
  const pub = await wallet.getSigner().getPublicKey();
  return {
    wallet,
    priv,
    address: await wallet.getAddress(),
    pubKeyAny: secp256k1PubKeyToAny(pub),
  };
}

// The MsgCreateSession that limits a key to calls into one realm.
export function createSessionMsg({ master, key, realm, hours = 4, spendLimitUgnot = 1_000_000 }) {
  return {
    creator: master,
    session_key: key.pubKeyAny,
    expires_at: BigInt(Math.floor(Date.now() / 1000) + hours * 3600),
    allow_paths: [`vm/exec:${realm}`],
    spend_limit: `${spendLimitUgnot}ugnot`,
    spend_period: BigInt(SESSION_SPEND_PERIOD),
  };
}

export const encodeCreateSession = (m) => ({ type_url: "/auth.m_create_session", value: MsgCreateSession.encode(m).finish() });
export const encodeRevokeSession = (m) => ({ type_url: "/auth.m_revoke_session", value: MsgRevokeSession.encode(m).finish() });
