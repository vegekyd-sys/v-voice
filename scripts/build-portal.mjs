import {build} from 'esbuild';
import {copyFile, mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const source = resolve(import.meta.dirname, '../cloud/portal');
export async function buildPortal(target) {
  await mkdir(target, {recursive: true});
  await copyFile(resolve(source,'../../lab/gpt-live-h5/web-feishu/agent-avatar.svg'),resolve(target,'agent-avatar.svg'));
  for (const name of ['index.html', 'wave.webp', 'brand.png', 'portal.css'])
    await copyFile(resolve(source, name), resolve(target, name));
  await build({
    entryPoints: [resolve(source, 'portal.jsx')],
    outfile: resolve(target, 'portal.js'),
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    minify: true,
    jsx: 'automatic',
    define: {'process.env.NODE_ENV': '"production"'},
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error('Specify a preview assets directory');
  await buildPortal(resolve(process.argv[2]));
}
