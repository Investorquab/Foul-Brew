// Makes new keys for the relayer, the house bots or the sponsor, on the machine that will use them.
// Writes the recovery phrases to <out.json> (mode 600) and prints only the addresses.
// usage: node scripts/newkey.mjs <out.json> [count]   (count > 1 writes a list, as the bots need)
import fs from "node:fs";
import { Bip39, Random } from "@cosmjs/crypto";
import { GnoWallet } from "@gnolang/gno-js-client";

const [out, n = "1"] = process.argv.slice(2);
if (!out) throw new Error("usage: node scripts/newkey.mjs <out.json> [count]");
if (fs.existsSync(out)) throw new Error(`${out} exists; refusing to overwrite a key`);
const keys = [];
for (let i = 0; i < Number(n); i++) {
  const mnemonic = Bip39.encode(Random.getBytes(32)).toString();
  const addr = await (await GnoWallet.fromMnemonic(mnemonic)).getAddress();
  keys.push({ addr, mnemonic });
}
fs.writeFileSync(out, JSON.stringify(Number(n) > 1 ? keys : keys[0]), { mode: 0o600 });
for (const k of keys) console.log(k.addr);
