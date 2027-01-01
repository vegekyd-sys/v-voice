// A socket owns one call. Never serialize the session, providerConfig or the Gateway.
export const nexusModel='accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
export const commands = new Set([
  'triggerGreeting','sendUserMessage','handleBargeIn','submitToolResult','beginBackgroundTool',
  'adoptBackgroundTool','completeBackgroundTool','speakProgress','boardOpening','updateTerminalContext',
  'playbackState','playbackCursor','floorVerdict','repeatImage','retireReply','cancelPendingResponse'
]);
export const events = new Set([
  'onReady','onTranscript','onEvent','onInputCaption','onResponseDone','onClearAudio',
  'onReplyClosed','onInputSpeech','onFloorAnswer','onFloorInputProgress','onFloorRevision',
  'previewYield','finalYield','resumePlaying','playbackProbe','onBoardNotes','onDiagnostic','onToolCall','onAudioSegmentDone','onProtocolEvent'
]);
export const limit = 2 * 1024 * 1024;
export function write(ws, data) {
  if (ws.readyState !== 1) return false;
  const frame = Buffer.isBuffer(data) ? data : JSON.stringify(data);
  if (ws.bufferedAmount > limit || Buffer.byteLength(frame) > limit) {
    ws.terminate();
    return false;
  }
  ws.send(frame);
  return true;
}
export function audioFrame(pcm,meta) {
  const header=Buffer.from(JSON.stringify(meta ?? {}));
  if (header.length>4096) throw Error('Invalid audio header');
  const size=Buffer.alloc(2);
  size.writeUInt16BE(header.length);
  return Buffer.concat([size,header,pcm]);
}
export function readAudio(data) {
  const offset=2+data.readUInt16BE();
  if (offset>4098 || offset>=data.length || (data.length-offset)%2) throw Error('Invalid audio');
  return [data.subarray(offset),JSON.parse(data.toString('utf8',2,offset))];
}
// Read bounded UTF-8 lines even when TCP splits a multibyte character or
// combines several frames. No raw SSE, provider errors or credentials cross
// the site boundary.
export async function* lines(stream, max = limit) {
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let pending = '', size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.byteLength) > max) throw Error('Response too large');
    pending += decoder.decode(chunk, {stream:true});
    let split;
    while ((split = pending.indexOf('\n')) >= 0) {
      yield pending.slice(0, split).trimEnd();
      pending = pending.slice(split + 1);
    }
  }
  pending += decoder.decode();
  if (pending) yield pending.trimEnd();
}

export async function* writerFrames(stream) {
  let receipt;
  for await (const line of lines(stream)) {
    if (!line) continue;
    const part = JSON.parse(line);
    if (receipt) throw Error('Unexpected trailing data');
    if (part?.done === true && Number.isSafeInteger(part.at)) {
      receipt = {done:true, at:part.at, finish:part.finish, usage:part.usage};
    } else if (typeof part?.text === 'string' && part.text) yield {text:part.text};
    else throw Error('Invalid writer response');
  }
  if (!receipt) throw Error('Missing writer result');
  yield receipt;
}
