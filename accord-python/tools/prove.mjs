// Makes or checks an UltraHonk proof of a Noir circuit. stdin: { inputs } → { proof }, or { proof, publicInputs } → { ok }.
// All hashing is done by the caller; the libraries and the common parameters come from ACCORD_CHAIN.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chain = process.env.ACCORD_CHAIN;
const load = name => import(pathToFileURL(createRequire(join(chain, 'package.json')).resolve(name)));
// The common parameters are on the disk already: nothing here may go to the internet.
globalThis.fetch = () => { throw new Error('the common parameters are not in ' + join(chain, 'crs')); };

const [circuitName] = process.argv.slice(2);
const circuit = JSON.parse(readFileSync(join(chain, 'circuits', circuitName, 'target', circuitName + '.json'), 'utf8'));
const request = JSON.parse(readFileSync(0, 'utf8'));
const { Barretenberg, UltraHonkBackend, BackendType } = await load('@aztec/bb.js');
const api = await Barretenberg.new({ backend: BackendType.Wasm, crsPath: join(chain, 'crs') });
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
