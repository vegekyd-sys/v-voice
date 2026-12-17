// The teaching catalog opts in once per store; individual trials still work for private catalogs. The browser keeps a random HttpOnly cookie.
// Operators only see request metadata. Anonymous reading and teaching require an explicit public release.
import {randomBytes,createHash} from 'node:crypto';
import {readFile,writeFile,rename,mkdir,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {lessonIdValid} from './lesson-store.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const read = async path => {try{return JSON.parse(await readFile(path,'utf8'));}catch{return null;}};
const save = async (path,val) => {
  const temp = path+'.'+randomBytes(8).toString('hex');
  await writeFile(temp,JSON.stringify(val),{mode:0o600,flag:'wx'});
  await rename(temp,path);
};
export function trial(store,id){
  if(!lessonIdValid(id))throw Error('无效课程');
  const root=join(store.dir,id,'.trial'), file=join(root,'window.json');
  const windowFor=async lesson=>{
    const w=await read(file);
    return w && lesson?.id===id && lesson.status==='published' && lesson.publishedAt===w.version && (w.public===true || w.until>Date.now())? w:null;
  };
  const name='v_trial_'+id;
  function device(req){
    const raw=req?.headers?.cookie?.split(/;\s*/).find(s=>s.startsWith(name+'='))?.slice(name.length+1);
    return /^[a-f0-9]{64}$/.test(raw||'')?digest(raw):null;
  }
  async function list(w){
    const rows=[];
    for(const f of await readdir(root)){
      if(!/^[0-9a-f]{64}$/.test(f))continue;
      const r=await read(join(root,f));
      if(r?.epoch===w.epoch && !r.allowed && r.at>Date.now()-600000)rows.push({...r,f});
    }
    return rows;
  }
  return {
    async enable({open=false}={}){
      const lesson=await store.published(id);
      if(!lesson?.publishedAt)throw Error('请先发布');
      await mkdir(root,{recursive:true,mode:0o700});
      const until=open?null:Date.now()+86400000;
      await save(file,{public:open,version:lesson.publishedAt,until,epoch:randomBytes(16).toString('hex')});
      return open?{public:true,rev:lesson.rev}:{until:new Date(until)};
    },
    async pending(approve){
      const w=await windowFor(await store.published(id));
      if(!w)throw Error('未开启试课或已过期');
      const rows=await list(w);
      if(approve){
        const r=rows.find(r=>r.at===Number(approve));
        if(!r||rows.filter(a=>a.at===r.at).length!==1)throw Error('请核对申请时间');
        await save(join(root,r.f),{...r,allowed:true});
        return {ok:true};
      }
      return rows.map(({at,browser})=>({at,time:new Date(at),browser}));
    },
    async allowed(req,lesson){
      // Callers supply only the live snapshot, never an edited draft or an archived edition.
      if (lesson?.id===id && lesson.status==='published' && lesson.publishedAt &&
          lesson.publishedRev===lesson.rev && (await store.config()).publicCatalog===true) return true;
      const w=await windowFor(lesson);
      if(w?.public===true)return true;
      const d=device(req);
      if(!d)return false;
      const r=w&&await read(join(root,d));
      return !!(r?.allowed && r.epoch===w.epoch);
    },
    async handle(req,res,path,base,lesson){
      if ((await store.config()).publicCatalog===true) return false;
      const w=await windowFor(lesson);
      if(!w || w.public===true)return false;
      res.setHeader('cache-control','no-store');
      res.setHeader('X-Frame-Options','DENY');
      if(req.method==='POST'){
        if((await list(w)).length>=32){res.writeHead(429);res.end();return true;}
        const raw=randomBytes(32).toString('hex');
        const ua=String(req.headers['user-agent']);
        const browser=(ua.match(/Android|iPad|iPhone|Windows|Macintosh|Linux/)||['Web'])[0]+' '+(ua.match(/Lark|Feishu|Edg|Chrome|Safari|Firefox/i)||[''])[0];
        await save(join(root,digest(raw)),{at:Date.now(),browser,epoch:w.epoch});
        res.setHeader('Set-Cookie',name+'='+raw+'; HttpOnly; Secure; SameSite=Lax; Path='+base+'/; Max-Age=86400');
        res.writeHead(204);res.end();return true;
      }
      const d=device(req), r=d&&await read(join(root,d));
      const pending=r?.epoch===w.epoch && r.at>Date.now()-600000 && !r.allowed;
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      res.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>V Voice · 试课</title>
<style>body{margin:14vh auto;max-width:440px;padding:2rem;font:17px/1.7 system-ui;color:#23344d;background:#f9f8f4}b{color:#6250cb}button{background:#5945be;color:white;padding:14px 25px;border:0;border-radius:24px;font:inherit;cursor:pointer}</style>
<b>V Voice　/　教学版</b><h1>${pending?'等候试课授权':'申请这堂课的试用权限'}</h1>
${pending?'<p>请在原飞书群里告诉 V 已申请及所用浏览器。保持本页打开，通过后会自动进入。申请 10 分钟内有效。</p><script>setTimeout(()=>location.reload(),4000)</script>':
'<p>仅限本浏览器预览和体验这一堂课，不开放其他课程或个人通话。</p><button>申请试课</button><script>document.querySelector("button").onclick=async function(){this.disabled=true;const r=await fetch("'+base+'/trial/'+id+'",{method:"POST"});if(r.ok)location.reload();else this.textContent="请稍后重试"}</script>'}</html>`);
      return true;
    }
  };
}
