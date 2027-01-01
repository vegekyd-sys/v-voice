#!/usr/bin/env node
// v-lesson: manage V Voice lessons (the teaching edition). V and the lesson skill make, edit, publish and link
// lessons with it; the V Voice service reads the same directory (VOICE_LESSONS_DIR) to preview and teach them.
// Output is JSON unless --text. Every edit is checked by the board's own rules before it is written.
import {trial} from '../lab/gpt-live-h5/lesson-trial.mjs';
import {readFile} from 'node:fs/promises';
import {createLessonStore, defaultLessonDir, lessonSummary, blockReference} from '../lab/gpt-live-h5/lesson-store.mjs';

const HELP = `v-lesson — 管理 V Voice 课件

  v-lesson trial <id> [--open | --enable | --approve <申请时间戳>]  公开当前发布版、开启一日审批试课、查看或核准申请
  v-lesson list                                列出全部课件
  v-lesson get <id> [--rev N] [--screen s2]              读一堂课（或其中一屏）
  v-lesson create --file lesson.json [--to oc_x|ou_x --session-key K]
                                               新建（绑定飞书对话：之后预览页侧栏就是这段对话）
  v-lesson replace <id> --file lesson.json     整堂课换成新内容（保留 id、链接和发布状态）
  v-lesson patch <id> --file patch.json        按步骤修改（见 v-lesson help patch）
  v-lesson undo <id>                           退回上一版
  v-lesson publish <id> [--rev N] | unpublish <id>       发布到 V Voice / 撤下
  v-lesson link <id>                           预览链接（和 V Voice 里讲这堂课的链接）
  v-lesson card <id>                           飞书卡片 JSON（封面 + 预览 / 发布按钮）
  v-lesson delete <id> --yes                   删除
  v-lesson validate --file lesson.json         只检查不写入
  v-lesson schema                              区块写法（和讲解板同一套）
  v-lesson config [--catalog public|private] [--origin https://…] [--play-url 'https://…?lesson={id}']

  全局：--dir <目录>（默认 $VOICE_LESSONS_DIR 或 ~/.openclaw/v-lessons）`;
const PATCH_HELP = `patch.json 是一个步骤数组，按顺序执行，全部通过才写入：
  {"op":"set","key":"title|subtitle|audience|minutes|cover|notes|style","value":…}
  {"op":"screen","screen":{整屏},"at"?:序号}      按 id 替换一屏，没有就插入
  {"op":"screen.del","id":"s3"}
  {"op":"screen.move","id":"s3","to":0}
  {"op":"say","screen":"s2","say":["…","…"]}     换这一屏的讲稿
  {"op":"block","screen":"s2","block":{区块},"at"?:序号}   按 id 替换一个区块，没有就加上
  {"op":"block.del","screen":"s2","id":"b4"}
  {"op":"field","screen":"s2","key":"goal|ask|misconception|notes|title","value":"…"}
  {"op":"image","name":"伊布","url":"https://…"}  指定某个名字用哪张图`;

const argv = process.argv.slice(2);
const flags = {}, rest = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg.startsWith('--')) { const [key, inline] = arg.slice(2).split('=', 2); flags[key] = inline ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true); }
  else rest.push(arg);
}
const [command = 'help', id] = rest;
const store = createLessonStore({dir: typeof flags.dir === 'string' ? flags.dir : defaultLessonDir()});
const out = value => process.stdout.write((flags.text && typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n');
const fail = (message, extra = {}) => { process.stderr.write(JSON.stringify({ok: false, error: message, ...extra}, null, 2) + '\n'); process.exit(1); };
const readJsonFile = async file => { if (typeof file !== 'string') fail('缺 --file'); try { return JSON.parse(file === '-' ? await stdin() : await readFile(file, 'utf8')); } catch (error) { fail(`读不了 ${file}：${error.message}`); } };
const stdin = async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; };
const need = async () => { if (!id) fail('缺课件 id'); const lesson = await store.read(id); if (!lesson) fail(`没有课件 ${id}`); return lesson; };

const withKey = (link, token) => { const url = new URL(link); if (token && !url.searchParams.has('k')) url.searchParams.set('k', token); return url.href; };

async function links(lesson) {
  // The standalone CLI gets the site's current URLs from the release.
  // Keep an author's explicit catalog settings, including a custom host.
  const config = {origin:process.env.VOICE_LESSONS_ORIGIN, playUrl:process.env.VOICE_LESSONS_PLAY_URL, ...await store.config()};
  const origin = String(config.origin ?? '').replace(/\/+$/u, '');
  if (config.publicCatalog === true && lesson.status === 'published' && lesson.publishedRev === lesson.rev) {
    return {preview: origin ? `${origin}/lesson/${lesson.id}` : '', play: config.playUrl?.replace('{id}',encodeURIComponent(lesson.id)) ?? ''};
  }
  return {
    preview: origin ? `${origin}/lesson/${lesson.id}?k=${lesson.token}` : '',
    // The classroom reads the lesson with its key too: a link without it opens on a browser that has never seen the
    // preview to a lesson it cannot read.
    play: lesson.status === 'published' && config.playUrl ? withKey(config.playUrl.replace('{id}', encodeURIComponent(lesson.id)), lesson.token) : '',
  };
}

// The Feishu card: the cover (first screen's title and the lesson's line), a preview button that opens the page,
// and a publish button that, tapped, says 「发布课件 <id>」 in the chat as the person who tapped (the chat's V then
// publishes it). Schema 2.0, as the channel's other cards.
function card(lesson, {preview, play}, {imageKey = ''} = {}) {
  const quick = text => ({oc: 'ocf1', k: 'quick', a: 'feishu.payload.button', q: text});
  const button = (label, type, {url, value} = {}) => ({tag: 'button', text: {tag: 'plain_text', content: label}, type, size: 'medium',
    behaviors: [...(url ? [{type: 'open_url', default_url: url}] : []), ...(value ? [{type: 'callback', value}] : [])]});
  const published = lesson.status === 'published' && lesson.publishedRev === lesson.rev;
  const outline = lesson.screens.map((screen, index) => `${index + 1}. ${screen.title}`).join('\n');
  return {
    schema: '2.0', config: {update_multi: true},
    header: {title: {tag: 'plain_text', content: lesson.title}, subtitle: {tag: 'plain_text', content: [lesson.audience, `约 ${lesson.minutes} 分钟`, `${lesson.screens.length} 屏`].filter(Boolean).join(' · ')},
      template: 'violet', text_tag_list: [{tag: 'text_tag', text: {tag: 'plain_text', content: published ? '已发布' : lesson.status === 'published' ? '有修改未发布' : '草稿'}, color: published ? 'green' : 'neutral'}]},
    body: {elements: [
      ...(imageKey ? [{tag: 'img', img_key: imageKey, alt: {tag: 'plain_text', content: lesson.title}, scale_type: 'crop_center', preview: false}] : []),
      ...(lesson.subtitle ? [{tag: 'markdown', content: lesson.subtitle}] : []),
      {tag: 'markdown', content: outline, text_size: 'notation'},
      {tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '8px', columns: [
        {tag: 'column', width: 'auto', elements: [button('预览', 'primary_filled', {url: preview})]},
        ...(published ? (play ? [{tag: 'column', width: 'auto', elements: [button('在 V Voice 里讲', 'default', {url: play})]}] : [])
          : [{tag: 'column', width: 'auto', elements: [button(lesson.status === 'published' ? '发布修改' : '发布', 'default', {value: quick(`发布课件 ${lesson.id}`)})]}]),
      ]},
      {tag: 'markdown', content: '在这里或预览页侧栏跟我说要怎么改，改完预览会马上刷新。', text_size: 'notation'},
    ]},
  };
}

try {
  switch (command) {
    case 'trial': {
      await need();
      const gate=trial(store,id);
      if(flags.open===true)out(await gate.enable({open:true}));
      else if(flags.enable)out(await gate.enable());
      else out(await gate.pending(flags.approve));
      break;
    }
    case 'help': out(rest[1] === 'patch' ? PATCH_HELP : HELP); break;
    case 'schema': process.stdout.write(blockReference() + '\n'); break;
    case 'list': {
      const all = await store.list();
      out(flags.text ? all.map(lesson => `${lesson.id}\t${lessonSummary(lesson).status}\t${lesson.title}`).join('\n') || '（还没有课件）' : all.map(lessonSummary));
      break;
    }
    case 'get': {
      const lesson = flags.rev === undefined ? await need() :
        await store.edition(id, Number(flags.rev)) ?? fail('没有这个发布版本');
      const {token, origin, ...shown} = lesson;
      out(flags.screen ? lesson.screens.find(screen => screen.id === flags.screen) ?? fail(`没有屏 ${flags.screen}`) : shown);
      break;
    }
    case 'validate': {
      const {normalizeLesson} = await import('../lab/gpt-live-h5/lesson-store.mjs');
      const lesson = normalizeLesson(await readJsonFile(flags.file));
      out({ok: true, screens: lesson.screens.length, blocks: lesson.screens.reduce((sum, screen) => sum + screen.blocks.length, 0)});
      break;
    }
    case 'create': {
      const raw = await readJsonFile(flags.file);
      const to = typeof flags.to === 'string' ? flags.to : '';
      const origin = to || flags['session-key'] ? {channel: 'feishu', to, sessionKey: typeof flags['session-key'] === 'string' ? flags['session-key'] : `agent:makaron:feishu:${to.startsWith('oc_') ? 'group' : 'direct'}:${to}`, ...(typeof flags.account === 'string' ? {accountId: flags.account} : {})} : null;
      const lesson = await store.create(raw, {origin, id: typeof flags.id === 'string' ? flags.id : ''});
      out({ok: true, ...lessonSummary(lesson), ...await links(lesson)});
      break;
    }
    case 'replace': {
      await need();
      const lesson = await store.replace(id, await readJsonFile(flags.file));
      out({ok: true, ...lessonSummary(lesson), ...await links(lesson)});
      break;
    }
    case 'patch': {
      await need();
      const lesson = await store.patch(id, await readJsonFile(flags.file));
      out({ok: true, ...lessonSummary(lesson), ...await links(lesson)});
      break;
    }
    case 'undo': { await need(); const lesson = await store.undo(id); out({ok: true, ...lessonSummary(lesson), undoneTo: lesson.undoneTo}); break; }
    case 'publish': { await need(); const lesson = await store.publish(id, flags.rev===undefined?null:Number(flags.rev)); out({ok: true, ...lessonSummary(lesson), ...await links(lesson)}); break; }
    case 'unpublish': { await need(); const lesson = await store.unpublish(id); out({ok: true, ...lessonSummary(lesson)}); break; }
    case 'link': { const lesson = await need(); out(await links(lesson)); break; }
    case 'bind': { // attach the lesson to a chat (its conversation, for the preview's side panel)
      await need();
      const to = typeof flags.to === 'string' ? flags.to : fail('缺 --to');
      const lesson = await store.setOrigin(id, {channel: 'feishu', to, sessionKey: typeof flags['session-key'] === 'string' ? flags['session-key'] : `agent:makaron:feishu:${to.startsWith('oc_') ? 'group' : 'direct'}:${to}`});
      out({ok: true, ...lessonSummary(lesson)});
      break;
    }
    case 'card': { const lesson = await need(); out(card(lesson, await links(lesson), {imageKey: typeof flags['image-key'] === 'string' ? flags['image-key'] : ''})); break; }
    case 'delete': { await need(); if (flags.yes !== true) fail('删除要加 --yes'); await store.remove(id); out({ok: true, deleted: id}); break; }
    case 'config': {
      const change = {};
      if (flags.catalog !== undefined) {
        if (!['public','private'].includes(flags.catalog)) fail('课程列表只支持 public 或 private');
        change.publicCatalog = flags.catalog === 'public';
      }
      if (typeof flags.origin === 'string') change.origin = flags.origin.replace(/\/+$/u, '');
      if (typeof flags['play-url'] === 'string') change.playUrl = flags['play-url'];
      out(Object.keys(change).length ? await store.setConfig(change) : await store.config());
      break;
    }
    default: fail(`不认识的命令：${command}`, {help: HELP});
  }
} catch (error) {
  fail(error.message, error.problems?.length > 1 ? {problems: error.problems} : {});
}
