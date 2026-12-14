import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// The containing widget supplies its own publish root. Never rely on a remote
// script, a CDN, or a different widget's currently deployed version.
const here = dirname(fileURLToPath(import.meta.url));
const outdir = resolve(process.argv[2] || 'dist/matrix');
await mkdir(resolve(outdir,'pkg'), {recursive:true});
await build({
  absWorkingDir:here, entryPoints:['session.js'], outdir, bundle:true,
  splitting:true, format:'esm', target:'es2022', minify:true,
  legalComments:'external', define:{'process.env.NODE_ENV':'"production"'},
});
const wasm = fileURLToPath(new URL('./pkg/matrix_sdk_crypto_wasm_bg.wasm',import.meta.resolve('@matrix-org/matrix-sdk-crypto-wasm')));
await copyFile(wasm, resolve(outdir,'pkg/matrix_sdk_crypto_wasm_bg.wasm'));

