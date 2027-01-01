#!/usr/bin/env node
// Only copy a compiled portal + one server function into an empty staging
// directory. No git checkout, phone engine, .env file or admin CLI is uploaded.
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {tmpdir} from 'node:os';
import {isBuiltin} from 'node:module';
import {build} from 'esbuild';
import {buildPortal} from './build-portal.mjs';

if (!process.argv[2]) throw Error('Specify an isolated Vercel preview directory');
const dest = resolve(process.argv[2]);
await mkdir(dest, {recursive: true});
if ((await readdir(dest)).some((k) => !['.vercel', '.gitignore'].includes(k)))
  throw Error('Use a fresh preview directory');
const stage = await mkdtemp(join(tmpdir(), 'voice-web-'));
try {
  await buildPortal(stage);
  const files = {};
  for (const name of ['index.html', 'brand.png', 'wave.webp', 'portal.css', 'portal.js'])
    files[name] = (await readFile(join(stage, name))).toString('base64');
  const root = resolve(import.meta.dirname, '..');
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['cloud/hosted/vercel.mjs'],
    outfile: join(dest, 'api/entry.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    metafile: true,
    charset: 'utf8',
    banner: {
      js: "import {createRequire as requireForPortal} from 'node:module';const require=requireForPortal(import.meta.url);",
    },
    define: {VOICE_PORTAL_FILES: JSON.stringify(files)},
    plugins: [
      {
        name: 'no-customer-gallery',
        setup(b) {
          b.onLoad({filter: /\/trial-looks\.mjs$/}, () => ({
            contents:
              "export function trialLooks(value){if(value) throw Error('Local-only gallery');return null}",
          }));
        },
      },
    ],
  });
  if (
    Object.keys(result.metafile.inputs).some((k) => /lab\/|stripe\.mjs|ledger\.mjs|reactions\.mjs|cloud\/board\.mjs|cloud\/flash\.mjs/.test(k)) ||
    Object.values(result.metafile.outputs).some((x) => x.imports.some((i) => !isBuiltin(i.path)))
  )
    throw Error('Unexpected dependency in Voice preview');
  const config = {
    framework: null,
    regions: ['icn1'],
    functions: {'api/entry.mjs': {maxDuration: 20}},
    rewrites: [{source: '/(.*)', destination: '/api/entry?voicePath=$1'}],
  };
  await writeFile(join(dest, 'vercel.json'), JSON.stringify(config, null, 2) + '\n');
  await writeFile(
    join(dest, 'package.json'),
    JSON.stringify({name: 'voice-portal-preview', private: true, type: 'module', engines: {node: '24.x'}}) +
      '\n'
  );
  console.log('V Voice trial website, server-only assets, region icn1');
} finally {
  await rm(stage, {recursive: true, force: true});
}
