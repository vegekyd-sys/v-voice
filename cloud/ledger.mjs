import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {markup,quantities,validateProfile,models} from './catalog.mjs';
import {apiCost,apiQuantities,apiTariff,apiRates,apiKeys} from './api-prices.mjs';

const units=value=>Number.isSafeInteger(value) && value>=0 && value<=1e12;
const hash=value=>createHash('sha256').update(value).digest('hex');
const decode=row=>row&&({...JSON.parse(row.profile),revision:row.revision});
const validId=id=>typeof id==='string' && /^[a-z0-9_-]{1,80}$/i.test(id);
export const initialUsage=()=>({audioBytes16k:0,ttsChars:0,ttsFailed:0,prompt:0,cached:0,completion:0,
  chatRequests:0,receipts:0,reportedUsdMicros:0,inputTicks:0,outputBytes:0,images:0,frames:0});

export function ledger(file,{trial=true}={}) {
  if(typeof trial!=='boolean')throw Error('Invalid wallet mode');
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS wallet_mode(id INTEGER PRIMARY KEY CHECK(id=1),trial INTEGER NOT NULL) STRICT;
  `);
  // Pre-portal databases were always trials. There is no conversion from
  // trial credits (including sandbox purchases) to a real-money balance.
  const old=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get();
  db.prepare('INSERT OR IGNORE INTO wallet_mode VALUES(1,?)').run(old?1:Number(trial));
  if(db.prepare('SELECT trial FROM wallet_mode').get().trial!==Number(trial)){
    db.close();
    throw Error('Billing mode mismatch. Use a separate database.');
  }
  db.exec(`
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
    CREATE TABLE IF NOT EXISTS billing_reviews (
      tenant TEXT NOT NULL, entry TEXT NOT NULL, reserved INTEGER NOT NULL,
      decision TEXT, operator TEXT, note TEXT, decided TEXT,
      PRIMARY KEY(tenant,entry)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS open_reviews ON billing_reviews(tenant,decision);
    -- Older releases debited a provisional amount. Never debit those rows twice.
    INSERT OR IGNORE INTO billing_reviews(tenant,entry,reserved)
      SELECT tenant,id,0 FROM entries WHERE id LIKE 'call/%' AND (
        json_extract(detail,'$.unconfirmed')>0 OR json_extract(detail,'$.usage.ttsFailed')>0
        OR json_array_length(detail,'$.missing')>0 OR json_extract(detail,'$.status')='interrupted'
        OR json_extract(detail,'$.shortfall')>0);
  `);
  let writing=false;
  const transaction=fn=>{
    // The caller owns the outer transaction (e.g. order approval + credit).
    if(writing)return fn();
    db.exec('BEGIN IMMEDIATE');
    writing=true;
    try{const value=fn();if(value?.then)throw Error('Expected synchronous transaction');db.exec('COMMIT');return value;}
    catch(error){db.exec('ROLLBACK');throw error;}
    finally{writing=false;}
  };
  const balance=tenant=>db.prepare('SELECT coalesce(sum(delta),0) AS n FROM entries WHERE tenant=?').get(tenant).n;
  const reviewHold=tenant=>db.prepare('SELECT coalesce(sum(reserved),0) AS n FROM billing_reviews WHERE tenant=? AND decision IS NULL').get(tenant).n;
  const held=(tenant,except='')=>reviewHold(tenant)+db.prepare('SELECT coalesce(sum(reserved),0) AS n FROM pending WHERE tenant=? AND id<>?').get(tenant,except).n;
  const available=tenant=>balance(tenant)-held(tenant);
  const post=db.prepare('INSERT INTO entries(tenant,id,kind,delta,detail) VALUES(?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING');
  function record(tenant,id,kind,delta,detail){
    if(!Number.isSafeInteger(delta)||!Number.isSafeInteger(balance(tenant)+delta))throw Error('积分金额超出范围');
    // A verified refund can exceed unspent credits. Block new calls until
    // the negative balance clears rather than keeping already refunded value.
    if(delta<0&&kind!=='reversal'&&-delta>available(tenant))throw Error('可用余额不足');
    if(post.run(tenant,id,kind,delta,JSON.stringify(detail)).changes!==1)throw Error('流水号重复');
  }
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
      if(row&&action==='save'&&decode(row).tariff&&input.tariff===undefined)
        throw Error('请刷新后明确选择计费方式');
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
  function adjust(tenant,id,delta,note='',operator=''){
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
      return post.run(tenant,key,delta>0?'credit':'adjustment',delta,JSON.stringify({note,operator})).changes;
    });
  }
  function finish(row,status){
    const detail=JSON.parse(row.detail);
    const expected=detail.cost*markup;
    const covered=Math.min(expected,Math.max(0,balance(row.tenant)-held(row.tenant,row.id)));
    const uncertain=detail.unconfirmed>0||detail.missing?.length>0||detail.usage.ttsFailed>0||
      status==='interrupted'||(expected>0&&['provider-error','accounting','setup-failed'].includes(status));
    const charged=uncertain?0:covered;
    const final={...detail,status,shortfall:expected-covered,deferred:uncertain?covered:0};
    const id='call/'+row.id;
    if(post.run(row.tenant,id,row.kind,-charged,JSON.stringify(final)).changes!==1)throw Error('重复通话');
    if(uncertain||final.shortfall>0)db.prepare('INSERT INTO billing_reviews(tenant,entry,reserved) VALUES(?,?,?)')
      .run(row.tenant,id,final.deferred);
    db.prepare('DELETE FROM pending WHERE id=?').run(row.id);
    return final;
  }
  function open(tenant,rates,kind='ultra',revision=0,route,meter,tariff) {
    if(!Object.hasOwn(models,kind)||kind==='reactions')throw Error('Unknown call or search');
    if(tariff!=null&&tariff!==apiTariff)throw Error('不支持的价目表版本');
    const id=randomUUID(),usage=initialUsage(),started=Date.now();
    const withReactions=kind!=='images'&&apiKeys(['reactions']).every(k=>rates?.[k]!=null);
    const snapshot=tariff?apiRates(withReactions?[kind,'reactions']:[kind]):{...rates};
    let connected;
    const detail=()=>{
      const now=Date.now();
      if(tariff){
        if(kind!=='images')usage.connectedMs=connected===undefined?0:Math.max(0,now-connected);
        const qty={...apiQuantities(kind,usage),...usage.reactionUnits},cost=apiCost(qty);
        if(!Number.isSafeInteger(cost*markup))throw Error('Invalid estimate');
        return {tariff,route,meter,usage,qty,missing:[],unconfirmed:usage.chatRequests-usage.receipts,
          rates:snapshot,revision,cost,markup,trial,started,durationMs:Math.max(0,now-started),connected};
      }
      const qty={...quantities(kind,usage),...usage.reactionUnits};
      const missing=Object.keys(qty).filter(k=>qty[k]>0&&!units(snapshot[k]));
      // Integer ticks avoid rounding an exact microcredit up because of
      // fractional PCM seconds. 96,000 is divisible by both sample byte rates.
      const ticks=Object.entries(qty).reduce((sum,[k,n])=>
        sum+BigInt(Math.round(n*96000))*BigInt(units(snapshot[k])?snapshot[k]:0),0n);
      const cost=Number((ticks+95999n)/96000n);
      if(!Number.isSafeInteger(cost*markup)||cost<0)throw Error('Invalid estimate');
      return {route,meter,usage,qty,missing,unconfirmed:usage.chatRequests-usage.receipts,rates:snapshot,
        revision,cost,markup,trial,started,durationMs:Date.now()-started};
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
      connected(){connected??=Date.now();},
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
  function decide(tenant,id,decision,note,operator){
    if(!['waive','confirm'].includes(decision)||typeof note!=='string'||!note.trim()||note.length>160||!operator)throw Error('请注明核对依据');
    return transaction(()=>{
      const row=db.prepare(`SELECT r.reserved,r.decision,e.delta,e.kind FROM billing_reviews r JOIN entries e
        ON e.tenant=r.tenant AND e.id=r.entry WHERE r.tenant=? AND r.entry=?`).get(tenant,id);
      if(!row)throw Error('没有这笔待核对的账单');
      if(row.decision) {
        if(row.decision!==decision)throw Error('该记录已处理');
        return {posted:false};
      }
      const change=(decision==='waive'?-row.delta:-row.reserved)||0;
      db.prepare(`UPDATE billing_reviews SET decision=?,operator=?,note=?,decided=CURRENT_TIMESTAMP,reserved=0
        WHERE tenant=? AND entry=?`).run(decision,operator,note.trim(),tenant,id);
      if(change)record(tenant,'review/'+id,'review',change,{source:id,model:row.kind,decision,operator});
      return {posted:true,change};
    });
  }
  function reviews({tenant,before=Number.MAX_SAFE_INTEGER,limit=50,closed=false}={}){
    if(!Number.isSafeInteger(before)||!Number.isInteger(limit)||limit<1||limit>100)throw Error('请检查分页');
    const list=db.prepare(`SELECT r.*,e.rowid AS seq,e.kind,e.delta,e.detail,e.created FROM billing_reviews r
      JOIN entries e ON r.entry=e.id AND r.tenant=e.tenant
      WHERE (? IS NULL OR r.tenant=?) AND (r.decision IS NOT NULL)=? AND e.rowid<? ORDER BY e.rowid DESC LIMIT ?`)
      .all(tenant??null,tenant??null,closed?1:0,before,limit+1);
    const more=list.length>limit;
    if(more)list.pop();
    return {rows:list.map(r=>({...r,detail:JSON.parse(r.detail)})),next:more?list.at(-1).seq:null};
  }
  function statement(tenant,{before=Number.MAX_SAFE_INTEGER,limit=50,from='0000-01-01',to='9999-12-31',kind=''}={}){
    if(!Number.isSafeInteger(before)||!Number.isInteger(limit)||limit<1||limit>1000||
        ![from,to].every(v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v))||to<from)throw Error('请检查日期和分页');
    if(kind&&!Object.hasOwn(models,kind)&&!['credit','adjustment','review','reversal','direct'].includes(kind))throw Error('请选择服务');
    // A later waiver or confirmation belongs to the same service for
    // reporting. Keep its own posting date and never count it as another call.
    const byModel=Object.hasOwn(models,kind);
    const range=[tenant,from,to+' 23:59:59',...(byModel?[kind,kind]:kind?[kind]:[])];
    const where=` FROM entries e LEFT JOIN billing_reviews r ON r.tenant=e.tenant AND r.entry=e.id
      WHERE e.tenant=? AND created BETWEEN ? AND ?`+(byModel?
      " AND (e.kind=? OR (e.kind IN ('review','direct') AND json_extract(e.detail,'$.model')=?))":kind?' AND e.kind=?':'');
    const entries=db.prepare(`SELECT e.rowid AS seq,e.*,r.entry AS review,r.reserved,r.decision,r.decided`+where+
      ' AND e.rowid<? ORDER BY e.rowid DESC LIMIT ?').all(...range,before,limit+1);
    const more=entries.length>limit;
    if(more)entries.pop();
    const grouped=db.prepare(`SELECT kind,count(*) AS count,sum(delta) AS delta,
      CASE WHEN kind='review' THEN json_extract(e.detail,'$.model') END AS service,
      sum(coalesce(json_extract(detail,'$.cost'),0)) AS cost,
      sum(coalesce(json_extract(detail,'$.shortfall'),0)) AS shortfall,
      sum(CASE WHEN r.entry IS NOT NULL AND r.decision IS NULL THEN 1 ELSE 0 END) AS review`+where+' GROUP BY kind,service').all(...range);
    const summary=[],totals=new Map();
    for(const {service,...row} of grouped){
      summary.push(row);
      const key=service??row.kind;
      if(!Object.hasOwn(models,key))continue;
      const total=totals.get(key)??{kind:key,count:0,cost:0,delta:0,correction:0,shortfall:0,review:0};
      if(service)total.correction+=row.delta;
      else Object.assign(total,row);
      totals.set(key,total);
    }
    const serviceTotals=[...totals.values()].map(r=>({...r,net:r.delta+r.correction}));
    return {summary,serviceTotals,entries:entries.map(r=>({...r,detail:JSON.parse(r.detail)})),next:more?entries.at(-1).seq:null};
  }
  return {
    // Private store for authenticated portal operations. Never serialize it.
    store:{db,transaction,record},trial,decide,reviews,reviewHold,
    balance,available,held,open,profile,byHash,tenants,adjust,statement,close:()=>db.close(),
    bootstrap(account){return save({tenant:account.tenant,name:account.name||account.tenant,enabled:true,
      concurrency:account.concurrency??1,models:account.models??['ultra'],rates:account.rates,tariff:account.tariff},'bootstrap',account.sha256);},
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
