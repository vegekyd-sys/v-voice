import assert from 'node:assert/strict';
import test from 'node:test';
import {createPhotoFinder, pagePicture, publicHttps, sharePicture} from './board-photo.mjs';

const json = value => ({ok: true, status: 200, json: async () => value});
const big = (size = 5000) => new Uint8Array(size).buffer;
let serial = 0;
// A different file each time, as different pictures are.
const distinct = () => { const bytes = new Uint8Array(30000); new DataView(bytes.buffer).setUint32(0, ++serial); return bytes.buffer; };
const image = (bytes = big(), type = 'image/jpeg') => ({ok: true, status: 200, headers: new Headers({'content-type': type}), arrayBuffer: async () => bytes});
const html = text => ({ok: true, status: 200, headers: new Headers({'content-type': 'text/html; charset=utf-8'}), text: async () => text});
const pages = (...list) => ({query: {pages: Object.fromEntries(list.map((page, index) => [index, page]))}});
const thumb = 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a.jpg/480px-a.jpg';
const lookup = async host => host.includes('intranet') ? [{address: '10.0.0.8'}] : [{address: '93.184.216.34'}];

test('the lead picture of the Wikipedia article is used and cached', async () => {
  const calls = [];
  const finder = createPhotoFinder({lookup, fetchImpl: async (url, init) => {
    calls.push({url, agent: init.headers['user-agent']});
    return url.includes('api.php') ? json(pages({title: '艾菲尔铁塔', thumbnail: {source: thumb}})) : image();
  }});
  const found = await finder.find('  埃菲尔  铁塔 ');
  assert.deepEqual([found.title, found.type, found.source, found.bytes.length], ['艾菲尔铁塔', 'image/jpeg', '维基百科', 5000]);
  assert.equal(calls[1].url, thumb);
  assert.match(calls[0].agent, /^VVoiceBoard\/[\d.]+ \(https:\/\//u);
  await Promise.all([finder.find('埃菲尔 铁塔'), finder.find('埃菲尔 铁塔')]);
  assert.equal(calls.length, 2, 'later lookups are served from memory');
});

test('Wikipedia is asked for the article with exactly that name, not for search guesses', async () => {
  const asked = [];
  const finder = createPhotoFinder({lookup, languages: ['zh'], fetchImpl: async url => { asked.push(url); return json(pages({title: '小火龍'})); }});
  assert.equal(await finder.find('小火龙'), null);
  assert.match(asked[0], /[?&]titles=%E5%B0%8F%E7%81%AB%E9%BE%99&redirects=1&converttitles=1/u);
  assert.equal(asked[0].includes('generator=search'), false);
});

test('when Wikipedia has no picture, the share picture of a page V\'s search found is used', async () => {
  const fetched = [], seen = [];
  const finder = createPhotoFinder({lookup, languages: ['zh'], observe: event => seen.push(event),
    search: async query => ({ok: true, output: {details: {results: [{title: '内网', url: 'https://wiki.intranet.example/p'}, {title: '没有配图', url: 'https://plain.example/p'}, {title: '皮卡丘 - 百科', url: 'https://wiki.example/pikachu?x=1'}, {title: 'http', url: 'http://insecure.example/p'}], query}}}),
    fetchImpl: async (url, init) => {
      fetched.push(url);
      assert.equal(init.credentials, 'omit');
      if (url.includes('api.php')) return json(pages({title: '皮卡丘', index: 1}));
      if (url === 'https://plain.example/p') return html('<html><head><title>皮卡丘 - 官网</title><meta property="og:image" content="/static/logo.png"></head></html>');
      if (url === 'https://wiki.example/pikachu?x=1') return html('<html><head><title>图鉴</title><meta property="og:image" content="/ogp.png"></head><body><img alt="站点" src="/banner.png"><img alt="皮卡丘" width="32" src="/tiny.png"><img alt="025 皮卡丘" data-src="/images/025.png?v=2&amp;w=600" src="data:image/gif;base64,AA"></body></html>');
      if (url === 'https://wiki.example/images/025.png?v=2&w=600') return image(big(20000), 'image/png');
      throw Error('unexpected ' + url);
    }});
  const found = await finder.find('皮卡丘');
  assert.deepEqual([found.source, found.type, found.bytes.length], ['wiki.example', 'image/png', 20000]);
  assert.equal(fetched.some(url => url.includes('intranet') || url.startsWith('http://')), false, 'private and plain-http pages are never fetched');
  assert.deepEqual([seen[0].type, seen[0].query, seen[0].found, seen[0].source], ['board.photo', '皮卡丘', true, 'wiki.example']);
});

test('icons, wrong types and oversized files are not pictures; failures are retried', async () => {
  const refuse = async picture => createPhotoFinder({lookup, languages: ['zh'], fetchImpl: async url => url.includes('api.php') ? json(pages({title: 'x', index: 1, thumbnail: {source: thumb}})) : picture}).find('x');
  assert.equal(await refuse(image(big(900))), null, 'an icon');
  assert.equal(await refuse(image(big(), 'image/svg+xml')), null);
  assert.equal(await refuse(image(big(2000000))), null);
  assert.equal(await createPhotoFinder().find('   '), null);
  let fail = true, calls = 0;
  const finder = createPhotoFinder({lookup, languages: ['zh'], fetchImpl: async url => { calls++; if (fail) throw Error('offline'); return url.includes('api.php') ? json(pages({title: 'x', index: 1, thumbnail: {source: thumb}})) : image(); }});
  assert.equal(await finder.find('x'), null);
  fail = false;
  assert.equal((await finder.find('x')).title, 'x');
  assert.equal(calls, 3);
});

test('only public https addresses are fetched; share pictures are read from either attribute order', async () => {
  for (const bad of ['http://example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://localhost/a', 'https://printer.local/a', 'https://user:pw@example.com/a', 'https://example.com:8443/a', 'https://db.intranet.example/a', 'not a url'])
    assert.equal(await publicHttps(bad, {lookup}), null, bad);
  assert.equal((await publicHttps('https://example.com/a?b=1', {lookup})).href, 'https://example.com/a?b=1');
  assert.equal(sharePicture('<meta property="og:image" content="https://cdn.example/p.jpg">', 'https://a.example/x'), 'https://cdn.example/p.jpg');
  assert.equal(sharePicture("<meta name='twitter:image' content='//cdn.example/p.webp'>", 'https://a.example/x'), 'https://cdn.example/p.webp');
  assert.equal(sharePicture('<meta property="og:image" content="/site-logo.png">', 'https://a.example/x'), '');
  assert.equal(sharePicture('<p>no meta</p>', 'https://a.example/x'), '');
});

test('a page that fails after another page already gave the picture is not an unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const finder = createPhotoFinder({lookup, languages: ['zh'],
    search: async () => ({results: [{url: 'https://good.example/a'}, {url: 'https://slow-forbidden.example/b'}]}),
    fetchImpl: async url => {
      if (url.includes('api.php')) return json(pages({title: 'x', index: 1}));
      if (url === 'https://good.example/a') return html('<img alt="x" src="https://good.example/p.jpg">');
      if (url === 'https://good.example/p.jpg') return image(big(9000));
      await new Promise(resolve => setTimeout(resolve, 20));
      return {ok: false, status: 403};
    }});
  assert.equal((await finder.find('x')).source, 'good.example');
  await new Promise(resolve => setTimeout(resolve, 60));
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
});

test('a page gives the image it labels with the name; its share picture only when the page is about the thing', () => {
  const base = 'https://dex.example/p/25';
  assert.equal(pagePicture('<title>图鉴</title><meta property="og:image" content="/ogp.png"><img alt="皮卡丘" src="/art/025.png">', base, '皮卡丘'), 'https://dex.example/art/025.png');
  assert.equal(pagePicture('<title>图鉴</title><meta property="og:image" content="/ogp.png"><img alt="杰尼龟" src="/art/007.png">', base, '皮卡丘'), '', 'a site picture on a page not about it');
  assert.equal(pagePicture('<title>皮卡丘 - 百科</title><meta property="og:image" content="/art/hero.jpg">', base, '皮卡丘'), 'https://dex.example/art/hero.jpg');
  assert.equal(pagePicture('<img alt="皮卡丘图标" src="/icons/pikachu-icon.png"><img title="皮卡丘（官方绘图）" src="//cdn.example/p.png">', base, '皮卡丘'), 'https://cdn.example/p.png');
});

test('the same file for two different things is not a picture of either', async () => {
  const finder = createPhotoFinder({lookup, languages: [], search: async query => ({results: [{url: 'https://portal.example/' + encodeURIComponent(query)}]}),
    fetchImpl: async url => url.endsWith('.png') ? image(big(30000), 'image/png') : html(`<title>${decodeURIComponent(url.split('/').pop())}</title><meta property="og:image" content="/ogp/share.png">`)});
  assert.equal((await finder.find('皮卡丘')).source, 'portal.example');
  assert.equal(await finder.find('妙蛙种子'), null);
});

test('with an image-search key the titled result is used, one request at a time', async () => {
  const calls = [], waits = [];
  let time = 0;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', now: () => time, wait: async ms => { waits.push(ms); time += ms; },
    fetchImpl: async (url, init) => {
      calls.push(url);
      if (url.startsWith('https://api.search.brave.com/')) {
        assert.equal(init.headers['x-subscription-token'], 'test-key');
        return json({results: [{title: '宝可梦大全', thumbnail: {src: 'https://imgs.search.brave.com/all'}}, {title: '杰尼龟 官方画像', thumbnail: {src: 'https://imgs.search.brave.com/squirtle'}}, {title: '别处', thumbnail: {src: 'https://evil.example/x'}}]});
      }
      return image(distinct(), 'image/png');
    }});
  const [a, b] = await Promise.all([finder.find('杰尼龟'), finder.find('小火龙')]);
  assert.deepEqual([a.source, a.title, b.source], ['Brave 图片搜索', '杰尼龟 官方画像', 'Brave 图片搜索']);
  assert(calls.includes('https://imgs.search.brave.com/squirtle'));
  assert.deepEqual(waits, [1100], 'the second lookup waited its turn');
  assert.equal(calls.some(url => url.includes('wikipedia') || url.includes('evil')), false);
});

test('a page of pictures: with a queue for the image search the encyclopedia is asked first, and waiting a turn is not timed', async () => {
  // Real timers: the queue is 30 ms a turn and the limit 50 ms, so the last of six waits three limits.
  const asked = [];
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 30, timeoutMs: 50,
    fetchImpl: async (url, init) => {
      if (init?.signal?.aborted) throw Error('aborted');
      if (url.includes('wikipedia.org')) { const title = decodeURIComponent(/titles=([^&]+)/u.exec(url)[1]); asked.push('wiki ' + title); return json(title === '急冻鸟' ? {query: {pages: {1: {title, thumbnail: {source: 'https://upload.wikimedia.org/a.png'}}}}} : {query: {pages: {}}}); }
      if (url.startsWith('https://api.search.brave.com/')) { asked.push('search ' + decodeURIComponent(/q=([^&]+)/u.exec(url)[1])); return json({results: [{title: 'x', thumbnail: {src: 'https://imgs.search.brave.com/x'}}]}); }
      return image(distinct(), 'image/png');
    }});
  const names = ['皮卡丘', '杰尼龟', '急冻鸟', '闪电鸟', '火焰鸟', '超梦'];
  const found = await Promise.all(names.map(name => finder.find(name)));
  assert.deepEqual(found.map(item => item?.source), ['Brave 图片搜索', 'Brave 图片搜索', '维基百科', 'Brave 图片搜索', 'Brave 图片搜索', 'Brave 图片搜索'], 'none timed out in the queue');
  assert.equal(asked.includes('search 急冻鸟'), false, 'the one the encyclopedia had never took a turn');
  assert.equal(asked.includes('wiki 皮卡丘'), false, 'with no queue the image search is asked directly');
});

test('the same file offered for two different things is a site picture: neither keeps it', async () => {
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [],
    fetchImpl: async url => url.startsWith('https://api.search.brave.com/') ? json({results: [{title: 'Pokemon', thumbnail: {src: 'https://imgs.search.brave.com/logo'}}]}) : image(big(30000), 'image/png')});
  assert.ok(await finder.find('帕路奇亚'), 'alone, it is taken for a picture of the thing');
  assert.equal(await finder.find('快龙'), null, 'the second thing with the very same file gets nothing');
  assert.equal(await finder.find('帕路奇亚'), null, 'and the first does not keep it');
});

test('a picture found once is kept on disk and served without asking anyone again', async t => {
  const {mkdtemp, rm, readdir} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'board-photos-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  let asked = 0;
  const make = () => createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, directory,
    fetchImpl: async url => { asked++; return url.startsWith('https://api.search.brave.com/') ? json({results: [{title: '小火龙', thumbnail: {src: 'https://imgs.search.brave.com/c'}}]}) : image(distinct(), 'image/png'); }});
  const finder = make(), first = await finder.find('小火龙');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await readdir(directory), [], 'nothing is kept on disk before it has been looked at');
  assert.equal(await finder.confirm('小火龙'), true);
  for (let tries = 0; tries < 50 && (await readdir(directory)).filter(name => !name.startsWith('judged')).length < 2; tries++) await new Promise(resolve => setTimeout(resolve, 5));
  const before = asked, seen = [];
  const again = await createPhotoFinder({lookup, directory, observe: event => seen.push(event), fetchImpl: async () => { asked++; throw Error('offline'); }}).find('小火龙');
  assert.deepEqual([Buffer.compare(Buffer.from(first.bytes), again.bytes), again.type, again.source, asked - before, seen[0].kept], [0, 'image/png', 'Brave 图片搜索', 0, true]);
  assert.equal(await createPhotoFinder({lookup, directory, languages: [], fetchImpl: async () => { throw Error('offline'); }}).find('杰尼龟'), null);
});

test('image-search results are ranked: titled with the name, from a reference, not stock art or a how-to-draw', async () => {
  const {rankPicture} = await import('./board-photo.mjs');
  const result = (title, source, extra = {}) => ({title, source, confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/x', width: 400, height: 400}, properties: {url: 'https://example.com/a.png'}, ...extra});
  const order = (query, items) => items.map(item => [item.title + '@' + item.source, rankPicture(item, query)]).sort((a, b) => b[1] - a[1]).map(([name]) => name);
  assert.deepEqual(order('小火龙', [result('怎样画简笔画——小火龙', 'jingyan.baidu.com'), result('小火龙', 'kuaipng.com'), result('小火龙的官方画像', 'pokemongjd.com'), result('小火龙', 'baike.baidu.com')]),
    ['小火龙@baike.baidu.com', '小火龙的官方画像@pokemongjd.com', '小火龙@kuaipng.com', '怎样画简笔画——小火龙@jingyan.baidu.com']);
  assert.ok(rankPicture(result('怎样画简笔画——小火龙', 'jingyan.baidu.com'), '小火龙') <= 1);
  assert.ok(rankPicture(result('快龙（超级进化）', 'pokedex.wiki'), '快龙') < rankPicture(result('快龙 雄性', 'pokedex.wiki'), '快龙'));
  assert.ok(rankPicture(result('2025 Tesla Model 3', 'cars.com'), '特斯拉 Model 3') > rankPicture(result('Tesla logo', 'cars.com'), '特斯拉 Model 3'), 'every word of the query counts');
  assert.ok(rankPicture(result('电车', 'pixabay.com', {thumbnail: {src: 'https://imgs.search.brave.com/x', width: 500, height: 120}}), '电车') < rankPicture(result('电车', 'baike.baidu.com'), '电车'));
});

test('"no picture" is settled; an image search that refused or failed is not, so it can be asked again', async () => {
  let refuse = true;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], wait: async () => {},
    fetchImpl: async url => url.startsWith('https://api.search.brave.com/') ? (refuse ? {ok: false, status: 429} : json({results: []})) : image()});
  assert.equal(await finder.find('梦幻 剧场版'), null);
  assert.equal(finder.settled('梦幻 剧场版'), false, 'refused twice (429): not an answer');
  refuse = false;
  assert.equal(await finder.find('梦幻 剧场版'), null, 'asked again');
  assert.equal(finder.settled('梦幻 剧场版'), true, 'nothing found: an answer');
  assert.equal(finder.settled('从没问过'), false);
});

test('a request the image search refused (429) is asked again through the queue, never beside another request', async () => {
  const sent = [];
  let time = 0, refusals = 2;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', languages: [], now: () => time, wait: async ms => { time += ms; },
    fetchImpl: async url => {
      if (!url.startsWith('https://api.search.brave.com/')) return image(distinct(), 'image/png');
      const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
      sent.push([query, time]);
      if (query === '梦幻 剧场版' && refusals-- > 0) return {ok: false, status: 429};
      return json({results: [{title: query, thumbnail: {src: 'https://imgs.search.brave.com/' + encodeURIComponent(query)}}]});
    }});
  const found = await Promise.all(['梦幻 剧场版', '超梦 剧场版', '梦幻 超梦 对峙'].map(query => finder.find(query)));
  assert.ok(found.every(Boolean), 'all three found, the refused one on its third try');
  assert.equal(sent.filter(([query]) => query === '梦幻 剧场版').length, 3);
  const times = sent.map(([, at]) => at);
  assert.ok(times.every((at, index) => index === 0 || at - times[index - 1] >= 1100), `one request a gap apart: ${times}`);
  assert.ok(times.at(-1) - times.at(-2) >= 2200, 'slower after a refusal');
});

test('what the search asks for is not held against a title: a poster for "…海报", fan art for "…同人图"', async () => {
  const {rankPicture} = await import('./board-photo.mjs');
  const result = title => ({title, source: 'example.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/x', width: 400, height: 400}});
  assert.ok(rankPicture(result('GTA6 杰森 海报'), 'GTA6 杰森 海报') > rankPicture(result('GTA6 杰森 海报'), 'GTA6 杰森'));
  assert.ok(rankPicture(result('梦幻 超梦 同人图'), '梦幻 超梦 同人图') > 0);
  assert.ok(rankPicture(result('超级超梦X Mega'), '超级超梦X mega') > rankPicture(result('超级超梦X Mega'), '超梦'), 'case aside');
  assert.ok(rankPicture(result('神奇宝贝：可以mega进化的神兽'), '超梦 Mega进化 立绘') <= 0, 'a Chinese title that does not name the thing');
  assert.ok(rankPicture(result('全国图鉴截图'), '超梦 宝可梦 全身 图鉴') <= 0);
  assert.ok(rankPicture(result('航海王1199話，喬巴覺醒森林之神形態'), '航海王1199话 全图漫画') > 0, 'traditional characters and a chapter number aside');
  assert.ok(rankPicture(result('Pokemon GO超夢'), '超梦 尾巴') > rankPicture(result('全国图鉴截图'), '超梦 尾巴'), '超夢 is 超梦');
  assert.ok(rankPicture({...result('Mega Beedrill'), confidence: 'high'}, '超梦 Mega进化 立绘') <= 0, 'an English title that cannot be told to be about a Chinese name');
  assert.ok(rankPicture({...result('Mewtwo'), source: 'pokemon.com'}, '超梦 立绘') > 0, 'from a reference it still counts');
  assert.ok(rankPicture(result('Jason and Lucia GTA 6'), 'GTA6 杰森 露西娅') > 0, 'an English title for a Chinese search is not held to it');
});

test('an image search: a good result low in the list is fetched; one with nothing for it is not; with nothing found, a plainer search', async () => {
  const {plainerSearches} = await import('./board-photo.mjs');
  assert.deepEqual(plainerSearches('GTA6 预告片 露西娅 杰森 同框 截图'), ['GTA6 预告片 露西娅 杰森', 'GTA6 预告片 露西娅']);
  assert.deepEqual(plainerSearches('GTA6 Jason Lucia fan art'), ['GTA6 Jason Lucia', 'GTA6 Jason']);
  assert.deepEqual(plainerSearches('宝可梦 图鉴'), [], 'a word that only contains a kind-of-picture character is kept');
  assert.deepEqual(plainerSearches('埃菲尔铁塔'), []);
  const searched = [];
  const answers = {
    // (the 11/20 GTA6 lookups, reduced) four results, the only one counted for is fourth
    'GTA6 杰森 官方宣传图 海报': [{title: '游民星空', source: 'gamersky.com', confidence: 'medium'}, {title: '游民星空', source: 'gamersky.com', confidence: 'medium'}, {title: 'etsy banner', source: 'etsy.com', confidence: 'medium', properties: {url: 'https://etsy.com/banner.png'}}, {title: 'Official character key art GTA6 杰森', source: 'rockstarintel.com', confidence: 'medium', id: 'jason'}],
    // a title with nothing for it (a site's name): not taken, and the search is not plainer
    'GTA6 雷奥尼达州': [{title: '游侠网22', source: 'ali213.net', confidence: 'medium', id: 'site'}],
    // a guide's data table, for a search that did not ask for one
    '超梦 Mega进化 立绘': [{title: '口袋妖怪Mega超梦X配招 性格及对战玩法', source: 'gamersky.com', confidence: 'high', id: 'guide'}],
    // too specific: nothing at all, until plainer
    'GTA6 预告片 露西娅 杰森 同框 截图': [], 'GTA6 预告片 露西娅 杰森': [{title: '杰森与露西娅', source: 'gta6news.net', confidence: 'high', id: 'pair'}],
  };
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], wait: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://api.search.brave.com/')) {
        const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
        searched.push(query);
        return json({results: (answers[query] ?? []).map((item, index) => ({thumbnail: {src: `https://imgs.search.brave.com/${item.id ?? 'n' + index}`, width: 500, height: 500}, ...item}))});
      }
      return image(distinct(), 'image/png');
    }});
  assert.equal((await finder.find('GTA6 杰森 官方宣传图 海报'))?.title, 'Official character key art GTA6 杰森');
  assert.equal(await finder.find('GTA6 雷奥尼达州'), null);
  assert.equal(await finder.find('超梦 Mega进化 立绘'), null);
  assert.equal((await finder.find('GTA6 预告片 露西娅 杰森 同框 截图'))?.title, '杰森与露西娅');
  assert.deepEqual(searched, ['GTA6 杰森 官方宣传图 海报', 'GTA6 雷奥尼达州', '超梦 Mega进化 立绘', '超梦 Mega进化', 'GTA6 预告片 露西娅 杰森 同框 截图', 'GTA6 预告片 露西娅 杰森']);
});

test('an encyclopedia article a name redirects to that is about something else is not its picture', async () => {
  const finder = createPhotoFinder({lookup, languages: ['zh'],
    fetchImpl: async url => {
      if (url.includes('wikipedia.org')) {
        const title = decodeURIComponent(/titles=([^&]+)/u.exec(url)[1]);
        const to = {凯路迪欧: '第五世代寶可夢列表', 超梦: '超夢'}[title] ?? title;
        return json({query: {pages: {1: {title: to, thumbnail: {source: `https://upload.wikimedia.org/${encodeURIComponent(to)}.png`}}}}});
      }
      return image(distinct(), 'image/png');
    }});
  assert.equal(await finder.find('凯路迪欧'), null, 'a list of a whole generation, with the franchise logo');
  assert.equal((await finder.find('超梦'))?.title, '超夢', 'traditional characters: the same article');
});

test('when none of the three best results can be fetched, the next three are tried', async () => {
  const fetched = [];
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], wait: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://api.search.brave.com/')) return json({results: [1, 2, 3, 4, 5].map(n => ({title: '轰鸣月', source: 'site' + n + '.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/' + n, width: 500, height: 500}}))});
      fetched.push(url);
      return url.endsWith('/4') ? image(distinct(), 'image/png') : {ok: false, status: 404, headers: new Headers({'content-type': 'text/plain'})};
    }});
  assert.equal((await finder.find('轰鸣月'))?.source, 'Brave 图片搜索');
  assert.deepEqual(fetched.map(url => url.slice(-1)).slice(0, 4), ['1', '2', '3', '4']);
});

test('the next image search waits for the answer to the one before, not only for the gap after it was sent', async () => {
  const sent = [];
  let time = 0;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', languages: [], now: () => time, wait: async ms => { time += ms; },
    fetchImpl: async url => {
      if (!url.startsWith('https://api.search.brave.com/')) return image(distinct(), 'image/png');
      sent.push(time);
      if (sent.length === 1) time += 1000; // a new connection: the first answer takes a second
      const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
      return json({results: [{title: query, thumbnail: {src: 'https://imgs.search.brave.com/' + encodeURIComponent(query)}}]});
    }});
  await Promise.all(['甲 乙', '丙 丁'].map(query => finder.find(query)));
  assert.ok(sent[1] - sent[0] >= 1000 + 300, `sent at ${sent}`);
});

test('a small picture is taken over a large one that arrived a moment before it', async () => {
  const big = new Uint8Array(900 * 1024), small = new Uint8Array(40 * 1024);
  new DataView(big.buffer).setUint32(0, 7); new DataView(small.buffer).setUint32(0, 9);
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], maxBytes: 2000000,
    fetchImpl: async url => {
      if (url.startsWith('https://api.search.brave.com/')) return json({results: [{title: '黄金树', source: 'example.com', thumbnail: {src: 'https://imgs.search.brave.com/thumb'}, properties: {url: 'https://example.com/original.png'}}]});
      if (url.includes('original')) return image(big.buffer, 'image/png');
      await new Promise(resolve => setTimeout(resolve, 60));
      return image(small.buffer, 'image/png');
    }});
  const found = await finder.find('黄金树');
  assert.equal(found.bytes.length, small.length, 'the thumbnail, though the original came first');
});

test('a refused search takes the next turn, so pictures come in the order they were asked for', async () => {
  const sent = [];
  let time = 0, refused = false;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', languages: [], now: () => time, wait: async ms => { time += ms; },
    fetchImpl: async url => {
      if (!url.startsWith('https://api.search.brave.com/')) return image(distinct(), 'image/png');
      const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
      sent.push(query);
      if (query === '乙 二' && !refused) { refused = true; return {ok: false, status: 429}; }
      return json({results: [{title: query, thumbnail: {src: 'https://imgs.search.brave.com/' + encodeURIComponent(query)}}]});
    }});
  await Promise.all(['甲 一', '乙 二', '丙 三', '丁 四'].map(query => finder.find(query)));
  assert.deepEqual(sent, ['甲 一', '乙 二', '乙 二', '丙 三', '丁 四']);
});

test('a file that does not arrive in time gives way to the next results', async () => {
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], pictureTimeoutMs: 50,
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://api.search.brave.com/')) return json({results: [1, 2, 3, 4].map(n => ({title: '拉妮', source: 'site' + n + '.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/' + n}}))});
      if (!url.endsWith('/4')) return new Promise((resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Error('aborted')), {once: true}));
      return image(distinct(), 'image/png');
    }});
  const started = Date.now();
  assert.ok(await finder.find('拉妮'));
  assert.ok(Date.now() - started < 1000, 'the hanging three were given up after their time');
});

test('on a plan of many searches a second (as its answers say), a page\'s searches go at once', async () => {
  const sent = [];
  let time = 0;
  const answer = query => ({...json({results: [{title: query, thumbnail: {src: 'https://imgs.search.brave.com/' + encodeURIComponent(query)}}]}), headers: new Headers({'x-ratelimit-limit': '50, 0'})});
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', languages: [], now: () => time, wait: async ms => { time += ms; },
    fetchImpl: async url => {
      if (!url.startsWith('https://api.search.brave.com/')) return image(distinct(), 'image/png');
      const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
      sent.push([query, time]);
      return answer(query);
    }});
  assert.ok(await finder.find('甲 一'), 'the first answer tells the rate');
  const before = time;
  await Promise.all(['乙 二', '丙 三', '丁 四', '戊 五'].map(query => finder.find(query)));
  assert.deepEqual(sent.slice(1).map(([, at]) => at), [before, before, before, before], 'no queue');
});

test('a page asked before the rate is known: once the first answer tells it, the rest go at once', async () => {
  const sent = [];
  let time = 0;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', languages: [], now: () => time, wait: async ms => { time += ms; },
    fetchImpl: async url => {
      if (!url.startsWith('https://api.search.brave.com/')) return image(distinct(), 'image/png');
      const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
      sent.push(time);
      if (sent.length === 1) time += 600;
      return {...json({results: [{title: query, thumbnail: {src: 'https://imgs.search.brave.com/' + encodeURIComponent(query)}}]}), headers: new Headers({'x-ratelimit-limit': '50, 0'})};
    }});
  await Promise.all(['甲 一', '乙 二', '丙 三', '丁 四', '戊 五', '己 六'].map(query => finder.find(query)));
  assert.ok(sent.slice(1).every(at => at <= 600 + 300), `sent at ${sent}`);
});

test('photo requests count only distinct successful pictures and keep prior photos out of a new batch',async()=>{
 const {photoCount,createPhotoGallery}=await import('./board-photo.mjs');
 assert.equal(photoCount('再找3张其他的巴黎图片'),3);
 assert.equal(photoCount('讲讲这些图片的拍摄技巧'),0);
 const pages=[],subjects=['one','missing','another','duplicate','extra','last','next','third'];
 let batch=0;
 const make=createPhotoGallery({complete:async function*(){
   yield JSON.stringify({title:'巴黎',subjects:(batch++?['one','last','next','third']:subjects).map(name=>({name,query:name}))});
 },find:async query=>query==='missing'?null:{bytes:Buffer.from(query==='duplicate'?'one':query)},director:{gallery:(_id,_title,items)=>pages.push(items.map(x=>x.name))}});
 await make({owner:'me',ask:'找三张巴黎图片'});await make({owner:'me',ask:'再找三张其他的巴黎图片'});
 assert.deepEqual(pages,[['one','another','extra'],['last','next','third']]);
});

test('a picture another thing already has gives way to the next result, not to "no picture"', async () => {
  // Two views of one city: the best result for the river is the very file the tower already has.
  const shared = distinct(), own = distinct();
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], wait: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://api.search.brave.com/')) {
        const q = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
        // (The three best are copies of the tower's picture on three sites; the river's own comes fourth.)
        return json({results: q.startsWith('珠江')
          ? [...[1, 2, 3].map(n => ({title: '珠江夜景 广州塔', source: `copy${n}.wikipedia.org`, confidence: 'high', thumbnail: {src: `https://imgs.search.brave.com/shared${n}`, width: 500, height: 330}})), {title: '珠江夜景', source: 'b.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/own', width: 500, height: 330}}]
          : [{title: '广州塔夜景', source: 'a.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/shared', width: 500, height: 330}}]});
      }
      return image(/\/shared\d?$/u.test(url) ? shared : own);
    }});
  assert.ok(await finder.find('广州塔 夜景'));
  const river = await finder.find('珠江 夜景');
  assert.equal(river?.title, '珠江夜景', 'the river gets its own picture');
});

test('files that do not arrive are "not just now", never "no picture": the page may ask again', async () => {
  const events = [];
  let hang = true;
  const finder = createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], pictureTimeoutMs: 30, observe: event => events.push(event),
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://api.search.brave.com/')) return json({results: [{title: '珠江夜景', source: 'a.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/1', width: 500, height: 330}}]});
      if (hang) return new Promise((resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Error('aborted')), {once: true}));
      return image(distinct());
    }});
  assert.equal(await finder.find('珠江 夜景'), null);
  assert.equal(finder.settled('珠江 夜景'), false, 'not kept as an answer');
  assert.deepEqual(events.map(({why, settled}) => ({why, settled})), [{why: 'unreachable', settled: false}]);
  hang = false;
  assert.ok(await finder.find('珠江 夜景'), 'asked again, it is found');
});

test('a server that answers 5xx is unreachable; one that refuses (403) is an answer; every "none" says why', async () => {
  const events = [];
  const finder = status => createPhotoFinder({lookup, braveKey: 'test-key', braveGapMs: 0, languages: [], observe: event => events.push(event),
    fetchImpl: async url => url.startsWith('https://api.search.brave.com/')
      ? json({results: url.includes('nothing') ? [] : [{title: 'x', source: 'a.com', confidence: 'high', thumbnail: {src: 'https://imgs.search.brave.com/1', width: 500, height: 330}}]})
      : {ok: false, status, headers: new Headers({'content-type': 'text/plain'})}});
  const busy = finder(504), refused = finder(403), empty = finder(200);
  await busy.find('x'); await refused.find('x'); await empty.find('nothing');
  assert.equal(busy.settled('x'), false);
  assert.equal(refused.settled('x'), true);
  assert.deepEqual(events.map(({why, settled}) => [why, settled]), [['unreachable', false], ['no-file', true], ['no-results', true]]);
});

test('looking up a catalogue number does not ask for photos',async()=>{
  const {photoCount}=await import('./board-photo.mjs');
  assert.equal(photoCount('请实际搜索一下官网，凯路迪欧的全国图鉴编号是多少？'),0);
  assert.equal(photoCount('找两张盖欧卡图鉴插图'),2);
});

// (Fictional names and sites throughout.)
const search = answers => async url => {
  if (url.startsWith('https://api.search.brave.com/')) {
    const query = decodeURIComponent(/q=([^&]+)/u.exec(url)[1]);
    return json({results: (answers[query] ?? []).map(item => ({confidence: 'high', thumbnail: {src: `https://imgs.search.brave.com/${item.id}`, width: 500, height: 500}, properties: {url: `https://${item.site}/${item.id}.png`}, url: `https://${item.site}/page/${item.id}`, source: item.site, ...item}))});
  }
  // Each address is its own picture, the same bytes every time it is asked for.
  const bytes = new Uint8Array(30000); bytes.set(Buffer.from(url).subarray(0, 200));
  return image(bytes.buffer, 'image/png');
};

// Wait for the background writer, checking each snapshot a new call could read.
async function savedDecisions(path, complete) {
  const {readFile} = await import('node:fs/promises');
  for (let i = 0; i < 200; i++) {
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (complete(saved)) return saved;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(done => setTimeout(done, 5));
  }
  assert.fail('the latest picture decisions were not saved');
}

test('a picture found to be the wrong thing is dropped and never chosen for that name again: the next result is found instead', async () => {
  const {mkdtemp, rm, readdir} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'board-photos-'));
  const seen = [];
  const answers = {'绒绒兔 宝可梦': [{title: '绒绒兔 宝可梦 对战图鉴', site: 'games.example', id: 'table'}, {title: '绒绒兔', site: 'dex.example', id: 'art'}]};
  const make = () => createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {}, directory, observe: event => seen.push(event), fetchImpl: search(answers)});
  const finder = make();
  const first = await finder.find('绒绒兔 宝可梦');
  assert.equal(first.title, '绒绒兔 宝可梦 对战图鉴', 'ranked first (its title names it)');
  const next = await finder.again('绒绒兔 宝可梦', {why: 'check'});
  assert.equal(next.title, '绒绒兔', 'the next result');
  assert.equal((await finder.find('绒绒兔 宝可梦')).title, '绒绒兔', 'and it is what the page is given from now on');
  assert.deepEqual(seen.filter(event => event.type === 'board.photo-judged').map(({fits, why, host}) => [fits, why, host]), [[false, 'check', 'games.example']]);
  await finder.confirm('绒绒兔 宝可梦');
  const judged = await savedDecisions(join(directory, 'judged.json'), saved => saved.hosts['dex.example']?.good === 1);
  // A later call (a new process): the right one comes from disk, and the wrong one is not chosen even when not on disk.
  const later = make();
  assert.equal((await later.find('绒绒兔 宝可梦')).title, '绒绒兔');
  assert.deepEqual(Object.keys(judged.names), ['绒绒兔 宝可梦']);
  assert.deepEqual(judged.hosts['games.example'], {bad: 1, good: 0, at: judged.hosts['games.example'].at});
  for (const name of await readdir(directory)) if (name !== 'judged.json') await rm(join(directory, name));
  const fresh = make();
  assert.equal((await fresh.find('绒绒兔 宝可梦')).title, '绒绒兔', 'the skill table is skipped by its address');
  await rm(directory, {recursive: true, force: true});
});

test('quick corrections keep both rejections and publish a complete new file for the next call', async t => {
  const {mkdtemp, rm, open, writeFile, stat} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'board-photos-'));
  const path = join(directory, 'judged.json');
  const original = JSON.stringify({names: {}, hosts: {'dex.example': {good: 1, bad: 0, at: Date.now()}}});
  await writeFile(path, original, {mode: 0o600});
  const reader = await open(path, 'r');
  t.after(async () => { await reader.close(); await rm(directory, {recursive: true, force: true}); });
  const keys = ['晨星狐', '绒绒兔'];
  const answers = Object.fromEntries(keys.map((title, i) => [title, [{title, site: 'dex.example', id: 'art' + i}]]));
  const make = () => createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {}, directory, fetchImpl: search(answers)});
  const finder = make();
  for (const key of keys) assert.ok(await finder.find(key));
  for (const key of keys) await finder.again(key, {look: false, why: 'asked'});
  const saved = await savedDecisions(path, value => Object.keys(value.names).length === keys.length);
  assert.deepEqual(Object.keys(saved.names), keys);
  assert.equal(saved.hosts['dex.example'].good, 1);
  assert.equal(saved.hosts['dex.example'].bad, 2);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await reader.readFile('utf8'), original, 'a reader holding the previous file still has an intact snapshot');
  const later = make();
  assert.deepEqual(await Promise.all(keys.map(key => later.find(key))), [null, null]);
});

test('with no other picture, a wrong one is taken away: "none" is the answer for that name for a while', async () => {
  const finder = createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {},
    fetchImpl: search({'晨星狐 立绘': [{title: '晨星狐 立绘', site: 'fan.example', id: 'evolved'}]})});
  assert.ok(await finder.find('晨星狐 立绘'));
  assert.equal(await finder.again('晨星狐 立绘', {why: 'asked'}), null);
  assert.equal(await finder.find('晨星狐 立绘'), null);
  assert.equal(finder.settled('晨星狐 立绘'), true, 'the page is told 404, not "try again"');
  // `look: false`: dropped, nothing more looked for.
  const quiet = createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {}, fetchImpl: search({'x 图': [{title: 'x 图', site: 'a.example', id: '1'}, {title: 'x 图', site: 'b.example', id: '2'}]})});
  await quiet.find('x 图');
  assert.equal(await quiet.again('x 图', {look: false}), null);
  assert.equal(await quiet.find('x 图'), null);
});

test('a site whose pictures were found wrong more often than right ranks lower for other names too, learnt from looking, not from a list', async () => {
  const answers = {
    '甲 宝可梦': [{title: '甲 宝可梦', site: 'games.example', id: 'g1'}, {title: '甲 宝可梦', site: 'dex.example', id: 'd1'}],
    '乙 宝可梦': [{title: '乙 宝可梦 图', site: 'games.example', id: 'g2'}, {title: '乙 宝可梦 图', site: 'dex.example', id: 'd2'}],
  };
  const finder = createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {}, fetchImpl: search(answers)});
  assert.match((await finder.find('甲 宝可梦')).from.join(' '), /games\.example/u, 'first in the list, chosen');
  await finder.again('甲 宝可梦');
  assert.match((await finder.find('乙 宝可梦')).from.join(' '), /dex\.example/u, 'the same site is now below an equal result elsewhere');
  // Right more often than wrong: no longer held against it.
  const other = createPhotoFinder({lookup, braveKey: 'k', braveGapMs: 0, languages: [], wait: async () => {}, fetchImpl: search(answers)});
  await other.find('甲 宝可梦'); await other.confirm('甲 宝可梦');
  assert.match((await other.find('乙 宝可梦')).from.join(' '), /games\.example/u);
});

test('explicit albums: quantities, two follow-ups, held sync and playback across pages', async () => {
  const {createPhotoGallery, photoCount} = await import('./board-photo.mjs');
  const {createBoardDirector} = await import('./board-director.mjs');
  const {createLessonWriter} = await import('./board-lesson.mjs');
  const {normalizeCanvas, scenePictures} = await import('./board-scene.mjs');
  const {createPageFollower} = await import('./board-client.mjs');
  for (const [ask, n] of [['找12张花的图片',12], ['找十二张花的图片',12], ['来二十张照片',20],
    ['找99张照片',24], ['再来几张',0], ['生成12张海报',0], ['用12张图讲解花',0]]) {
    assert.equal(photoCount(ask), n, ask);
  }
  const names = '梅花 兰花 菊花 桃花 荷花 杏花 杜鹃 茶花 玫瑰 茉莉 牡丹 月季 水仙 芍药 海棠 紫藤 鸢尾 百合'.split(' ');
  const director = createBoardDirector({complete:async function* () {}});
  const plans = [names.slice(0,12), [names[0], '同图', ...names.slice(12,15)], [names[12], '同图', ...names.slice(15)]];
  let searches = 0;
  const photoGallery = createPhotoGallery({director, complete:async function* () {
    yield JSON.stringify({title:'花', subjects:plans.shift().map(name => ({name, query:name}))});
  }, find:async query => { searches++; return {bytes:Buffer.from(query === '同图' ? names[1] : query)}; }});
  const writer = createLessonWriter({director, photoGallery, complete:async function* () {}});
  const owner = 'a';
  const {say} = await writer.prepare({owner, ask:'找十二张花的图片'});
  let sync;
  await director.run({owner, trigger:'assistant_end', turns:[{role:'assistant', text:say}], onOp:value => { sync = value; }});
  const canvas = normalizeCanvas(sync.canvas), scene = canvas.zones.at(-1);
  assert.deepEqual(canvas.zones.map(page => scenePictures(page).size), [6,6]);
  const follow = createPageFollower();
  const page = index => follow.page({scene, canvas, text:say, index}).serial;
  assert.equal(page(say.indexOf('杜鹃')), canvas.zones[0].serial);
  assert.equal(page(say.indexOf('杜鹃') + 2), scene.serial);
  assert.equal(page(0), scene.serial);
  assert.equal(writer.wantsPhotos('再来几张','b'), false);
  assert.equal(writer.wantsPhotos('再来三张不同的。',owner), true);
  assert.equal(writer.wantsPhotos('再来三张不同的。','b'), false);
  assert.equal(writer.wantsPhotos('再来三张不同的门票',owner), false);
  assert.equal(writer.wantsPhotos('讲讲光合作用',owner), false);
  for (const ask of ['再来几张', '再来三张']) {
    assert.equal(writer.wantsPhotos(ask,owner), true);
    assert.match((await writer.prepare({owner, ask})).say, /找到了3张/u);
  }
  assert.deepEqual(director.canvas(owner).zones.flatMap(page => [...scenePictures(page)]), names);
  assert.equal(searches, 20);
  const views = names.slice(0, 12).map(name => '公园花展' + name);
  director.gallery(owner, '花展', views.map(name => ({name, query:name})));
  const next = director.state(owner), reader = createPageFollower();
  for (const text of [views.slice(0,6).join('、'), views.join('、')]) {
    assert.equal(reader.page({...next, text, index:6}).serial, next.scene.serial - 1);
  }
  assert.equal(reader.page({...next, text:views.join('、'), index:48}).serial, next.scene.serial);
});

test('a gallery does not turn ticket counts or generation into photo searches', async () => {
  const {photoCount} = await import('./board-photo.mjs');
  for (const words of ['帮我查一下电影票还有几张','找出剩余的门票有几张','来12张票和路线图','不要找图','再画三张','再生成十二张图片']) {
    assert.equal(photoCount(words, true),0,words);
  }
  assert.equal(photoCount('再来十二张。',true),12);
});

test('page one is ready before the second search batch; an interruption does not reopen it', async () => {
  const {createPhotoGallery} = await import('./board-photo.mjs');
  const {createBoardDirector} = await import('./board-director.mjs');
  const director = createBoardDirector({complete:async function*(){}});
  const subjects = Array.from({length:12},(_,i)=>({name:'花'+i,query:'花'+i}));
  const ac = new AbortController();
  const gallery = createPhotoGallery({director,complete:async function*(){yield JSON.stringify({subjects});},
    find:async query=>{
      if (query === '花6') {
        assert.equal(director.scene('a').blocks[0].items.length,6);
        ac.abort();
      }
      return {bytes:Buffer.from(query)};
    }});
  await assert.rejects(gallery({owner:'a',ask:'找十二张花的照片',signal:ac.signal}),{name:'AbortError'});
  assert.equal(director.canvas('a').zones.length,1);
  const {spokenProgress} = await import('./board-scene.mjs');
  assert.deepEqual(spokenProgress(director.scene('a'),'谢谢，接下来聊别的。',8).ahead,[]);
});

test('a verified lab page can complete a cached or in-flight prefetch miss with one authorized search', async () => {
  for (const concurrent of [true,false]) {
    const query='黑枕黄鹂';
    let asked=0, wikipedia=0;
    const finder=createPhotoFinder({lookup,languages:['zh'],fetchImpl:async url=>{
      if (url.includes('api.php')) { wikipedia++; return json(pages({title:query})); }
      if (url==='https://birds.example/page') return html('<title>黑枕黄鹂</title><img alt="黑枕黄鹂" src="/bird.jpg">');
      if (url==='https://birds.example/bird.jpg') return image(distinct());
      throw Error('unexpected');
    }});
    const search=async term=>{asked++; assert.equal(term,query);return {results:[{url:'https://birds.example/page'}]};};
    const pending=finder.find(query);
    if (!concurrent) {
      assert.equal(await pending,null);
      assert.equal(await finder.find(query,{search}),null);
      assert.equal(await finder.find(query,{search,completePrefetch:true,signal:AbortSignal.abort()}),null);
    }
    assert.equal(asked,0);
    const lookupPage=()=>finder.find(query,{search,completePrefetch:true});
    const [none,a,b]=await Promise.all([pending,lookupPage(),lookupPage()]);
    assert.equal(none,null);
    assert.equal(a?.host,'birds.example');
    assert.equal(a,b);
    assert.equal(await lookupPage(),a);
    assert.equal(asked,1);
    assert.equal(wikipedia,1);
  }
});

test('a complete miss or an encyclopedia success never repeats a web search', async () => {
  for (const found of [false,true]) {
    let asked=0;
    const finder=createPhotoFinder({lookup,languages:['zh'],fetchImpl:async url=>url===thumb?image():json(pages({title:'黄河',...(found&&{thumbnail:{source:thumb}})}))});
    const search=async ()=>{asked++;return {results:[]};};
    await finder.find('黄河');
    for (let i=0;i<3;i++) assert.equal(Boolean(await finder.find('黄河',{search,completePrefetch:true})),found);
    assert.equal(asked,found?0:1);
  }
});

test('a lab page may use the exact on-screen subject, never another label or a guessed keyword',async()=>{
  const query='候鸟展馆 建筑 外观';
  for(const subject of ['候鸟展馆','另一座建筑',query,undefined]){
    const asked=[];
    const finder=createPhotoFinder({lookup,languages:['zh'],fetchImpl:async url=>{
      if(url===thumb)return image(distinct());
      const title=new URL(url).searchParams.get('titles');
      asked.push(title);
      return json(pages({title,...(title==='候鸟展馆'?{thumbnail:{source:thumb}}:{})}));
    }});
    await finder.find(query);
    const result=await finder.find(query,{completePrefetch:true,subject,search:async()=>({results:[]})});
    assert.equal(Boolean(result),subject==='候鸟展馆');
    assert.deepEqual(asked,subject==='候鸟展馆'?[query,subject]:[query]);
  }
});

test('regular web pages carry the subject as caption, even when the board requested artwork',async()=>{
  for(const [query,subject,expected] of [
    ['候鸟展馆 官方照片','候鸟展馆',true],
    ['候鸟展馆 官方照片','展馆',false],
    ['候鸟展馆 官方照片',undefined,false],
    ['候鸟展馆 南门 照片','候鸟展馆',false],
    ['候鸟展馆 2023 海报','候鸟展馆',false]
  ]){
    const calls=[];
    const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
      if(url==='https://birds.example/page')return html('<img alt="候鸟展馆" src="/building.png">');
      if(url==='https://birds.example/building.png')return image(distinct());
      throw Error('Unexpected');
    }});
    const picture=await finder.find(query,{completePrefetch:true,subject,
      search:async term=>{calls.push(term);return {results:[{url:'https://birds.example/page'}]};}});
    assert.equal(Boolean(picture),expected,query);
    assert.deepEqual(calls,[subject==='候鸟展馆'?query.slice(0,query.lastIndexOf(' ')):query]);
  }
});

test('a reference page must match the board subject in its title before using a shorter image caption',async()=>{
  for(const title of ['云雀','其他鸟类']){
    const asked=[];
    const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
      if(url==='https://www.britannica.com/lark')return html('<title>'+title+'</title><img alt="云雀" src="/lark.jpg">');
      if(url.endsWith('lark.jpg'))return image(distinct());
      throw Error('Unexpected');
    }});
    const r=await finder.find('云雀 鸣禽 照片',{subject:'云雀',completePrefetch:true,
      search:async q=>{asked.push(q);return {results:[{url:'https://www.britannica.com/lark'}]};}});
    assert.equal(Boolean(r),title==='云雀');
    assert.deepEqual(asked,['云雀 鸣禽']);
  }
});

test('an alternate edition can supply the lead picture only for the same independently listed article',async()=>{
  const original='https://baike.sogou.com/birds/lark';
  const mobile='https://mobile.sogou.com/birds/lark';
  const query='云雀 鸣禽 照片';
  for(const mode of ['match','absent','other site','another path','query','wrong subject','unlabelled','unrelated title','unrelated photo','ambiguous','private','no caption']){
    const edition=mode==='other site'?mobile.replace('sogou.com','example.org'):mobile;
    const canonical=mode==='another path'?original+'/other':mode==='query'?original+'?item=2':original;
    const share=mode==='private'?'https://intranet.example/photo.jpg':'https://pictures.example/lark.jpg';
    const page='<title>'+(mode==='unrelated title'?'夜莺':'云雀')+' · 鸟类百科</title>'+
      '<link rel="canonical" href="'+canonical+'">'+(mode==='ambiguous'?'<link rel="canonical" href="'+original+'/other">':'')+
      (mode==='unlabelled'?'':'<meta content="'+(mode==='wrong subject'?'百云雀':'云雀')+'" property="og:title">')+
      '<meta property="og:image" content="'+share+'?width=900">'+
      '<img src="'+(mode==='unrelated photo'?'/unrelated.jpg':share+'?width=350')+'">';
    const calls=[];
    const search=async()=>({results:[{url:edition},...mode==='absent'?[]:[{url:original+'?source=web'}]]});
    const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
      calls.push(url);
      if(url===edition)return html(page);
      if(url===share+'?width=900')return image(distinct());
      throw Error('Unavailable');
    }});
    const found=await finder.find(query,{subject:mode==='no caption'?undefined:'云雀',completePrefetch:true,search});
    assert.equal(Boolean(found),mode==='match',mode);
    assert.equal(calls.includes(share+'?width=900'),mode==='match',mode);
    assert.ok(!calls.includes(canonical),'never fetch an address supplied as metadata');
  }
});

test('the exact caption may follow its category, but never match within a longer name',async()=>{
  for(const [query,ok] of [['鸣禽 云雀 官方 图片',true],['鸣禽 官方 云雀',true],['鸣禽 百云雀 图片',false]]){
    const asked=[];
    const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
      if(url==='https://www.britannica.com/lark')return html('<title>云雀</title><img alt="云雀" src="/lark.jpg">');
      if(url.endsWith('lark.jpg'))return image(distinct());
      throw Error('Unexpected');
    }});
    const r=await finder.find(query,{subject:'云雀',completePrefetch:true,
      search:async q=>{asked.push(q);return {results:[{url:'https://www.britannica.com/lark'}]};}});
    assert.deepEqual(asked,[ok?'云雀 鸣禽':query]);
    assert.equal(Boolean(r),ok);
  }
});

test('a numbered reference article can supply the matching figure but never its site background',async()=>{
  for(const [id,title,file,yes]of [['178','0178 云雀','0178',true],['178','0187 云雀','0178',false],
    ['178','0178 云雀','0179',false],['178','0178 夜莺','0178',false],['other','0178 云雀','0178',false]]){
    const page='https://www.britannica.com/bird/'+id;
    const requests=[];
    const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
      if(url===page)return html('<title>'+title+'</title><meta property="og:image" content="/site_bg.png"><img src="/photos/'+file+'.png">');
      requests.push(url);
      return image(distinct(),'image/png');
    }});
    const r=await finder.find('云雀 官方 图片',{subject:'云雀',completePrefetch:true,search:async()=>({results:[{url:page}]})});
    assert.equal(Boolean(r),yes,title);
    assert.deepEqual(requests,yes?['https://www.britannica.com/photos/0178.png']:[]);
  }
});

test('a refused result can use the same authorized public search without reusing the wrong image',async()=>{
  const calls=[];
  const finder=createPhotoFinder({lookup,languages:[],fetchImpl:async url=>{
    if(url.includes('/bird-'))return html('<title>云雀</title><img alt="云雀" src="'+url.slice(-1)+'.png">');
    return image(distinct(),'image/png');
  }});
  const search=async q=>{calls.push(q);return {results:[{url:'https://www.britannica.com/bird-'+calls.length}]};};
  const key='鸣禽 云雀 图片',subject='云雀';
  const first=await finder.find(key,{search,subject,completePrefetch:true});
  const next=await finder.again(key,{why:'check',search,subject});
  assert.deepEqual(calls,['云雀 鸣禽','云雀 鸣禽']);
  assert.notDeepEqual(first.from,next.from);
});

test('a timed out page or replacement can be retried without resurrecting refused artwork',async()=>{
  const key='云雀 图片', events=[];
  let attempt=0;
  const finder=createPhotoFinder({lookup,languages:[],timeoutMs:35,observe:e=>events.push(e),
    fetchImpl:async (url,{signal})=>{
      if(!url.includes('/bird-'))return image(distinct(),'image/png');
      if(attempt%2===1)return new Promise((_,reject)=>{
        signal.throwIfAborted();
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      return html('<title>云雀</title><img alt="云雀" src="'+attempt+'.png">');
    }});
  const options={subject:'云雀',completePrefetch:true,search:async()=>({
    results:[{url:'https://www.britannica.com/bird-'+(++attempt)}]})};
  for(const action of ['find','again']){
    assert.equal(await finder[action](key,options),null);
    assert.equal(finder.settled(key),false);
    assert.equal(events.at(-1).why,'timeout');
    const picture=await finder.find(key,options);
    assert.equal(finder.settled(key),true);
    assert.deepEqual(picture.from,['https://www.britannica.com/'+attempt+'.png']);
  }
  assert.equal(attempt,4);
  assert.equal(await finder.again(key,{...options,search:async()=>({results:[]})}),null);
  assert.equal(finder.settled(key),true);
  assert.equal(await finder.find(key,options),null);
  assert.equal(attempt,4);
});

test('a slow authorized source can use the full caption once, under the same deadline',async()=>{
  const key='云雀 官方照片',subject='云雀';
  const first='https://www.britannica.com/unresponsive';
  const second='https://birds.example/lark';
  const requests=[],terms=[];
  const finder=createPhotoFinder({lookup,languages:[],timeoutMs:200,pictureTimeoutMs:8,
    fetchImpl:async (url,{signal})=>{
      requests.push(url);
      if(url===first)return new Promise((_,reject)=>{
        signal.throwIfAborted();
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      if(url===second)return html('<title>云雀</title><img src="/lark.png" alt="云雀">');
      return image(distinct(),'image/png');
    }});
  const found=await finder.find(key,{subject,completePrefetch:true,search:async words=>{
    terms.push(words);
    return {results:(words===key?[first,second]:[first]).map(url=>({url}))};
  }});
  assert.equal(found?.source,'birds.example');
  assert.deepEqual(terms,[subject,key]);
  assert.deepEqual(requests,[first,second,'https://birds.example/lark.png']);
});

test('alternate photos have independent references, distinct bytes and no negative verdict against the original',async()=>{
  const events=[],key='红玫瑰 花园';
  const answers={[key]:['first','second','third'].map(id=>({id,site:'garden.example',title:'红玫瑰 花园'}))};
  const finder=createPhotoFinder({lookup,braveKey:'fixture',braveGapMs:0,languages:[],wait:async()=>{},observe:e=>events.push(e),fetchImpl:search(answers)});
  const original=await finder.find(key);
  assert(original);
  const next=await finder.alternative(key,{exclude:[key]});
  assert(next);
  assert(!next.picture.bytes.equals(original.bytes));
  assert(!await finder.cached(next.query));
  next.commit();
  assert.deepEqual(await finder.find(next.query),next.picture);
  assert.deepEqual(await finder.find(key),original);
  const other=await finder.alternative(next.query,{exclude:[key,next.query]});
  assert(other && !other.picture.bytes.equals(next.picture.bytes) && !other.picture.bytes.equals(original.bytes));
  other.commit();
  assert.equal(await finder.alternative(key,{exclude:[other.query,next.query]}),null);
  assert.equal(await finder.alternative(key,{signal:AbortSignal.abort()}),null);
  assert(!events.some(e=>e.type==='board.photo-judged'));
  assert.deepEqual(await finder.find(key),original);
});

test('a photo request can span ASR finals, refresh a whole group, retain captions, be undone and leave other callers alone',async()=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const {createAssetShelf}=await import('./board-assets.mjs');
  const {normalizeOp,scenePictures}=await import('./board-scene.mjs');
  const labels=['春天','夏天','秋天','冬天'];
  const queries=labels.map(s=>s+' 公园');
  const answers=Object.fromEntries(queries.map((key,i)=>[key,['one','two','three'].map(n=>({id:'season'+i+n,title:key,site:'seasons.example'}))]));
  const finder=createPhotoFinder({lookup,braveKey:'fixture',braveGapMs:0,languages:[],wait:async()=>{},fetchImpl:search(answers)});
  const records=[];
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){assert.equal(JSON.parse(messages[1].content).ask,'撤销');yield '{"ops":[{"op":"undo"}]}';}});
  const shelf=d.shelf=createAssetShelf({director:d,audit:e=>records.push(e)});
  shelf.alternative=(q,o)=>finder.alternative(q,o);
  const gallery=normalizeOp({op:'put',block:{id:'photos',t:'list',look:'gallery',items:labels.map((h,i)=>({h,img:queries[i]}))}});
  for(const id of ['a','b']){
    d.page(id,[{op:'scene',title:'公园四季'},structuredClone(gallery),
      normalizeOp({op:'pin',img:queries[2],items:[{h:'银杏',box:[11,11,90,90],q:'一片金黄'}]})]);
    for(const [i,query] of queries.entries()){
      assert(await finder.find(query));
      shelf.found(id,{query,name:labels[i]});
    }
  }
  const original=d.scene('a');
  const images=(id='a')=>[...scenePictures(d.scene(id))];
  const ask=text=>{d.dialogue.turn('a',text);return d.dialogue.ask('a',text,{ask:text});};
  d.dialogue.turn('a','把秋天的那张。');
  const end='图换一换，可以吗？';
  d.dialogue.turn('a',end);
  const direct=d.dialogue.action('a',end);
  assert.match(direct.request,/秋天/u);
  const r=await d.dialogue.ask('a',direct.request,{ask:end});
  assert.equal(r.ack,'换好了。');
  assert.equal(r.changed,true);
  const one=images();
  assert.deepEqual(one.filter((s,i)=>s!==queries[i]),[one[2]]);
  assert.equal(d.scene('a').pins.length,0);
  assert.deepEqual(images('b'),queries);
  assert.equal(d.scene('b').pins.length,1);
  assert(!(await finder.find(one[2])).bytes.equals((await finder.find(queries[2])).bytes));
  const all=await ask('那几张图都换换');
  assert.equal(all.ack,'换好了。');
  assert(images().every((q,i)=>q!==one[i]));
  assert(!(await finder.find(images()[2])).bytes.equals((await finder.find(queries[2])).bytes));
  const repeat=await d.dialogue.ask('a','再试',{ask:'那几张图都换换'});
  assert(repeat.changed && !repeat.ack);
  assert.deepEqual(d.scene('a').blocks[0].items.map(i=>i.h),labels);
  assert.equal(records.filter(e=>e.type==='board.photo-swap' && e.outcome==='replaced').length,5);
  assert.deepEqual(images('b'),queries);
  assert((await ask('撤销')).changed);
  assert.deepEqual(images(),one);
  assert((await ask('撤销')).changed);
  assert.deepEqual(images(),queries);
  assert.equal(d.scene('a').pins.length,1);
  assert.deepEqual([...scenePictures(original)],queries);
});

test('a photo edit keeps valid alternatives, names misses, and never commits after interruption or navigation',async()=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const {normalizeOp}=await import('./board-scene.mjs');
  for(const mode of ['partial','none','stale','next','cancel','duplicate']){
    const labels=['河口','山峰','雪线'], staged=[],committed=[];
    const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*(){assert.fail('direct change');}});
    const block=normalizeOp({op:'put',block:{id:'gallery',t:'list',look:'gallery',items:labels.map(h=>({h,img:h}))}});
    const gate=Promise.withResolvers(),controller=new AbortController();
    d.shelf={prepareSwap:async(id,{query})=>{
      staged.push(query);
      await gate.promise;
      if(mode==='none' || mode==='partial' && query===labels[1]) return null;
      return {query:query+' 新',fingerprint:mode==='duplicate'?'same':query,commit:()=>committed.push(query)};
    }};
    const text='所有图片都换一下';
    d.page('a',[{op:'scene',title:'地理'},block]);
    d.dialogue.turn('a',text);
    const action=d.dialogue.ask('a',text,{ask:text,signal:controller.signal});
    assert.equal(staged.length,3);
    if(mode==='next')d.dialogue.turn('a','停下');
    if(mode==='stale')d.page('a',[{op:'scene',title:'别的页面'},{op:'put',block:{id:'other',t:'note',text:'其他内容'}}]);
    if(mode==='cancel')controller.abort();
    gate.resolve();
    const r=await action;
    if(mode==='partial' || mode==='duplicate'){
      assert.equal(r.changed,true);
      assert(!r.visualOnly && !r.ack);
      assert.match(r.reply,/山峰/u);
      assert.deepEqual(committed,mode==='partial'?['河口','雪线']:['河口']);
      assert.equal(d.scene('a').blocks[0].items[1].img,'山峰');
    }else{
      assert(!r.changed);
      assert.deepEqual(committed,[]);
      if(mode==='none')assert.match(r.error,/原画面保留/u);
    }
  }
});

test('photo choices belong to the caller, not an unrelated request, a diagram or a proposed URL',async()=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const {normalizeOp}=await import('./board-scene.mjs');
  const {asksForPhotoChange,simplePhotoChange}=await import('./board-dialogue.mjs');
  for(const text of ['不要把这张图换掉','图换了没有？','把图里的标题换掉','我让你换图，也没换成','把这张图换成步骤清单','切换到第二张图','图片里的字换成蓝色','不要换照片，改个标题','换个图例','地图换成列表']){
    assert.equal(asksForPhotoChange(text),false,text);
  }
  assert(!simplePhotoChange('把图换一下再讲讲原理'));
  assert(simplePhotoChange('不喜欢这张照片给我换一张'));
  assert(simplePhotoChange('不要出声，帮我换张配图'));
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const {photos,ask}=JSON.parse(messages[1].content);
    const n=photos.find(([,h])=>h==='日出')[0];
    yield JSON.stringify({ops:[{op:'swap',n,value:ask.includes('链接')?'https://untrusted.invalid':'日出 手绘'}]});
  }});
  const images=[];
  d.shelf={prepareSwap:async(id,{query,words})=>{
    images.push([query,words]);
    return {query:words+' 新',fingerprint:words,commit(){}};
  }};
  d.page('a',[{op:'scene',title:'天空'},normalizeOp({op:'put',block:{id:'view',t:'versus',
    sides:[{h:'日落',img:'晚霞'},{h:'日出',img:'朝阳'}],items:[{h:'时间',cells:['晚上','早晨']}]}})]);
  const ask=text=>{d.dialogue.turn('a',text);return d.dialogue.ask('a',text,{ask:text});};
  for(const text of ['图片上是什么','不要换照片','把日出图片换成这个链接']){
    assert((await ask(text)).error);
    assert.equal(images.length,0);
  }
  assert((await ask('右边那张配图换成手绘的图片')).changed);
  assert.deepEqual(images,[['朝阳','日出 手绘']]);
  assert.deepEqual(d.scene('a').blocks[0].sides.map(s=>s.img),['晚霞','日出 手绘 新']);
});

test('another one reuses only a single just-edited image in the unchanged view',async()=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const {normalizeOp}=await import('./board-scene.mjs');
  const changes=[];
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*(){yield '{"ops":[]}';}});
  d.shelf={prepareSwap:async(id,{name,query})=>({query:query+' 新',fingerprint:query,commit:()=>changes.push(name)})};
  const page=()=>d.page('test',[{op:'scene',title:'海边'},normalizeOp({op:'put',block:{id:'sea',t:'list',look:'gallery',items:[{h:'灯塔',img:'灯塔'},{h:'港口',img:'码头'}]}})]);
  const call=async text=>{
    d.dialogue.turn('test',text);
    const action=d.dialogue.action('test',text);
    if(action)return d.dialogue.ask('test',action.request,{ask:text});
  };
  page();
  assert.equal(await call('再换一张。'),undefined);
  assert((await call('把港口的照片换一换。')).changed);
  assert((await call('再换一张。')).changed);
  assert.deepEqual(changes,['港口','港口']);
  assert.deepEqual(d.scene('test').blocks[0].items.map(i=>i.img),['灯塔','码头 新 新']);
  page();
  assert.equal(await call('再换一张。'),undefined);
  assert((await call('把所有图片都换一换。')).changed);
  assert.equal(await call('再换一张。'),undefined);
});
