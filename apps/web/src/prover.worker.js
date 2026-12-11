// Proofs are made here, off the page's main thread. Secrets arrive in the message and leave
// only as a proof and its public signals.
import "./polyfills.js";
import * as snarkjs from "snarkjs";

self.onmessage = async ({ data: { id, circuit, input, zkBase } }) => {
  try {
    const root = zkBase;
    const t0 = performance.now();
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, `${root}${circuit}.wasm`, `${root}${circuit}.zkey`);
    self.postMessage({ id, proof, publicSignals, ms: performance.now() - t0 });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
};
