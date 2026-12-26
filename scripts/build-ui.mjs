#!/usr/bin/env node
// Builds the phone call UI (React + JSX) into one committed browser module.
// The server and release package ship ui-bundle.mjs as-is; production never
// runs a build, and tests/ui-bundle.test.mjs fails when the file is stale.
import {build} from 'esbuild';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
export const UI_BUNDLE = resolve(root, 'lab/gpt-live-h5/ui-bundle.mjs');

export async function buildUi(entry = resolve(root, 'lab/gpt-live-h5/ui/call-ui.jsx'), {plugins=[]}={}) {
  const result = await build({
    entryPoints: [entry], plugins,
    bundle: true, format: 'esm', platform: 'browser', target: ['safari15', 'chrome100'],
    jsx: 'automatic', minify: true, legalComments: 'eof', charset: 'utf8',
    define: {'process.env.NODE_ENV': '"production"'},
    write: false, logLevel: 'silent', absWorkingDir: root,
  });
  return result.outputFiles[0].contents;
}

// The lesson preview page (lesson.html): the same board component, its own small app around it.
export const LESSON_BUNDLE = resolve(root, 'lab/gpt-live-h5/lesson-bundle.mjs');
export const buildLessonUi = () => buildUi(resolve(root, 'lab/gpt-live-h5/ui/lesson-app.jsx'));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bytes = await buildUi();
  await writeFile(UI_BUNDLE, bytes);
  const lesson = await buildLessonUi();
  await writeFile(LESSON_BUNDLE, lesson);
  console.log(JSON.stringify({bundle: 'lab/gpt-live-h5/ui-bundle.mjs', bytes: bytes.length, lesson: lesson.length}));
}
