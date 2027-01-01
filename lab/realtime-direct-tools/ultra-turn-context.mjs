// Call-local observations for Ultra. No timers, identity decisions or control
// of the audio path. Recognizer sample offsets describe gaps on the *mic*;
// server receipt times order finals relative to device playback reports.
const seconds = ms => (ms / 1000).toFixed(2);
const tail = text => Array.from(text).slice(-40).join('');
const valid = ms => Number.isFinite(ms) && ms >= 0;
const limit = 6;

export class TurnContext {
  constructor(now) {
    this.now = now;
    this.origin = now();
    this.reset();
  }

  reset() {
    this.turns = new WeakMap();
    this.previewTimes = new WeakMap();
    this.last = this.line = undefined;
  }

  stamp() { return Math.max(0, this.now() - this.origin); }

  sample({start, end}, draft = false) {
    const row = {at:this.stamp(), draft};
    if (valid(start) && valid(end) && end > start) {
      row.end = end;
      // A missing start offset is represented by 0 even late in a call.
      if (start > 0 && valid(this.last?.end)) row.gap = start - this.last.end;
    }
    return row;
  }

  // The handoff path renders the same offer again after the model returns.
  // Its receive time belongs to the offer, never the time of comparison.
  // Re-evaluate the rest, including playout and the microphone gap.
  preview(message, span) {
    const row=this.sample(span,true);
    if (message) {
      const at=this.previewTimes.get(message);
      if (at==null) this.previewTimes.set(message,row.at);
      else row.at=at;
    }
    return row;
  }

  // A correction can discard or resegment words. Only carry forward
  // boundaries we can still map to this exact message.
  remember(message, prior, text, span) {
    const rows = prior && message.content.startsWith(prior.content) &&
      message.content.endsWith(text) && message.content.length >= prior.content.length + text.length
      ? this.turns.get(prior) : null;
    this.last = this.sample(span);
    this.last.offset = message.content.length - text.length;
    this.turns.set(message, [...(rows ?? []), this.last].slice(-limit));
  }

  waiting(message) {
    const row = this.turns.get(message)?.at(-1);
    if (row && row === this.last) row.waited = true;
  }

  // Sending PCM invalidates the old bookmark but is not proof of playout.
  sent(id) {
    if (id && this.line?.id !== id) this.line = {id};
  }

  playback(id, playing, drainedText) {
    const line = this.line;
    if (!line || line.id !== id) return;
    if (playing) {
      line.begin ??= this.stamp();
      line.stop = undefined;
    } else if (line.begin != null) {
      line.stop = this.stamp();
      if (!line.cut && drainedText) line.played = tail(drainedText);
    }
  }

  cursor(id, paused, playedMs) {
    const line = this.line;
    if (!line || id !== line.id || line.cut || line.stop != null || !valid(playedMs)) return;
    line.pause = paused ? {at:this.stamp(), ms:playedMs} : null;
  }

  cut(id, playedText) {
    const line = this.line;
    if (!line || line.id !== id || line.cut) return;
    line.cut = true;
    line.played = typeof playedText === 'string' ? tail(playedText) : undefined;
  }

  playout(position) {
    const line = this.line;
    if (!line || position?.responseId && position.responseId !== line.id) return;
    const active = !line.cut && line.stop == null;
    const prefix = line.begin != null ? 'V 于 '+seconds(line.begin)+' 秒开始播放' : 'V 已下发音频，起播未确认';
    const edge = line.pause ? '，'+seconds(line.pause.at)+' 秒暂停在 '+line.pause.ms+' 毫秒处' : '';
    const state = line.stop != null ? '，'+seconds(line.stop)+' 秒停播，之后未再播' :
      line.cut ? '，已请求截断' : '';
    const text = active && position?.responseId === line.id ? position.playedText : line.played;
    const where = typeof text === 'string' ? (text ? '，估计播到「'+tail(text)+'」' : '，尚无已播文字') :
      '，播到哪里未知';
    return {at:line.pause?.at ?? line.stop ?? line.begin ?? this.stamp(), text:'【'+prefix+edge+state+where+'】'};
  }

  describe(row, previous, latest) {
    const gap = row.gap != null ? (row.gap < 0 ? '，拾音重叠 ' : '，拾音间隔 ')+seconds(Math.abs(row.gap))+' 秒' :
      previous ? '，距上次收稿 '+seconds(row.at-previous.at)+' 秒' : '';
    return '【'+(latest ? '本次' : '')+(row.draft ? '暂稿 ' : '定稿 ')+seconds(row.at)+' 秒'+gap+(row.waited ? '，V 随后选择静听' : '')+'】';
  }

  // A short playout review has no access to the full room instructions.
  // Repeat the uncertainty there. For a revision with two cleanly mapped
  // microphone intervals, distinguish the earlier words from the new ones.
  // Do not peel a suffix off a speaker tag, correction or quotation hint.
  observation(message, position, reading) {
    const rows=this.turns.get(message);
    if (!rows?.length) return;
    const previous=rows.at(-2), last=rows.at(-1);
    const summary=[this.playout(position)?.text,'【声源标记是估计，可能换标或混同，不代表在对谁说话。】',
      this.describe(last,previous)].filter(Boolean).join('');
    if (rows.length!==2 || !(last.gap>0) || last.offset<=0 || reading!==message.content) return {summary};
    const earlier=reading.slice(0,last.offset);
    const latest=reading.slice(last.offset);
    return earlier && latest ? {summary,earlier,latest} : {summary};
  }

  // Decorate only a disposable request. Preserve all speaker/language cues.
  // Never distribute a single timestamp over guessed speaker boundaries.
  render(content, {message, draft, prior, parts, position, lead='', progressIncluded=false}) {
    const rows = draft ? [...(this.turns.get(prior) ?? []), this.preview(message,draft)].slice(-limit) :
      this.turns.get(message);
    if (typeof content !== 'string') return content;
    if (!rows?.length) return lead+content;
    // The first live overlap already gets position and the unspoken
    // tail through answerNote. Keep its short draft and final identical.
    // The concurrent playout review receives microphone timing. On a
    // real pause, correction or follow-up also show the full timeline.
    if (progressIncluded && position?.responseId && position.responseId===this.line?.id &&
        !this.line.pause && this.line.stop==null && !this.line.cut && rows.length===1 &&
        !prior && !rows[0].waited && !rows[0].offset && (position.said || position.ahead))
      return lead+content;
    const playback = this.playout(position);
    const lines = content.split('\n');
    const aligned = rows.length > 1 && parts?.length === rows.length && lines.length === rows.length &&
      parts.every((p,i) => p.text && lines[i].endsWith(p.text));
    const last = rows.at(-1);
    // A single speaker's combined text can have one label or a language
    // tag. If there are interior annotations, leave all boundaries alone.
    const contiguous = rows.length > 1 && !parts && !draft && rows[0].offset===0 &&
      content.endsWith(message.content);
    const split = (aligned || contiguous) && rows.at(-2).waited;
    const notes = rows.map((row,i) => {
      const latest = split && row===last;
      const earlier = latest ? '【以上为已经处理的发言，以下为新收到的话。】\n'+lead : '';
      const text = aligned ? lines[i] : contiguous ? message.content.slice(row.offset,rows[i+1]?.offset) : '';
      return earlier+this.describe(row, rows[i-1], latest)+text;
    });
    if (playback) {
      const next = rows.findIndex(row => row.at >= playback.at);
      notes.splice(next < 0 ? rows.length : next, 0, playback.text);
    }
    if (contiguous) notes.unshift(content.slice(0,-message.content.length));
    else if (!aligned) notes.push(content);
    return (split ? '' : lead)+notes.filter(Boolean).join('\n');
  }
}
