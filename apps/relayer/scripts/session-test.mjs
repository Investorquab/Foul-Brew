// Live check of session keys on the testnet: a player account approves a session key that may only
// call the Foul Brew realm, then the session key sends a call in the player's name.
//   node scripts/session-test.mjs <players.json> [index]
import { readFileSync } from "node:fs";
import { GnoJSONRPCProvider, MsgRevokeAllSessions } from "@gnolang/gno-js-client";
import { Sender, newSessionKey, createSessionMsg, encodeCreateSession, tableCount } from "../src/chain.mjs";

const RPC = process.env.RPC_URL || "https://rpc.onyx.testnets.gno.land";
const REALM = process.env.REALM || "gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew";
const [file, idx = "0"] = process.argv.slice(2);
const players = JSON.parse(readFileSync(file, "utf8"));
const mnemonic = (Array.isArray(players) ? players[+idx] : players).mnemonic;

const provider = await GnoJSONRPCProvider.create(RPC);
const master = await Sender.fromMnemonic(provider, mnemonic);
const masterAddr = await master.address();
const key = await newSessionKey();
console.log("master", masterAddr, "session", key.address);

const create = encodeCreateSession(createSessionMsg({ master: masterAddr, key, realm: REALM, hours: 1 }));
console.log("create session", await master.raw(create, "create_session", { gas: 2_000_000 }));
let info;
for (let i = 0; !info; i++) {
  try { info = await provider.getSession(masterAddr, key.address); } catch (e) { if (i > 10) throw e; await new Promise((r) => setTimeout(r, 3000)); }
}
console.log("session account", info);

const s = await Sender.fromSessionKey(provider, key.priv, masterAddr);
const n = await tableCount(provider, REALM);
// Table 4 is finished: the realm should refuse, which proves the chain accepted the session signature.
let out;
try { out = await s.call(REALM, "ClosePhase", ["4"], { gas: 5_000_000, tries: 2 }); } catch (e) { out = { error: String(e.message || e).replace(/\s+/g, " ").slice(0, 900) }; }
console.log("session call", out, "tables", n);

// A send outside the allowed path must be refused.
try {
  out = await s.call("gno.land/r/demo/boards", "Foo", [], { gas: 2_000_000, tries: 1 });
} catch (e) { out = { refusedAsExpected: String(e.message || e).slice(0, 200) }; }
console.log("outside path", out);

// Clean up: revoke every session of this test account.
const all = { type_url: "/auth.m_revoke_all_sessions", value: MsgRevokeAllSessions.encode({ creator: masterAddr }).finish() };
console.log("revoke all", await master.raw(all, "revoke_all_sessions", { gas: 2_000_000 }));
console.log("sessions left", (await provider.getSessions(masterAddr)).length);
