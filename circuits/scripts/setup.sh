#!/usr/bin/env bash
# Local single-party Groth16 setup for the Foul Brew circuits.
# Development only: whoever runs this knows the toxic waste and could forge proofs.
# Before mainnet this is replaced by a multi-party ceremony (see README, limits).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
SNARK="npx snarkjs"
if [ ! -f build/pot14.ptau ]; then
  $SNARK powersoftau new bn128 14 build/pot14_0.ptau
  $SNARK powersoftau contribute build/pot14_0.ptau build/pot14_1.ptau --name=dev -e="$(openssl rand -hex 32)"
  $SNARK powersoftau prepare phase2 build/pot14_1.ptau build/pot14.ptau
  rm build/pot14_0.ptau build/pot14_1.ptau
fi
for c in ticket move; do
  npx circom2 src/$c.circom --r1cs --wasm -o build >/dev/null
  $SNARK groth16 setup build/$c.r1cs build/pot14.ptau build/${c}_0.zkey
  $SNARK zkey contribute build/${c}_0.zkey build/$c.zkey --name=dev -e="$(openssl rand -hex 32)"
  rm build/${c}_0.zkey
  $SNARK zkey export verificationkey build/$c.zkey build/${c}_vk.json
done
echo "setup done"
