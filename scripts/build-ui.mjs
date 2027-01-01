#!/usr/bin/env node
// Builds the phone call UI (React + JSX) into one committed browser module.
// The server and release package ship ui-bundle.mjs as-is; production never
// runs a build, and tests/ui-bundle.test.mjs fails when the file is stale.
import {build} from 'esbuild';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
export const UI_BUNDLE = resolve(root, 'lab/gpt-live-h5/ui-bundle.mjs');

export async function buildUi(entry = resolve(root, 'lab/gpt-live-h5/ui/call-ui.jsx'), {plugins=[]}={}) {
  // The page asks for the renderer by its content's hash, so a browser may keep it (server.mjs serves it immutable).
  const three = createHash('sha256').update(await buildThree()).digest('hex');
  const result = await build({
    entryPoints: [entry], plugins,
    bundle: true, format: 'esm', platform: 'browser', target: ['safari15', 'chrome100'],
    jsx: 'automatic', minify: true, legalComments: 'eof', charset: 'utf8',
    define: {'process.env.NODE_ENV': '"production"', __BOARD_THREE_REV__: JSON.stringify(three)},
    write: false, logLevel: 'silent', absWorkingDir: root,
  });
  return result.outputFiles[0].contents;
}

// The lesson preview page (lesson.html): the same board component, its own small app around it.
export const LESSON_BUNDLE = resolve(root, 'lab/gpt-live-h5/lesson-bundle.mjs');
export const buildLessonUi = () => buildUi(resolve(root, 'lab/gpt-live-h5/ui/lesson-app.jsx'));
// The 3D model's renderer (board-three.mjs, with Three.js): a classic script of its own, fetched only
// when a model is on the board, so the call page itself stays as light as it was. Also in the iOS shell.
export const THREE_BUNDLE = resolve(root, 'lab/gpt-live-h5/board-three.js');
export async function buildThree() {
  const result = await build({
    entryPoints: [resolve(root, 'lab/gpt-live-h5/board-three.mjs')],
    bundle: true, format: 'iife', platform: 'browser', target: ['safari15', 'chrome100'],
    minify: true, legalComments: 'eof', charset: 'utf8', write: false, logLevel: 'silent', absWorkingDir: root,
  });
  return result.outputFiles[0].contents;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bytes = await buildUi();
  await writeFile(UI_BUNDLE, bytes);
  const lesson = await buildLessonUi();
  await writeFile(LESSON_BUNDLE, lesson);
  const three = await buildThree();
  await writeFile(THREE_BUNDLE, three);
  console.log(JSON.stringify({bundle: 'lab/gpt-live-h5/ui-bundle.mjs', bytes: bytes.length, lesson: lesson.length, three: three.length}));
}
