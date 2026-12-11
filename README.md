# Foul Brew

A hidden-role party game on Gno.land. One gnome has spiked the ale and the table must vote them out. Nobody deals the cards: the players deal themselves, and zero-knowledge proofs let the poisoner and the herbalist act at night without the chain learning who they are.

Work in progress. Full documentation comes with the first public release.

## Layout
- `gno/p/foulbrew/groth16`: Groth16 (BN254) verifier for snarkjs proofs, on Gno's native `crypto/bn254`.
- `gno/p/foulbrew/hiddenrole`: the dealer-less deal (exact role counts from a shared seed) and the public-input packing the circuits expect.
- `gno/r/foulbrew`: the game realm.
- `circuits/`: `ticket.circom` and `move.circom`, a shared JS library (`lib/foulbrew.mjs`), the setup script and tests.

## Check
```bash
cd circuits && npm install && scripts/setup.sh && cd ..
make check
```
`scripts/setup.sh` runs a local single-party setup. It is for development only: whoever runs it could forge proofs.
