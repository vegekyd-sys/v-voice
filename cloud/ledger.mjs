import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {markup,quantities,validateProfile,models} from './catalog.mjs';

const units=value=>Number.isSafeInteger(value) && value>=0 && value<=1e12;
const hash=value=>createHash('sha256').update(value).digest('hex');
const decode=row=>row&&({...JSON.parse(row.profile),revision:row.revision});
const validId=id=>typeof id==='string' && /^[a-z0-9_-]{1,80}$/i.test(id);
const initialUsage=()=>({audioBytes16k:0,ttsChars:0,ttsFailed:0,prompt:0,cached:0,completion:0,
  chatRequests:0,receipts:0,reportedUsdMicros:0,inputTicks:0,outputBytes:0,images:0,frames:0});

export function ledger(file) {
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS entries (
      tenant TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, delta INTEGER NOT NULL,
      detail TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(tenant,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tenants (
      tenant TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS audit (
      tenant TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
      profile TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(tenant,revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pending (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, reserved INTEGER NOT NULL, detail TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_tenant ON pending(tenant);
    CREATE INDEX IF NOT EXISTS entries_created ON entries(tenant,created);
  `);
  const transaction=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try{const value=fn();db.exec('COMMIT');return value;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const balance=tenant=>db.prepare('SELECT coalesce(sum(delta),0) AS n FROM entries WHERE tenant=?').get(tenant).n;
  const held=(tenant,except='')=>db.prepare('SELECT coalesce(sum(reserved),0) AS n FROM pending WHERE tenant=? AND id<>?').get(tenant,except).n;
  const available=tenant=>balance(tenant)-held(tenant);
  const post=db.prepare('INSERT INTO entries(tenant,id,kind,delta,detail) VALUES(?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING');
  const tenantRow=id=>db.prepare('SELECT * FROM tenants WHERE tenant=?').get(id);
  const byHash=digest=>decode(db.prepare('SELECT profile,revision FROM tenants WHERE digest=?').get(digest));
  const tenants=()=>db.prepare('SELECT profile,revision FROM tenants ORDER BY tenant').all().map(decode);
  const profile=id=>decode(tenantRow(id));
  function save(input,action='save',bootstrapDigest){
    return transaction(()=>{
      const row=tenantRow(input.tenant);
      if(row&&action==='bootstrap')return decode(row);
      if(!row&&!['create','bootstrap'].includes(action))throw Error('租户不存在');
      if(row&&action==='create')throw Error('租户 ID 已存在');
      if(row&&row.revision!==input.revision)throw Error('配置已更新，请刷新后重试');
      const cfg=validateProfile(action==='rotate'?decode(row):input);
      const token=action==='create'||action==='rotate'?randomBytes(32).toString('hex'):undefined;
      const digest=token?hash(token):row?.digest??bootstrapDigest;
      if(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))throw Error('站点凭据无效');
      const revision=(row?.revision??0)+1;
      const json=JSON.stringify(cfg);
      db.prepare(`INSERT INTO tenants VALUES(?,?,?,?) ON CONFLICT(tenant)
        DO UPDATE SET digest=excluded.digest,profile=excluded.profile,revision=excluded.revision`).run(cfg.tenant,digest,json,revision);
      db.prepare('INSERT INTO audit(tenant,revision,action,profile) VALUES(?,?,?,?)').run(cfg.tenant,revision,action,json);
      return {...cfg,revision,...(token?{token}:{})};
    });
  }
  function adjust(tenant,id,delta,note=''){
    if(!validId(tenant)||!validId(id)||!units(Math.abs(delta))||!delta||typeof note!=='string'||note.length>120)
      throw Error('请检查充值单号、金额和备注');
    return transaction(()=>{
      const key='credit/'+id;
      const existing=db.prepare('SELECT delta FROM entries WHERE tenant=? AND id=?').get(tenant,key);
      if(existing){
        if(existing.delta!==delta)throw Error('同一单号已按其他金额入账');
        return 0;
      }
      if(delta<0&&available(tenant)+delta<0)throw Error('调整金额超过可用余额');
      if(!Number.isSafeInteger(balance(tenant)+delta))throw Error('余额超出可记录范围');
      return post.run(tenant,key,delta>0?'credit':'adjustment',delta,JSON.stringify({note})).changes;
    });
  }
  function finish(row,status){
    const detail=JSON.parse(row.detail);
    const charged=Math.min(detail.cost*markup,Math.max(0,balance(row.tenant)-held(row.tenant,row.id)));
    const final={...detail,status,shortfall:detail.cost*markup-charged};
    post.run(row.tenant,'call/'+row.id,row.kind,-charged,JSON.stringify(final));
    db.prepare('DELETE FROM pending WHERE id=?').run(row.id);
    return final;
  }
  function open(tenant,rates,kind='ultra',revision=0,route) {
    if(!Object.hasOwn(models,kind))throw Error('Unknown model');
    const id=randomUUID(),usage=initialUsage(),started=Date.now();
    const snapshot={...rates};
    const detail=()=>{
      const qty=quantities(kind,usage);
      const missing=Object.keys(qty).filter(k=>qty[k]>0&&!units(snapshot[k]));
      // Integer ticks avoid rounding an exact microcredit up because of
      // fractional PCM seconds. 96,000 is divisible by both sample byte rates.
      const ticks=Object.entries(qty).reduce((sum,[k,n])=>
        sum+BigInt(Math.round(n*96000))*BigInt(units(snapshot[k])?snapshot[k]:0),0n);
      const cost=Number((ticks+95999n)/96000n);
      if(!Number.isSafeInteger(cost*markup)||cost<0)throw Error('Invalid estimate');
      return {route,usage,qty,missing,unconfirmed:usage.chatRequests-usage.receipts,rates:snapshot,
        revision,cost,markup,trial:true,started,durationMs:Date.now()-started};
    };
    transaction(()=>{
      // Reserve a complete fixed-price search before contacting the provider.
      // The usage counter is updated only on success. Failed searches release it.
      const reserve=kind==='images'?snapshot.images*markup:0;
      if(available(tenant)<Math.max(1,reserve))throw Error('No trial balance');
      db.prepare('INSERT INTO pending VALUES(?,?,?,?,?)').run(id,tenant,kind,reserve,JSON.stringify(detail()));
    });
    let done=false;
    return {id,usage,
      checkpoint(){
        if(done)return false;
        return transaction(()=>{
          const current=detail(),charge=current.cost*markup;
          const remaining=Math.max(0,balance(tenant)-held(tenant,id));
          const written=db.prepare('UPDATE pending SET reserved=?,detail=? WHERE id=?').run(Math.min(remaining,charge),JSON.stringify(current),id);
          return written.changes===1&&remaining>charge;
        });
      },
      settle(status='complete'){
        if(done)return;
        const entry=transaction(()=>finish({tenant,id,kind,detail:JSON.stringify(detail())},status));
        done=true;
        return entry;
      }};
  }
  function statement(tenant,{before=Number.MAX_SAFE_INTEGER,limit=50,from='0000-01-01',to='9999-12-31'}={}){
    if(!Number.isSafeInteger(before)||!Number.isInteger(limit)||limit<1||limit>1000||
        ![from,to].every(v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v))||to<from)throw Error('请检查日期和分页');
    const range=[tenant,from,to+' 23:59:59'];
    const where=' FROM entries WHERE tenant=? AND created BETWEEN ? AND ?';
    const entries=db.prepare('SELECT rowid AS seq,*'+where+' AND rowid<? ORDER BY rowid DESC LIMIT ?').all(...range,before,limit+1);
    const more=entries.length>limit;
    if(more)entries.pop();
    const summary=db.prepare(`SELECT kind,count(*) AS count,sum(delta) AS delta,
      sum(coalesce(json_extract(detail,'$.cost'),0)) AS cost,
      sum(coalesce(json_extract(detail,'$.shortfall'),0)) AS shortfall,
      sum(CASE WHEN json_extract(detail,'$.unconfirmed')>0 OR json_extract(detail,'$.usage.ttsFailed')>0
        OR json_array_length(detail,'$.missing')>0 OR json_extract(detail,'$.status')='interrupted'
        OR json_extract(detail,'$.shortfall')>0 THEN 1 ELSE 0 END) AS review`+where+' GROUP BY kind').all(...range);
    return {summary,entries:entries.map(r=>({...r,detail:JSON.parse(r.detail)})),next:more?entries.at(-1).seq:null};
  }
  return {
    balance,available,held,open,profile,byHash,tenants,adjust,statement,close:()=>db.close(),
    bootstrap(account){return save({tenant:account.tenant,name:account.name||account.tenant,enabled:true,
      concurrency:account.concurrency??1,models:account.models??['ultra'],rates:account.rates},'bootstrap',account.sha256);},
    create:input=>save(input,'create'),update:input=>save(input),rotate:input=>save(input,'rotate'),
    audit:tenant=>db.prepare('SELECT revision,action,created,profile FROM audit WHERE tenant=? ORDER BY revision DESC LIMIT 25')
      .all(tenant).map(row=>({...row,profile:JSON.parse(row.profile)})),
    // Only the single service owner calls this at boot. Read-only CLI clients never do.
    recover:()=>transaction(()=>db.prepare('SELECT * FROM pending').all().map(row=>finish(row,'interrupted')).length),
    pending:tenant=>db.prepare('SELECT kind,reserved FROM pending WHERE tenant=?').all(tenant),
    credit(tenant,id,amount){if(!units(amount)||!amount)throw Error('Invalid test credit');return adjust(tenant,id,amount);},
    recent(tenant){return db.prepare('SELECT * FROM entries WHERE tenant=? ORDER BY rowid DESC LIMIT 20').all(tenant);},
  };
}
export function metered(providers,usage) {
  return {...providers,
    createAsr(options) {
      const asr=providers.createAsr(options);
      const append=asr.append.bind(asr);
      asr.append=pcm=>{append(pcm);usage.audioBytes16k+=pcm.byteLength;};
      return asr;
    },
    async *chat(options) {
      usage.chatRequests++;
      let received=false;
      for await (const part of providers.chat(options)) {
        if (part.type==='usage'&&!received) {
          const {prompt_tokens:p,completion_tokens:c,prompt_tokens_details,cost}=part.usage;
          const cached=prompt_tokens_details?.cached_tokens??0;
          if (units(p)&&units(c)&&units(cached)&&cached<=p) {
            usage.prompt+=p; usage.completion+=c; usage.cached+=cached; usage.receipts++; received=true;
            if (Number.isFinite(cost)&&cost>=0) usage.reportedUsdMicros+=Math.round(cost*1e6);
          }
        }
        yield part;
      }
    },
    async speak(text,options) {
      try {
        await providers.speak(text,options);
        usage.ttsChars+=Array.from(text).length;
      } catch(error) {usage.ttsFailed++;throw error;}
    }
  };
}
