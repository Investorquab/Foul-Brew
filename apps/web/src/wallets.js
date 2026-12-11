// Two ways to sign public moves (sit, seed, vote): a no-wallet burner kept in this browser, or
// the player's Adena wallet. Both expose { kind, address(), call(func, args, { send, gas }) }.
import { Bip39, Random } from "@cosmjs/crypto";
import { Sender, connect } from "../../relayer/src/chain.mjs";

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

// Adena: every public move is one approval in the wallet.
export async function adenaWallet({ realm, chainId }) {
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
  return {
    kind: "adena",
    label: "Adena",
    address: async () => addr,
    balance: async () => {
      const coins = (await a.GetAccount())?.data?.coins ?? "";
      const m = /(\d+)ugnot/.exec(coins);
      return m ? Number(m[1]) : 0;
    },
    call: async (func, args, { send = 0, gas = 10_000_000 } = {}) => {
      const r = await a.DoContract({
        messages: [{ type: "/vm.m_call", value: { caller: addr, send: send ? `${send}ugnot` : "", pkg_path: realm, func, args: args.map(String) } }],
        gasFee: Math.ceil(gas / 1000) + 1,
        gasWanted: gas,
      });
      if (r?.status !== "success") throw new Error(r?.message ?? "Adena did not send the move");
      return { ok: true, hash: r.data?.hash, height: Number(r.data?.height ?? 0) };
    },
  };
}
