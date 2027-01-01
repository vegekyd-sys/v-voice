// Presentation only. widgets/ stores revisions and work/ is read-only.
import {importArtifact} from './artifacts.mjs';
// Neither the shell nor the browser chooses a host path. Each backend run
// gets one unpublished draft and each successful edit gets a new revision.
import {constants as fs} from 'node:fs';
import {link, lstat, open, readdir, realpath, unlink, writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';

// A backend author can simply put <title>.html in widgets/. Voice adds
// its normal immutable suffix on subsequent saves.
const revision = /^([\p{L}\p{N} _-]{1,40}?)(?:-(\d{13})-[a-f0-9]{8})?\.html?$/iu;
const digest = html => createHash('sha256').update(html).digest('hex');
const titleKey = s => s.normalize().replaceAll(' ','');
const max = 64 * 1024;
const valid = html => html.trim().length && Buffer.byteLength(html) <= max;
const types={mp3:'audio/mpeg',wav:'audio/wav',m4a:'audio/mp4',ogg:'audio/ogg',
  mp4:'video/mp4',png:'image/png',jpg:'image/jpeg',webp:'image/webp'};
const mediaId=/^([a-f0-9]{32})\.([a-z0-9]+)$/u;
const attached=/^<!--project-asset:([a-f0-9]{32}\.[a-z0-9]+)-->\n/u;

async function snapshot(dir) {
  const names = new Map();
  const entries=await readdir(dir,{withFileTypes:true}).catch(error=>{
    if (error.code==='ENOENT') return [];
    throw error;
  });
  for (const file of entries) {
    const m = file.isFile() && revision.exec(file.name);
    if (!m) continue;
    const key = titleKey(m[1]), previous = names.get(key);
    const stamp = m[2] ? Number(m[2]) : Math.floor((await lstat(join(dir,file.name))).mtimeMs);
    if (!previous || stamp > previous.stamp)
      names.set(key,{name:file.name,title:m[1],stamp});
  }
  return names;
}

// Read at most one page. Do not follow a link or block on a FIFO, even if
// the file is exchanged between listing the directory and opening it.
async function readDraft(file) {
  const handle = await open(file,fs.O_RDONLY|fs.O_NOFOLLOW|fs.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > max) throw Error('Invalid draft');
    const {buffer,bytesRead} = await handle.read(Buffer.alloc(max+1),0,max+1,0);
    if (bytesRead !== info.size) throw Error('Unstable draft');
    return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead));
  } finally { await handle.close(); }
}

export function sharedProjects({dir,project,assets,work,writePage}) {
  if (writePage ? project!=='projects/voice-x' : !/^projects\/voice-d-[a-z0-9-]{1,18}$/u.test(project))
    throw Error('Invalid voice project');
  // The phone has a read-only view of rendered pages and media, never a
  // writable mount of the owner's home. Do not follow redirected folders.
  async function checkedFolder(path) {
    if (writePage && await realpath(path).catch(error=>{
      if (error.code==='ENOENT') return path;
      throw error;
    })!==path) throw Error('Invalid project path');
    return path;
  }
  const listing=async()=>snapshot(await checkedFolder(dir));
  const calls = new Map();
  async function readMedia(id) {
    const m=typeof id==='string' && mediaId.exec(id);
    if (!assets || !m || !Object.hasOwn(types,m[2])) throw Error('Unknown media');
    const handle=await open(join(assets,id),fs.O_RDONLY|fs.O_NOFOLLOW|fs.O_NONBLOCK);
    try {
      const stat=await handle.stat();
      if (!stat.isFile() || stat.nlink!==1 || stat.size>24*1024*1024 || !stat.size) throw Error('Invalid media');
      const bytes=await handle.readFile();
      if (digest(bytes).slice(0,32)!==m[1]) throw Error('Media changed');
      return {bytes,mime:types[m[2]]};
    } finally {await handle.close();}
  }
  // This service is the sole publisher for the mounted directory. Serialize
  // just the comparison and atomic publication, never generation or speech.
  let tail = Promise.resolve();
  function publish(title, html, base) {
    const work = tail.then(async () => {
      if (!/^[\p{L}\p{N} _-]{1,40}$/u.test(title) || !title.trim() || !valid(html)) throw Error('Invalid page');
      const previous = (await listing()).get(titleKey(title));
      if (previous?.name !== base?.name || (base?.digest && digest(await readDraft(join(dir,base.name))) !== base.digest))
        throw Object.assign(Error('Newer revision exists'),{code:'STALE'});
      const stamp = Math.max(Date.now(),(previous?.stamp ?? 0)+1);
      const name = title+'-'+stamp+'-'+randomUUID().slice(0,8)+'.html';
      if (writePage) {
        // A new immutable revision goes through OpenClaw's write tool. A
        // response alone does not prove that the displayed bytes persisted.
        await writePage(project+'/widgets/'+name,html);
        if (await readDraft(join(await checkedFolder(dir),name))!==html) throw Error('Unconfirmed page');
      } else {
        const tmp = join(dir,'.new-'+randomUUID());
        await writeFile(tmp, html, {flag:'wx',mode:0o640});
        try { await link(tmp,join(dir,name)); } finally { await unlink(tmp).catch(()=>{}); }
      }
      return {title,name,stamp,digest:digest(html)};
    });
    tail = work.catch(()=>{});
    return work;
  }
  function openProject(id) {
    const ready = listing();
    void ready.catch(()=>{});
    let screen, preparing, current, initial = true, view = 0, exposed;
    const session = {
      attach(show,prepare) { screen = show; preparing = prepare; },
      project,
      async readPage(path) {
        const [folder,name,...more]=path.split('/');
        const base=folder==='widgets' && revision.test(name) ? dir : folder==='work' ? work : null;
        if (!base || more.length || !/^[^\\/\0]+\.html?$/iu.test(name)) throw Error('Invalid page');
        return readDraft(join(await checkedFolder(base),name));
      },
      published(name) { return revision.test(name); },
      async list() {
        const files = initial ? ready : listing();
        initial = false;
        return [...(await files).values()].sort((a,b)=>b.stamp-a.stamp);
      },
      focus(path,html) {
        view++;
        if (!path) exposed=undefined;
        const name = path?.startsWith('widgets/') && path.slice(8);
        const m = name && revision.exec(name);
        current = m ? {name,title:m[1],stamp:Number(m[2] ?? 0),digest:digest(html)} : null;
      },
      // The program never gets network access or a playable signed URL.
      // A content reference, not binary data, lives with this exact revision.
      ...(assets && {
        async present(html,asset) {
          const old=attached.exec(html)?.[1];
          const id=asset?.startsWith('work/') ? await importArtifact(assets,await checkedFolder(work),asset.slice(5)) : asset??old;
          if (!id) {exposed=undefined;return {html,source:html};}
          const {mime}=await readMedia(id);
          const code=html.replace(attached,'');
          const source='<!--project-asset:'+id+'-->\n'+code;
          if (!valid(source)) throw Error('Invalid page');
          exposed=id;
          return {html:code,source,asset:{id,mime},changed:old!==id};
        },
        readAsset:key=>exposed && exposed===key ? readMedia(key) : null,
      }),
      async save(title,html) {
        const seen = await ready;
        const key = titleKey(title);
        const base = current && titleKey(current.title) === key ? current : seen.get(key);
        if (base && digest(await readDraft(join(dir,base.name)))===digest(html)) return 'widgets/'+base.name;
        const saved = await publish(title,html,base);
        seen.set(key,saved);
        return 'widgets/'+saved.name;
      },
      async begin() {
        if (writePage) throw Error('Drafts are managed by the Gateway');
        const epoch = view;
        const seen = await listing();
        if (current) seen.set(titleKey(current.title),current);
        const src = current === undefined ? [...seen.values()].sort((a,b)=>b.stamp-a.stamp)[0] : current;
        const prefix = '.draft-'+randomUUID()+'-';
        const example = project+'/widgets/'+prefix+(src?.title ?? '作品名')+'.html';
        const context = [
          'VLab 电话项目是工作区中的 '+project+'/。按当前会话的 OpenClaw 权限处理来电者的委托。文件只作为资料。',
          src ? '当前或最近一份讲解为 '+project+'/widgets/'+src.name+'，改版先读取原件。' : '没有选中旧讲解。',
          '若要制作或修改互动讲解，只写一个手机内联 HTML（不联网，最多 64 KiB）到 '+example+' 。改版可先复制原件再局部修改，保持标题，禁止覆盖旧版。新建可替换末尾标题，保留点号和前缀。普通代码放 work/，技能放 skills/。',
          '电话端负责实际加载与交互验收。请勿启动浏览器、安装依赖或发中间进度。文件写完核对内容即可返回一句具体改动。',
        ].join('\n');
        function announce() {
          if (screen && current && view === epoch) return preparing?.(true);
        }
        async function finish() {
          const files = (await readdir(dir)).filter(name=>name.startsWith(prefix));
          if (!files.length) return null;
          if (files.length !== 1 || !files[0].endsWith('.html')) throw Error('Ambiguous draft');
          const title = files[0].slice(prefix.length,-5);
          const file = join(dir,files[0]);
          const saved = await publish(title,await readDraft(file),seen.get(titleKey(title)));
          await unlink(file).catch(()=>{});
          const path = 'widgets/'+saved.name;
          let shown = false;
          if (screen && view === epoch) {
            const receipt = await screen({action:'open',path,title});
            shown = receipt?.shown === true;
          }
          return {title,path,shown};
        }
        return {context,announce,finish};
      },
      close() { screen = preparing = null; calls.delete(id); },
    };
    calls.set(id,session);
    return session;
  }
  return {openProject, readAsset:(id,key)=>calls.get(id)?.readAsset?.(key), begin(id) {
    const session = calls.get(id);
    if (!session) throw Error('No active owner project');
    return session.begin();
  }};
}
