# Foul Brew

**A hidden-role party game that runs on Gno.land with no dealer: the players deal the cards themselves, and zero-knowledge proofs let them act at night without anyone, the chain included, learning which player made which move.**

Five to eight players sit at a table. One (or two) is secretly the Spiker, who poisons a mug each night; one is the Herbalist, who guards one. Each day the table talks it over and votes someone out. Host a private table and send your friends the link, or play a quick game against house bots that talk and vote too. Nobody has to sit out as the narrator. Built for the Gnome Tavern Hackathon (Gno.land) and running on the onyx-1 testnet.

**Play:** https://foulbrew.185.7.81.139.sslip.io · **Realm on gnoweb:** [gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew](https://onyx.testnets.gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew)

| Night: your card, your secret move | Game over: every card shown, every bond paid back |
|---|---|
| ![A night at table 12: the player holds the Herbalist card and chooses a mug to guard](docs/screenshots/night.png) | ![Table 12 over: the Spiker was voted out and the Gnomes won](docs/screenshots/game-over.png) |

| | |
|---|---|
| Network | Gno.land onyx-1 testnet |
| Realm | `gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew` |
| Proofs | Groth16 on BN254, written in circom, verified inside the realm by a Gno verifier (`p/foulbrew/groth16`) |
| Games played on chain | 9 tables dealt (tables 4 to 12); all 9 pass every check on the verify page |
| A full 5-player game | 38 transactions, about 98 seconds (table 4) |
| Proof time | 215 ms (ticket) and 325 ms (move) median in Node; 349 ms for a ticket in a desktop browser (one measurement) |
| Wallets | none (a throwaway key funded by the house), or Adena with one approval per game |
| Tests | gno: 3 packages; circuits: 15; relayer: 23; web: 6; all through `make check` |
| Security | [internal audit](audit.md): 4 findings, all fixed in code |

## Contents

- [Why this exists](#why-this-exists)
- [How to play](#how-to-play)
- [How it works](#how-it-works)
- [What it costs](#what-it-costs)
- [Architecture](#architecture)
- [Security and privacy](#security-and-privacy)
- [Run it locally](#run-it-locally)
- [Deploy](#deploy)
- [Extend it](#extend-it)
- [Repository layout](#repository-layout)
- [Limitations](#limitations)
- [Credits and licence](#credits-and-licence)

## Why this exists

Hidden-role games (Werewolf, Mafia and their cousins) need someone who sees every card: a moderator at the table, or a server online. Put the game on a public chain and the problem gets worse, since every move and every piece of state can be read by anyone.

Foul Brew removes the dealer entirely. The deck is shuffled from seeds that every player commits to before anyone sees anything, and each player picks up an anonymous ticket that the chain can count but cannot link to a seat. At night every living player sends a move with a proof. The move itself is public (a spike, a guard or a sleep, and the mug it points at), but the proof shows only that some living player holding that card made it, never which one. The chain checks every rule and pays the bonds back, but it never learns who acted until a card is turned over.

## How to play

1. **Five players, five secret cards:** three Gnomes, one Herbalist and one Spiker. You see only your own card. Six seats deal the same way with one more Gnome; seven or eight seats get two Spikers.
2. **Night.** The Spiker picks a mug to spike and the Herbalist picks a mug to guard. Gnomes sleep. If the spiked mug was guarded, nothing happens; otherwise that player is out.
3. **Day.** Everyone left talks it over, in the table talk on the page or on a call, then votes on who to throw out. The most votes goes out; a tie or a skip sends nobody out. Whoever goes out shows their card.
4. **Who wins.** The Gnomes and the Herbalist win when every Spiker is out. The Spiker wins on reaching the last two.

Every player puts down a 0.5 testnet GNOT bond to sit. It comes back at the end. A player who stalls the table, for example by hiding their seed, loses it to the others.

## How it works

```mermaid
sequenceDiagram
    participant P as Player's browser
    participant R as Relayer
    participant C as Realm on onyx-1
    P->>C: Sit: bond, identity commitment, seed commitment
    P->>P: prove "I hold one of these seats" (ticket)
    P->>R: ticket proof
    R->>C: Ticket (sent from the relayer's address)
    P->>C: RevealSeed
    C->>C: deal roles to ticket slots from all seeds
    loop each night and day
        P->>P: prove "my slot's role allows this move" (or a sleep)
        P->>R: move proof
        R->>C: NightMove
        C->>C: resolve the night once every living seat has moved
        P->>C: Vote
        P->>R: reveal proof (for the player voted out)
        R->>C: RevealRole
    end
    C->>P: bonds paid back, winner recorded
```

- **The deal.** Each player commits to a random seed when they sit. Once every anonymous ticket is in, the seeds are revealed, and the realm mixes all of them with the tickets into one deal seed. A Fisher-Yates shuffle driven by SHA-256 gives each ticket slot a role, with exact counts. If even one player kept their seed secret until the reveal, nobody could have known or steered the deal. Anyone can check this afterwards on the page `#/verify/<table>`, which needs no wallet.
- **Tickets.** A ticket proof says "I own one of this table's seats, and this is my one ticket" without saying which seat. Its nullifier allows one ticket per seat. After the deal, the roles of the ticket slots are public; which seat holds which slot is not.
- **Night moves.** One circuit covers every night move. It proves that the sender owns a living seat, owns the ticket in some slot, and that the slot's role allows the action. A Gnome sleeping, a Spiker passing and a Herbalist who does nothing all produce the same kind of sleep proof. A nullifier allows one move per seat per night.
- **Reveals.** When a player goes out, or at the end, a reveal proof opens which slot that seat held, so the realm can show the card and decide the winner.
- **The relayer** sends every proof from its own address, so the chain sees one sender for all of them. It checks each proof against the table's state first, so a bad proof costs it nothing. It cannot change a proof: the realm rebuilds the same public inputs and verifies again.

## What it costs

Gas measured on onyx-1 during the first full game (table 4, 38 transactions). onyx-1 charges about 1 ugnot per 1,000 gas wanted, so a 17M-gas proof costs about 0.017 testnet GNOT.

| Call | Gas used | Sent by |
|---|---|---|
| NewTable | 4.5M | anyone |
| Sit | 5.3M to 6.9M | the player (with the bond) |
| Ticket (one Groth16 verify) | 15.6M to 16.8M | the relayer |
| RevealSeed | 4.0M to 7.5M | the player |
| NightMove (one Groth16 verify) | 16.5M to 17.7M | the relayer |
| Vote | 3.2M to 5.3M | the player |
| RevealRole (one Groth16 verify) | 16.9M to 19.6M | the relayer |

Sitting also locks a storage deposit, about 0.21 testnet GNOT in that game. Deploying the realm and its two packages took about 70M gas in total.

## Architecture

```mermaid
flowchart LR
    B[Browser: web app, prover worker, burner or Adena] -->|proofs| R[Relayer: Node]
    B -->|Sit, RevealSeed, Vote| C[(Realm r/foulbrew)]
    R -->|Ticket, NightMove, RevealRole| C
    R -->|house bots, sponsor| C
    C --> G[p/foulbrew/groth16]
    C --> H[p/foulbrew/hiddenrole]
```

- `gno/r/foulbrew`: the game realm. Tables, seats, bonds, phases with block deadlines, the deal, votes, payouts, and a `Render` page for gnoweb.
- `gno/p/foulbrew/groth16`: a Groth16 verifier for snarkjs proofs on Gno's native `crypto/bn254`. It refuses public inputs at or above the field order.
- `gno/p/foulbrew/hiddenrole`: the dealer-less deal (exact role counts from a seed) and the public-input packing the circuits expect.
- `circuits/`: `ticket.circom` and `move.circom`, a JavaScript mirror of the deal and the hashes (`lib/foulbrew.mjs`), the setup script and tests.
- `apps/relayer`: the proof relayer, the house bots, the sponsor for no-wallet seats, and cached table reads over HTTP.
- `apps/web`: the Vite web app. It makes proofs in a Web Worker and loads the heavy code only when a game needs it (66 KB to start).

**Why a server at all.** A proof sent from a player's own address would tell the chain who sent it, and that undoes the anonymity. Someone else has to send it, and the relayer is that someone. It also runs the house bots, so one person can play at any hour, and funds seats for players with no wallet. The game itself lives in the realm: if the relayer went away, tables could still be played by any other sender of proofs.

## Security and privacy

- Secrets stay in the browser: the identity secret, the ticket secret and the seed (the seed is revealed on purpose, after the tickets). A player can save a backup of them and load it in another browser.
- The burner key for no-wallet play lives in the browser's local storage. With Adena, the one approval at the table also creates a session key that can call only this realm, for four hours, and spend at most 0.4 testnet GNOT a day on fees. It cannot post a bond.
- The relayer sees which connection sent each proof, so it could link a player to their night moves if it kept logs. In house games, one server runs all four bots, so it could work out the human's card from theirs. Play people for a fair game.
- The proving keys come from a single-party setup. Whoever ran it could forge proofs if they had kept its random secret. This is fine for a testnet game, but a real launch needs a multi-party ceremony.

The [internal audit](audit.md) lists every attack we tried, the three findings and their fixes, and what was not tested.

## Run it locally

You need Node 22 and the `gno` binary (for the realm tests).

```bash
cd circuits && npm install && scripts/setup.sh && cd ..
```

```bash
(cd apps/relayer && npm install) && (cd apps/web && npm install)
```

```bash
make check
```

`scripts/setup.sh` runs a local single-party setup and writes new keys, which will not match the deployed realm. To play against the live realm, keep the files in `zk/` (checked by `zk/SHA256SUMS`).

To run the web app against the live relayer:

```bash
cd apps/web && VITE_RELAYER_URL=https://relay.foulbrew.185.7.81.139.sslip.io npm run dev
```

The web app also reads `VITE_RPC_URL` and `VITE_REALM`. The relayer reads its settings from the environment; [`deploy/relayer.env.example`](deploy/relayer.env.example) lists them, and the keys stay in separate files that never enter the repository.

## Deploy

[`deploy/DEPLOY.md`](deploy/DEPLOY.md) covers one VPS with Caddy and a systemd service: keys, first deploy, updates and logs. The realm is already on onyx-1; deploying the site does not touch the chain.

## Extend it

- **A new role:** add it to `hiddenrole.Counts` and `Deal`, give it an action in `move.circom` (the `kind` it may use), resolve it in the realm's night logic, and add tests on both sides. The circuit and the Gno code must agree, which `circuits/test` checks against the JavaScript mirror.
- **Bigger tables:** the realm already accepts 5 to 8 seats and the table view draws any of them; the house opens 5-seat tables (`SIZE` in `apps/relayer/src/bots.mjs`).
- **Slow tables:** `NewTable(size, true, ...)` gives each phase about a day, for games played over a week with `Say` as the table talk.

## Repository layout

```
apps/relayer     proof relayer, house bots, sponsor, HTTP API
apps/web         the web app (Vite)
circuits         circom circuits, JS mirror, setup, tests
gno/p/foulbrew   groth16 verifier, hiddenrole deal
gno/r/foulbrew   the game realm
zk               proving keys and wasm the deployed realm accepts
deploy           VPS guide, Caddyfile, systemd unit, env example
docs/screenshots
audit.md         internal security audit
```

## Limitations

- **Testnet only.** Bonds are testnet GNOT, and the proving keys come from a single-party setup.
- **The last seed revealer** can work out the deal before revealing and refuse. The table then cancels and that player loses their bond; commit-reveal cannot prevent the refusal itself.
- **A withheld ticket** cannot be traced to a seat, so the table cancels with full refunds: a waste of time, not of money.
- **Table talk is one line per seat at a time.** The realm keeps each seat's latest line for the day (`Say`, up to 140 bytes) and the page stitches them into a thread, so a line replaced within a couple of seconds can be missed by someone who was not watching. Friends on a call can just talk.
- **One relayer.** It could refuse to forward proofs; anyone can run another, but the web app points at ours.
- **F-1 on the live realm:** audit finding F-1 is fixed in this code but stays on the deployed realm until it is deployed again (see [audit.md](audit.md)).

## Credits and licence

- [circom](https://github.com/iden3/circom) and [circomlib](https://github.com/iden3/circomlib) (GPL-3.0, used as build tools and circuit templates), [snarkjs](https://github.com/iden3/snarkjs) (GPL-3.0), [circomlibjs](https://github.com/iden3/circomlibjs) (GPL-3.0).
- [gno-js-client and tm2-js-client](https://github.com/gnolang) (Apache-2.0), [@cosmjs/crypto](https://github.com/cosmos/cosmjs) (Apache-2.0), [@noble/hashes](https://github.com/paulmillr/noble-hashes) (MIT), [Vite](https://vitejs.dev) (MIT).
- Gno.land and the onyx-1 testnet by the Gno team; the Adena wallet by Onbloc.
- The gnome portraits and role-card illustrations were generated by the developer with Grok and Gemini.

Foul Brew is released under the [MIT licence](LICENSE).
