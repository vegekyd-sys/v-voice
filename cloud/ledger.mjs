// Candidate only. Amounts are microcredits, not money. Missing prices are explicit.
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';

const units=value=>Number.isSafeInteger(value) && value>=0 && value<=1e12;
export function ledger(file) {
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS entries (
      tenant TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, delta INTEGER NOT NULL,
      detail TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(tenant,id)
    ) STRICT;`);
  const balance=tenant=>db.prepare('SELECT coalesce(sum(delta),0) AS balance FROM entries WHERE tenant=?').get(tenant).balance;
  const post=db.prepare('INSERT INTO entries(tenant,id,kind,delta,detail) VALUES(?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING');
  return {
    balance,close:()=>db.close(),
    credit(tenant,id,amount){
      if (!units(amount)||!amount||!/^[a-z0-9_-]{1,80}$/i.test(id)) throw Error('Invalid test credit');
      return post.run(tenant,'credit/'+id,'credit',amount,'{}').changes;
    },
    recent(tenant){return db.prepare('SELECT * FROM entries WHERE tenant=? ORDER BY rowid DESC LIMIT 20').all(tenant);},
    open(tenant,rates) {
      if (balance(tenant)<=0) throw Error('No trial balance');
      const id=randomUUID();
      const usage={audioBytes16k:0,ttsChars:0,ttsFailed:0,prompt:0,cached:0,completion:0,chatRequests:0,receipts:0,reportedUsdMicros:0};
      let done=false;
      return {
        id,usage,
        settle(){
          if (done) return;
          const {audioBytes16k,ttsChars,prompt,cached,completion}=usage;
          const quantities={asrSeconds:audioBytes16k/32000,ttsChars,prompt:prompt-cached,cached,completion};
          const missing=Object.keys(quantities).filter(k=>quantities[k]>0&&!units(rates[k]));
          const estimate=Object.entries(quantities).reduce((sum,[k,n])=>sum+(units(rates[k])?n*rates[k]:0),0);
          const cost=Math.ceil(estimate);
          if (!units(cost)) throw Error('Invalid estimate');
          const detail={usage,missing,unconfirmed:usage.chatRequests-usage.receipts,rates,cost,markup:2,trial:true};
          post.run(tenant,'call/'+id,'ultra',-2*cost,JSON.stringify(detail));
          done=true;
          return detail;
        }
      };
    }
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
