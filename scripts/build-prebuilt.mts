#!/usr/bin/env node
/**
 * @file scripts/build-prebuilt.mts
 * @description Delegates SemVer-Triplet computation & OCI manifest packing to
 * **awesome-os/buildchain**.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function resolveBuildchainDir(): string {
  const candidates = [
    process.env.AWESOME_BUILDCHAIN_DIR,
    join(root, '.buildchain'),
    join(root, '..', 'buildchain'),
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(join(c, 'buildchain', 'toolchain', 'index.mts'))) return resolve(c);
  }
  throw new Error('awesome-os/buildchain not found.');
}

const buildchainDir = resolveBuildchainDir();
const toolchain = await import(
  pathToFileURL(join(buildchainDir, 'buildchain', 'toolchain', 'index.mts')).href
);

const res = toolchain.syncAndPackPrebuilt({
  rootDir: root,
  repoSlug: 'awesome-os/capability-redirector',
  abiFiles: ['mirrors.json'],
  implFiles: ['src/index.mts', 'src/server.mts'],
  pack: args.includes('--pack'),
});

console.log(
  JSON.stringify({
    ok: true,
    version: res.triplet.version,
    tag: res.triplet.tag,
    triplet: { abi: res.triplet.abi, signature: res.triplet.signature, impl: res.triplet.impl },
    sha256: res.sha256,
    packed: res.packed,
  }),
);
