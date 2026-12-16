// The lessons desk (agent first): every lesson in the store at a glance, each opening its preview. No editing
// forms here: changes are asked of V (the box at the top goes to the same conversation the lessons are made in,
// or the preview's own sidebar), and the list follows the files.
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/gu, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const escapeJson = value => JSON.stringify(value).replace(/</gu, '\\u003c');

export function lessonsAdminPage({lessons, key = ''}) {
  const boot = {lessons, key};
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>V 课件 · 全部讲稿</title><meta name="robots" content="noindex">
<style>
  :root { color-scheme: light; --ink:#2a2030; --soft:#6e5b7c; --muted:#887094; --line:#ece3f2; --pen:#d74970; font-family:"Avenir Next","PingFang SC",system-ui,sans-serif; }
  * { box-sizing:border-box; }
  html, body { margin:0; min-height:100%; }
  body { color:var(--ink); background:
      radial-gradient(900px 520px at 92% -8%, #ffe3ec 0%, transparent 60%),
      radial-gradient(820px 560px at -6% 4%, #e4ebff 0%, transparent 56%),
      radial-gradient(700px 520px at 55% 112%, #f3e7ff 0%, transparent 62%), #f7f4fa; }
  button, input { font:inherit; }
  a { color:inherit; text-decoration:none; }
  .wrap { width:min(1080px, 100%); margin:0 auto; padding:44px 22px 72px; }
  .top { display:flex; align-items:flex-end; gap:18px; flex-wrap:wrap; justify-content:space-between; }
  .eyebrow { margin:0 0 10px; font-size:12px; font-weight:800; letter-spacing:.18em; color:var(--pen); }
  h1 { margin:0; font-family:"Songti SC","STSong","Noto Serif CJK SC","Source Han Serif SC","PingFang SC",serif; font-size:clamp(30px, 4.6vw, 46px); font-weight:700; line-height:1.14; }
  .lead { margin:10px 0 0; font-size:14.5px; line-height:1.7; color:var(--soft); max-width:640px; }
  .ask { margin:26px 0 6px; display:flex; gap:10px; align-items:center; padding:10px 12px 10px 20px; border-radius:22px; background:#ffffffe0; box-shadow:0 1px 0 #fff inset, 0 0 0 1px #eee5f4, 0 24px 44px -38px #4d3560a0; backdrop-filter:blur(12px); }
  .ask input { flex:1 1 auto; min-width:0; height:44px; border:0; outline:0; background:transparent; font-size:15px; color:var(--ink); }
  .ask input::placeholder { color:#a696b4; }
  .ask button { flex:none; height:44px; padding:0 22px; border:0; border-radius:18px; background:linear-gradient(135deg,#e35a7e,#c9375f); color:#fff; font-weight:700; font-size:14px; cursor:pointer; box-shadow:0 12px 20px -14px #d74970cc; }
  .ask button:disabled { background:#e7dfee; color:#9c90aa; box-shadow:none; cursor:default; }
  .hint { margin:8px 2px 0; font-size:12.5px; color:var(--muted); min-height:18px; }
  .grid { margin-top:30px; display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:18px; }
  .card { position:relative; display:flex; flex-direction:column; gap:10px; padding:24px 24px 20px; border-radius:24px; border:1px solid transparent; background:linear-gradient(#fff,#fff) padding-box, linear-gradient(135deg,#ffd6e2,#e4dbff 52%,#d3e5ff) border-box; box-shadow:0 26px 54px -44px #4d3560a6; transition:transform .18s ease, box-shadow .18s ease; min-height:188px; }
  .card:hover { transform:translateY(-2px); box-shadow:0 32px 58px -42px #4d3560b8; }
  .card .art { position:absolute; right:22px; top:50%; width:150px; height:150px; object-fit:contain; transform:translateY(-50%) rotate(4deg); filter:drop-shadow(0 18px 22px #4d356038); pointer-events:none; }
  .card[data-art] > :not(.art):not(.meta):not(.card-top) { padding-right:170px; }
  .card:first-child .art { width:210px; height:210px; right:36px; }
  .card:first-child[data-art] > :not(.art):not(.meta):not(.card-top) { padding-right:240px; }
  @media (max-width:640px) { .card .art, .card:first-child .art { width:96px; height:96px; right:14px; top:58px; transform:rotate(4deg); } .card[data-art] > :not(.art):not(.meta):not(.card-top), .card:first-child[data-art] > :not(.art):not(.meta):not(.card-top) { padding-right:104px; } }
  .card:first-child { grid-column:1 / -1; padding:30px 32px 24px; }
  .card-top { display:flex; align-items:center; gap:8px; }
  .status { display:inline-flex; align-items:center; gap:6px; height:24px; padding:0 10px; border-radius:12px; font-size:11.5px; font-weight:700; background:#efe9f4; color:#6d5e7d; }
  .status.live { background:#dff5ea; color:#19794b; }
  .status.changed { background:#fff0d6; color:#9a5d00; }
  .status i { width:6px; height:6px; border-radius:50%; background:currentColor; }
  .when { margin-left:auto; font-size:12px; color:var(--muted); }
  .card h2 { margin:2px 0 0; font-family:"Songti SC","STSong","Noto Serif CJK SC","Source Han Serif SC","PingFang SC",serif; font-size:23px; font-weight:700; line-height:1.28; }
  .card:first-child h2 { font-size:29px; }
  .sub { margin:0; font-size:14px; color:var(--soft); line-height:1.55; }
  .first { margin:2px 0 0; padding:10px 12px; border-radius:12px; background:#faf7fd; font-size:13px; color:#5f4f6e; line-height:1.5; }
  .first b { color:var(--pen); font-weight:700; margin-right:6px; }
  .meta { margin-top:auto; display:flex; align-items:center; gap:14px; font-size:12.5px; color:var(--muted); flex-wrap:wrap; }
  .meta .go { margin-left:auto; font-size:13px; font-weight:700; color:var(--pen); }
  .empty { margin-top:36px; padding:40px; border-radius:24px; background:#ffffffe0; text-align:center; color:var(--soft); font-size:15px; line-height:1.7; }
  @media (max-width:720px) {
    .wrap { padding:26px 14px 48px; }
    .grid { grid-template-columns:1fr; }
    .card, .card:first-child { padding:20px 18px 18px; }
    .card:first-child h2 { font-size:23px; }
  }
</style></head><body>
<main class="wrap">
  <header class="top">
    <div>
      <p class="eyebrow">V 课件 · 教学版</p>
      <h1>全部讲稿</h1>
      <p class="lead">每一堂课都在这里。点开就是预览（与 V Voice 课堂同一套讲解板）。改内容、新建、发布，都直接跟 V 说——跟飞书里、预览页侧栏里是同一段对话。</p>
    </div>
  </header>
  <form class="ask" id="askForm">
    <input id="askText" placeholder="跟 V 说，比如：把第三屏收短一点 / 新建一堂讲分数乘法的课…" maxLength="1000" autocomplete="off" />
    <button type="submit" id="askSend">和 V 说</button>
  </form>
  <p class="hint" id="askHint">也可以点进任意一堂课的预览，在侧栏里直接改。</p>
  <section class="grid" id="grid" aria-label="全部课件"></section>
</main>
<script type="application/json" id="boot">${escapeJson(boot)}</script>
<script>
const boot = JSON.parse(document.getElementById('boot').textContent);
const grid = document.getElementById('grid');
const key = boot.key || '';
const q = suffix => key ? suffix + (suffix.includes('?') ? '&' : '?') + 'k=' + encodeURIComponent(key) : suffix;
const fmt = time => { try { const d = new Date(time), now = Date.now(); const mins = Math.round((now - d.getTime()) / 60000); if (mins < 1) return '刚刚'; if (mins < 60) return mins + ' 分钟前'; const day = String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); return day + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); } catch { return ''; } };
function draw(lessons) {
  grid.textContent = '';
  if (!lessons.length) {
    const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = '还没有课件。在上面对 V 说一句「给十二做一套讲分数的课」，它就会做出来。'; grid.append(empty); return;
  }
  for (const item of lessons) {
    const card = document.createElement('a'); card.className = 'card'; card.href = item.href;
    const top = document.createElement('div'); top.className = 'card-top';
    const status = document.createElement('span'); status.className = 'status ' + (item.status === 'published' ? (item.publishedRev === item.rev ? 'live' : 'changed') : 'draft');
    status.innerHTML = '<i></i>'; status.append(document.createTextNode(item.status === 'published' ? (item.publishedRev === item.rev ? '已发布' : '有修改未发布') : '草稿'));
    const when = document.createElement('span'); when.className = 'when'; when.textContent = '更新于 ' + fmt(item.updatedAt);
    top.append(status, when);
    const title = document.createElement('h2'); title.textContent = item.title;
    card.append(top, title);
    if (item.subtitle) { const sub = document.createElement('p'); sub.className = 'sub'; sub.textContent = item.subtitle; card.append(sub); }
    if (item.first) { const first = document.createElement('p'); first.className = 'first'; const b = document.createElement('b'); b.textContent = '第 1 屏'; first.append(b, document.createTextNode(item.first)); card.append(first); }
    const meta = document.createElement('div'); meta.className = 'meta';
    for (const part of [item.audience, item.minutes + ' 分钟', (item.screenCount ?? 0) + ' 屏'].filter(Boolean)) { const span = document.createElement('span'); span.textContent = part; meta.append(span); }
    const go = document.createElement('span'); go.className = 'go'; go.textContent = '打开预览 →'; meta.append(go);
    card.append(meta);
    if (item.art) { const art = document.createElement('img'); art.className = 'art'; art.alt = ''; art.loading = 'lazy'; art.src = item.art; art.onerror = () => art.remove(); card.append(art); card.dataset.art = 'true'; }
    grid.append(card);
  }
}
draw(boot.lessons || []);
async function refresh() {
  try {
    const response = await fetch(q('./api/lessons'), {credentials: 'same-origin'});
    if (!response.ok) return;
    const body = await response.json();
    if (Array.isArray(body.lessons)) draw(body.lessons);
  } catch {}
}
setInterval(() => { if (!document.hidden) void refresh(); }, 6000);
const form = document.getElementById('askForm'), input = document.getElementById('askText'), send = document.getElementById('askSend'), hint = document.getElementById('askHint');
form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = input.value.trim(); if (!text || send.disabled) return;
  send.disabled = true; hint.textContent = '正在交给 V…';
  try {
    const response = await fetch(q('./api/lessons/chat'), {method: 'POST', credentials: 'same-origin', headers: {'content-type': 'application/json'}, body: JSON.stringify({text})});
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || '没有发出去');
    input.value = ''; hint.textContent = '已经跟 V 说了，它改好之后这一页会自动刷新。';
  } catch (error) { hint.textContent = error.message || '没有发出去，稍后再试。'; }
  finally { send.disabled = false; }
});
</script></body></html>`;
}

export function lessonsListPayload(rows) {
  return (rows ?? []).map(lesson => ({
    id: lesson.id, title: lesson.title, subtitle: lesson.subtitle ?? '', audience: lesson.audience ?? '', minutes: lesson.minutes ?? 10,
    screenCount: (lesson.screens ?? []).length, status: lesson.status, rev: lesson.rev, publishedRev: lesson.publishedRev ?? null,
    updatedAt: lesson.updatedAt, first: lesson.screens?.[0]?.title ?? '',
    href: `./lesson/${encodeURIComponent(lesson.id)}?k=${encodeURIComponent(lesson.token ?? '')}`,
    art: lesson.cover ? `./api/lesson/${encodeURIComponent(lesson.id)}/image?q=${encodeURIComponent(lesson.cover)}&k=${encodeURIComponent(lesson.token ?? '')}` : '',
  }));
}
