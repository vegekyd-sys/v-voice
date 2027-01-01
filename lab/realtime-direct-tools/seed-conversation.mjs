// One stream, one call. Only confirmed microphone turns and their completed
// playouts enter this short ASR window. It never sees a chat prompt, a tool
// envelope, account history, a microphone draft or an unplayed continuation.
import {randomUUID} from 'node:crypto';

const user=text=>({role:'user',content:[{type:'input_text',text}]});
const assistant=text=>({role:'assistant',content:[{type:'text',text}]});
const LIMIT=640; // UTF-8 bytes of text, well under the 800-token context limit.
const tail=value=>{
  if (typeof value!=='string') return '';
  return Array.from(value.slice(-250).toWellFormed().trim()).slice(-108).join('');
};

export class SeedConversation {
  constructor({ready,publish,report,background}) {
    Object.assign(this,{ready,publish,report,background});
    this.turns=[];
    this.last='[]';
  }

  caller(value) {
    if (this.disabled) return;
    const text=tail(value);
    if (!text) return;
    // One refresh after a normal reply. While V is still speaking keep
    // using the last complete exchange. If the caller continues without a
    // reply, advance the context from their confirmed words instead.
    const previous=this.turns.at(-1);
    this.turns.push({text});
    if (this.turns.length>3) this.turns.shift();
    if (previous && !previous.reply) this.changed();
  }

  played(value) {
    const turn=this.turns.at(-1);
    if (!turn || turn.reply || this.disabled) return;
    const text=tail(value);
    if (!text) return;
    turn.reply=text;
    this.changed();
  }

  context() {
    const rows=[];
    let left=LIMIT-Buffer.byteLength(this.background);
    // Prefer the latest exchanges. Keep a question if its reply is too
    // long, but never an orphaned answer from an older turn.
    for (let i=this.turns.length-1;i>=0;--i) {
      const {text,reply}=this.turns[i];
      const size=Buffer.byteLength(text);
      if (size>left) break;
      left-=size;
      if (reply) {
        const bytes=Buffer.byteLength(reply);
        if (bytes<=left) rows.unshift(assistant(reply));
        left-=bytes;
      }
      rows.unshift(user(text));
    }
    if (rows.length && this.background) rows.unshift(user(this.background));
    return rows;
  }

  changed() {
    this.dirty=true;
    this.flush();
  }

  // Metadata is optional. Never block PCM, a final, or Ultra on an ACK.
  // Do not change the hints under an active item. Coalesce updates until
  // the previous one has been acknowledged and the microphone is between items.
  flush() {
    if (this.disabled || !this.dirty || this.pending || !this.ready()) return;
    this.dirty=false;
    const context=this.context(),key=JSON.stringify(context);
    if (key===this.last) return;
    this.last=key;
    const id=randomUUID();
    this.pending={id,at:performance.now()};
    this.timer=setTimeout(()=>this.disable(),2500);
    this.timer.unref?.();
    try {
      this.publish(id,context);
      this.note('sent');
    } catch { this.disable(); }
  }

  receive(event) {
    if (!this.pending) return false;
    if (event.type==='session.updated') {
      const ms=Math.round(performance.now()-this.pending.at);
      clearTimeout(this.timer);
      this.pending=null;
      this.note('applied',ms);
      this.flush();
      return true;
    }
    // Do not swallow transcription, authentication or unrelated errors.
    if (event.type==='error' && event.error?.event_id===this.pending.id) {
      this.disable();
      return true;
    }
    return false;
  }

  note(kind,ms) {
    try { this.report?.({stage:'ultra-asr-seed-context',kind,ms}); } catch {}
  }

  clear() {
    this.turns.length=0;
    if (!this.disabled) this.changed();
  }

  disable() {
    this.close();
    this.note('disabled');
  }

  close() {
    clearTimeout(this.timer);
    this.pending=null;
    this.disabled=true;
    this.turns.length=0;
    this.last='[]';
  }
}
