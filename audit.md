# Foul Brew: internal security audit

We attacked our own code the way a player, a spectator or a stranger on the internet would, wrote each working attack as a test, fixed what broke, and attacked the fixes again. This was an internal audit by the team, not an independent one.

| | |
|---|---|
| Date | 2026-12-11 |
| Code audited | commit `4ed6329`; fixes in `60035ae` to `0519cb7` |
| Network | Gno.land testnet onyx-1, realm `gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew` |
| Attacked | the repository, local runs, testnet calls with our own test keys |
| Not attacked | the live web server and relayer (no load or abuse against shared hosts) |
| Tests after the audit | gno: 3 packages pass; circuits: 15; relayer: 11; web: 6; all through `make check` |
| Re-checked | 2026-12-12: F-4 added after a review of the game's copy against the realm |

## Summary

| Area | Attacks tried | Result |
|---|---|---|
| Realm: seats and tickets | duplicate identity in another hex form, outsider tickets, empty seats, replayed tickets | F-1 found and fixed |
| Realm: proofs | public signals plus the field order, copied proofs, dead seats moving, front-running a move | all refused |
| Realm: the deal | last-revealer abort, steering the shuffle | a known limit of commit-reveal, documented below |
| Relayer: proof forwarding | concurrent copies, injection through the nullifier, out-of-range signals | F-2 found and fixed |
| Relayer: public reads | missing tables, bursts of the same read | F-3 found and fixed |
| Relayer: rate limits | forged X-Forwarded-For | hardened |
| Browser: session keys | what a stolen session key can spend | hardened |
| Leaks | working tree, all 21 commits, the built site | nothing found |
| Copy | what the page promises about privacy | two claims corrected |

Three findings: one High, one Medium, one Low. All three are fixed in code. F-1 stays live on testnet until the realm is deployed again. The worst impact found was draining the relayer's testnet balance, which would stop proof relaying for every table.

## Threat model

Promises the product makes, and what we tried against each:

1. Nobody deals the cards, and nobody can steer the deal.
2. The chain never learns who acted at night.
3. Each seat is one player with one identity.
4. A proof can be used once.
5. Playing without a wallet costs nothing; playing with Adena asks for one approval per game.
6. The relayer forwards proofs and cannot change them.

Attackers assumed: a seated player trying to win or wreck a table, a spectator, a stranger calling the relayer's API without a wallet, a player who copies proofs off the chain, and someone who steals a browser's session key.

## Findings

| ID | Severity | What was wrong, and its impact | How it was shown | Fix | Re-checked | Status |
|---|---|---|---|---|---|---|
| F-1 | Low | The realm compared identity commitments as hex text, and hex decoding accepts upper case, so one identity could sit twice. The second seat can never make its own ticket, so the table cancels at the ticket timeout with full refunds. Any seated player can already cause that by withholding a ticket, so we found no extra gain. | `TestSecuritySameIdentityAnyCase`: the second seat was accepted | `60035ae`: compare the decoded bytes | the test passes; other spellings fail to decode | fixed in code; live realm needs a redeploy |
| F-2 | High | The relayer marked a proof as used only after checking it, and the checks wait on the chain. Twenty copies of one valid proof sent at once were all forwarded; every copy after the first failed on chain but still cost the relayer its fee. A seated player could drain the relayer and stop every game. | `the same proof sent 20 times at once costs one transaction`: the old code paid for 20 | `f61bb7e`: claim the proof before any wait | the test passes; leading zeros and signals above the field order are refused by the relayer and the realm | fixed |
| F-3 | Medium | A read for a table that does not exist was retried 20 times, two seconds apart, and failures were never cached. One request without a wallet became 20 queries to the RPC node and held a connection for 40 seconds. | `a read the chain refuses for good is asked once, not twenty times`: the chain was asked 20 times | `04f4127`: no retry when the VM refuses a read, one read shared by concurrent requests, unknown ids answered without the chain | 50 concurrent requests make one read | fixed |
| F-4 | Low | The page, the README and a realm comment promised that the chain cannot tell a poison from a sleep. That was false: each night proof's public output carries the move's kind (spike, guard or sleep) and its target mug, and the realm decodes both. What stays hidden is which seat sent the move. Impact: players were misled about what is public. Everyone can see which mug was guarded each night, so a Herbalist who keeps guarding their own mug points at themselves. | Reading `hiddenrole.NightAction` and `NightMove`: both fields are decoded from the public action | `154458f` and this commit: the copy now says the move and its target are public and the sender is not; the morning line names the saved mug | every page, README and realm comment that made the claim was rewritten; the circuit tests still show a sleep looks the same whoever sends it | fixed in the copy; the game works as designed |

Hardening, with no exploit shown:

- `02ef9c5`: an Adena session key can now spend 0.4 GNOT a day instead of 2. It only pays fees, since the bond always goes through the wallet, so a stolen session key can no longer take a seat.
- `0519cb7`: rate limits count the last X-Forwarded-For entry, which our own proxy adds, instead of the first, which the client writes. Our Caddy setup already replaced that header, so the live relayer was not open to this.
- `11c0f25`: the page now says what the house and the relayer can learn (below).

## What each part can learn or do

- **House games.** One server runs all four bots. Each bot plays only from its own card, but four cards out of five give away the fifth, so that server could work out the human's card. House games are for learning the game; games against people do not have this problem.
- **The relayer** sees which connection sent each proof, so it could link a player to their night moves if it kept logs. It cannot forge or change a proof, since the realm checks every one, but it could refuse to forward one.
- **The last seed revealer** can work out the deal before revealing and refuse to reveal. The table then cancels and that player loses their bond to the others. Commit-reveal cannot rule this out; the bond makes it cost something.
- **Withholding a ticket** cannot be traced to a seat, because tickets are anonymous. The table cancels with full refunds, so it wastes time but costs nobody money.

## Attacks that failed

- Injecting into the relayer's chain reads through the nullifier field: it must be a decimal number of at most 78 digits and is re-encoded before use.
- Copying another player's night proof and sending it first: it lands the same move for the same seat and gains nothing.
- Moving with a dead seat: dead seats are left out of the night proof's public inputs.
- Using a public signal plus the BN254 field order to reuse a nullifier: the realm's verifier refuses any signal at or above the field order (`TestSignalPlusFieldOrderRejected`), and so does the relayer.

## Not tested, and trusted

- The live web server and relayer were not attacked; only the code they run was.
- Trusted without review: the Gno VM and onyx-1 validators, the Adena wallet, circom and snarkjs, the Groth16 trusted setup. Ours is single-party (`circuits/scripts/setup.sh`): whoever ran it could forge proofs if they had kept its random secret. The secret came from `openssl rand` and was not saved, but you have to take our word for that; a real launch needs a multi-party ceremony, Caddy, and the VPS host.
- The circuits were tested for the behaviour we rely on (15 tests), not formally verified for under-constrained signals.
- Sponsor and proof limits are per IP address; someone with many addresses can still use up the sponsor's testnet funds faster.

## Run the security tests

```bash
make check
```

```bash
cd apps/relayer && node --test test/relay-security.test.mjs test/read-amplify.test.mjs
```

```bash
cd gno && gno test ./r/foulbrew ./p/foulbrew/groth16
```
