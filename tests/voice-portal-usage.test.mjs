import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {apiCost, apiRates, apiTariff} from '../cloud/api-prices.mjs';
import {models, prices} from '../cloud/catalog.mjs';

for (const area of ['admin', 'customer']) {
  test(area + ' uses the same units for independent receipts in the portal and CSV', async () => {
    const {outputFiles} = await build({
      absWorkingDir: import.meta.dirname,
      entryPoints: ['../cloud/portal/billing.jsx'],
      format: 'esm', bundle: true, write: false, jsx: 'automatic',
      define: {'document.documentElement.dataset': JSON.stringify({area}), 'process.env.NODE_ENV': '"production"'},
    });
    const {Breakdown, statementCsv} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
    const data = {trial: true, models, prices, markup: 2};
    const staff = area === 'admin';
    function receipt(kind, qty) {
      const cost = apiCost(qty);
      const rates = apiRates([kind]);
      const price = Object.fromEntries(Object.entries(rates).map(([k,v]) => [k, 2*v]));
      const detail = {
        qty, tariff: apiTariff, meter: 'delivered',
        ...(staff ? {cost, markup: 2, rates} : {estimate: 2*cost, price}),
      };
      return {kind, detail, delta: -2*cost, created: '2027-01-01 16:30:00', id: kind + '-test'};
    }
    const rows = [
      receipt('board', {flashInput: 14, flashCached: 200, flashOutput: 35}),
      receipt('summary', {flashPeakInput: 10, flashPeakCached: 50, flashPeakOutput: 7}),
      receipt('deepseek-images', {imageSearch: 1}),
      {...receipt('deepseek-images', {imageSearch: 1}), kind: 'future-service'},
    ];
    const markup = rows.map(row => renderToStaticMarkup(createElement(Breakdown, {data, row})));
    assert.match(markup[0], /200 tokens/);
    assert.match(markup[1], /50 tokens/);
    assert.match(markup[2], /图片检索.*1 次/);
    assert.match(markup[3], /请刷新页面/);
    assert.doesNotMatch(markup.join(''), /NaN|语音合成失败|Infinity/);
    const pages = [];
    const csv = await statementCsv(data, {}, 'test', async (route, {tenant, before}) => {
      assert.equal(route, 'statement');
      assert.equal(tenant, 'test');
      pages.push(before);
      return before ? {entries: rows.slice(2)} : {entries: rows.slice(0,2), next: 2};
    });
    const text = await csv.text();
    assert.deepEqual(pages, [undefined, 2]);
    assert.match(text, /实时讲解 · DeepSeek Flash","249 tokens"/);
    assert.match(text, /通话总结 · DeepSeek Flash","67 tokens"/);
    assert.match(text, /讲解搜图 · DeepSeek","1 次","-0.149282"/);
    assert.match(text, /future-service","请刷新页面/);
    assert.doesNotMatch(text, /NaN|Infinity/);
    assert.equal(text.includes('成本 (积分)'), staff);
    assert.equal(text.includes('"0.074641"'), staff);
  });
}
