// Offline browser regression. Run with VOICE_TEST_PLAYWRIGHT_MODULE pointing to
// playwright/index.mjs if Playwright isn't installed locally. No call or network.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {build} from 'esbuild';

const {chromium} = await import(process.env.VOICE_TEST_PLAYWRIGHT_MODULE ?? 'playwright');
const dir = resolve(import.meta.dirname, '../../lab/gpt-live-h5');
const ui = await build({
  stdin: {resolveDir: dir, loader: 'jsx', contents: `
    import {createRoot} from 'react-dom/client';
    import {Board} from './ui/board.jsx';
    const root = createRoot(document.querySelector('main'));
    const canvas = document.createElement('canvas');
    canvas.width = 400; canvas.height = 300;
    const photo = canvas.toDataURL();
    const gallery = id => ({t: 'list', look: 'gallery', id, items: ['甲', '乙', '丙'].map(h => ({id: id + h, h, img: h}))});
    const note = {id: 'note', t: 'sticky', text: '第一步 → 第二步 → 第三步'};
    let rev = 0;
    window.draw = double => root.render(<Board loadPhoto={() => photo} scene={{
      serial: double ? 2 : 1, rev: ++rev, focus: '', title: '三张图片',
      blocks: [gallery('a'), double ? gallery('b') : note],
    }} />);
  `},
  bundle: true, write: false, jsx: 'automatic', define: {'process.env.NODE_ENV': '"production"'},
});
const browser = await chromium.launch({executablePath: process.env.VOICE_TEST_CHROMIUM});
try {
  const page = await browser.newPage({viewport: {width: 1956, height: 1206}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.abort());
  await page.setContent('<main style="display:flex" data-board-grow="1.7"></main>');
  await page.addStyleTag({path: resolve(dir, 'styles.css')});
  await page.addScriptTag({content: ui.outputFiles[0].text});
  let wide;
  for (const [width, height, double, rows] of [[1548, 1110, false, 1], [666, 1110, false, 2], [1548, 1110, false, 1], [824, 1163, true, 1]]) {
    const result = await page.evaluate(async ({width, height, double}) => {
      const main = document.querySelector('main');
      main.style.width = width + 'px';
      main.style.height = height + 'px';
      // A normal call has two galleries here, without classroom enlargement.
      if (double) main.removeAttribute('data-board-grow');
      window.draw(double);
      const frame = () => new Promise(requestAnimationFrame);
      for (let i = 0; i < 20; i++) await frame();
      const states = new Set();
      let edits = 0;
      const observer = new MutationObserver(records => { edits += records.length; });
      for (const list of main.querySelectorAll('.board-gallery')) observer.observe(list, {childList: true});
      for (let i = 0; i < 50; i++) {
        if (i % 6 === 0) window.draw(double);
        await frame();
        const body = main.querySelector('.board-body');
        const counts = [...body.querySelectorAll('.board-gallery')].map(list => 1 + list.querySelectorAll('.board-gallery-break').length);
        states.add(JSON.stringify([body.style.zoom, counts]));
      }
      observer.disconnect();
      return {states: [...states], edits, images: main.querySelectorAll('.board-gallery img').length};
    }, {width, height, double});
    assert.equal(result.images, double ? 6 : 3);
    assert.equal(result.states.length, 1, JSON.stringify(result));
    assert.equal(result.edits, 0, 'no row breaks should be inserted or removed even between frames');
    const [zoom, counts] = JSON.parse(result.states[0]);
    assert.deepEqual(counts, double ? [rows, rows] : [rows]);
    if (double) assert.equal(zoom, '1', 'the initial two-row placeholders must not lock the page at a smaller size');
    if (width === 1548) {
      wide ??= zoom;
      assert.equal(zoom, wide, 'returning to the original panel restores the original zoom');
    }
    console.log(width, height, result);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
