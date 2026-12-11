// Two ways to sign public moves (sit, seed, vote): a no-wallet burner kept in this browser, or
// the player's Adena wallet. Both expose { kind, address(), call(func, args, { send, gas }) }.
import { Bip39, Random } from "@cosmjs/crypto";
import { Sender, connect, newSessionKey, sessionKeyFrom, SESSION_SPEND_PERIOD } from "../../relayer/src/chain.mjs";

const BURNER_KEY = "foulbrew/v1/burner";

// A burner: a fresh key made in this browser. Its recovery phrase stays in localStorage and can
// be exported; it never leaves the device otherwise.
export async function burnerWallet({ rpc, realm }) {
  let mnemonic = localStorage.getItem(BURNER_KEY);
  if (!mnemonic) {
    mnemonic = Bip39.encode(Random.getBytes(32)).toString();
    localStorage.setItem(BURNER_KEY, mnemonic);
  }
  const provider = await connect(rpc);
  const sender = await Sender.fromMnemonic(provider, mnemonic);
  return {
    kind: "burner",
    label: "No wallet",
    address: () => sender.address(),
    balance: () => sender.wallet.getBalance("ugnot"),
    call: (func, args, opts) => sender.call(realm, func, args, opts),
    exportPhrase: () => mnemonic,
  };
}

export function forgetBurner() {
  localStorage.removeItem(BURNER_KEY);
}

export function hasAdena() {
  return typeof window !== "undefined" && Boolean(window.adena);
}

// Adena. The first move (sitting down, which carries the bond) also approves a session key: a key
// made in this browser that may only call the Foul Brew realm, for a few hours, within a small
// daily coin cap. Later moves (seed, vote, closing a phase) are signed by that key with no popup.
// If the wallet cannot create sessions, or the session has expired, each move is one approval.
const SESSION_HOURS = 4;
const SESSION_CAP = 2_000_000; // ugnot a day, fees and storage deposits included
const SESSION_ERR = /session|spend limit/i;

const sessionSlot = (addr) => `foulbrew/v1/session/${addr}`;
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
const b64 = (b) => btoa(String.fromCharCode(...b));

export async function adenaWallet({ realm, chainId, rpc }) {
  const a = window.adena;
  if (!a) throw new Error("Adena is not installed in this browser");
  const est = await a.AddEstablish("Foul Brew");
  if (est?.status === "failure" && est?.type !== "ALREADY_CONNECTED") throw new Error(est.message ?? "Adena refused to connect");
  const net = await a.GetNetwork().catch(() => null);
  if (net?.data?.chainId && net.data.chainId !== chainId) {
    const sw = await a.SwitchNetwork(chainId).catch(() => null);
    if (sw?.status !== "success") throw new Error(`Switch Adena to the ${chainId} network and try again`);
  }
  const acct = await a.GetAccount();
  const addr = acct?.data?.address;
  if (!addr) throw new Error("Adena did not share an address");
  const provider = await connect(rpc);

  // The stored session key, if it is still alive on chain.
  let session = null;
  const loadSession = async () => {
    const raw = JSON.parse(localStorage.getItem(sessionSlot(addr)) || "null");
    if (!raw || raw.realm !== realm || raw.expires < Date.now() / 1000 + 300) return null;
    const key = await sessionKeyFrom(fromHex(raw.priv));
    try {
      await provider.getSession(addr, key.address);
    } catch {
      // A node may lag right after the session is made; keep it if it is very new.
      if (Date.now() / 1000 - raw.made > 60) return null;
    }
    return Sender.fromSessionKey(provider, key.priv, addr);
  };
  const dropSession = () => {
    session = null;
    localStorage.removeItem(sessionSlot(addr));
  };

  const callMsg = (func, args, send) => ({
    type: "/vm.m_call",
    value: { caller: addr, send: send ? `${send}ugnot` : "", pkg_path: realm, func, args: args.map(String) },
  });
  const popup = async (messages, gas) => {
    const r = await a.DoContract({ messages, gasFee: Math.ceil(gas / 1000) + 1, gasWanted: gas });
    if (r?.status !== "success") {
      const err = new Error(r?.message ?? "Adena did not send the move");
      err.adena = r;
      throw err;
    }
    return { ok: true, hash: r.data?.hash, height: Number(r.data?.height ?? 0) };
  };

  // One approval: create the session and make this move.
  const withNewSession = async (func, args, send, gas) => {
    const key = await newSessionKey();
    const expires = Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600;
    const create = {
      type: "/auth.m_create_session",
      value: {
        creator: addr,
        session_key: { type_url: key.pubKeyAny.type_url, value: b64(key.pubKeyAny.value) },
        expires_at: String(expires),
        allow_paths: [`vm/exec:${realm}`],
        spend_limit: `${SESSION_CAP}ugnot`,
        spend_period: String(SESSION_SPEND_PERIOD),
      },
    };
    const res = await popup([create, callMsg(func, args, send)], gas + 2_000_000);
    localStorage.setItem(sessionSlot(addr), JSON.stringify({ priv: toHex(key.priv), realm, expires, made: Math.floor(Date.now() / 1000) }));
    session = await Sender.fromSessionKey(provider, key.priv, addr);
    return res;
  };

  session = await loadSession().catch(() => null);

  return {
    kind: "adena",
    label: "Adena",
    address: async () => addr,
    hasSession: () => Boolean(session),
    balance: async () => {
      const coins = (await a.GetAccount())?.data?.coins ?? "";
      const m = /(\d+)ugnot/.exec(coins);
      return m ? Number(m[1]) : 0;
    },
    call: async (func, args, { send = 0, gas = 10_000_000 } = {}) => {
      // Coins (the bond) always go through the wallet itself.
      if (session && !send) {
        try {
          return await session.call(realm, func, args, { gas, tries: 6 });
        } catch (e) {
          if (!SESSION_ERR.test(String(e?.message ?? e))) throw e;
          dropSession();
        }
      }
      if (!session) {
        try {
          return await withNewSession(func, args, send, gas);
        } catch (e) {
          // A wallet that rejects the session message: fall back to plain approvals. A refusal by
          // the player, or a failure of the move itself, is passed on.
          if (!/session|unsupported|unknown|invalid message|not support/i.test(String(e?.message ?? ""))) throw e;
        }
      }
      return popup([callMsg(func, args, send)], gas);
    },
    forgetSession: dropSession,
  };
}
