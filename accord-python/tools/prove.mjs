// Makes or checks an UltraHonk proof of a Noir circuit. stdin: { inputs } → { proof }, or { proof, publicInputs } → { ok }.
// All hashing is done by the caller; the libraries and the common parameters come from ACCORD_CHAIN.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chain = process.env.ACCORD_CHAIN;
const load = name => import(pathToFileURL(createRequire(join(chain, 'package.json')).resolve(name)));
// The common parameters are on the disk: nothing here goes to the internet. Other parameters would make any proof possible, so the files are checked.
const HASHES = { 'bn254_g1.dat': 'fad8203ae1fd103658d4bb33b2b4cf126a28352b5de4684737cff23cc15fb94b', 'bn254_g2.dat': '01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f' };
const [g1, g2] = Object.entries(HASHES).map(([name, hash]) => {
  const bytes = new Uint8Array(readFileSync(join(chain, 'srs', name)));
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error(`${join(chain, 'srs', name)} is not the file the proofs are built on`);
  return bytes;
});

const [circuitName] = process.argv.slice(2);
const circuit = JSON.parse(readFileSync(join(chain, 'circuits', circuitName, 'target', circuitName + '.json'), 'utf8'));
const request = JSON.parse(readFileSync(0, 'utf8'));
const { Barretenberg, UltraHonkBackend, BackendType } = await load('@aztec/bb.js');
const api = await Barretenberg.new({ backend: BackendType.Wasm, skipSrsInit: true });
await api.srsInitSrs({ pointsBuf: g1, numPoints: g1.length / 32, g2Point: g2 });
const backend = new UltraHonkBackend(circuit.bytecode, api);
const options = { verifierTarget: process.env.ACCORD_TARGET || undefined };
let answer;
if (request.proof) {
  const proof = new Uint8Array(Buffer.from(request.proof, 'base64url'));
  answer = { ok: await backend.verifyProof({ proof, publicInputs: request.publicInputs }, options) };
} else {
  const { Noir } = await load('@noir-lang/noir_js');
  const { witness } = await new Noir(circuit).execute(request.inputs);
  const { proof, publicInputs } = await backend.generateProof(witness, options);
  answer = { proof: Buffer.from(proof).toString('base64url'), publicInputs };
}
await api.destroy();
// the library prints lines of its own: the answer is the last one
process.stdout.write('\n' + JSON.stringify(answer) + '\n');
