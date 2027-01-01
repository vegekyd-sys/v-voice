import {execFile} from 'node:child_process';

// The installed App accepts an MP4 in its own call audio engine. Keep
// background audio below speech. No file paths or network inputs.
export function programSound({mime,bytes},signal) {
  if (mime==='video/mp4') return bytes;
  const format=({'audio/mpeg':'mp3','audio/mp4':'mov','audio/wav':'wav','audio/ogg':'ogg'})[mime];
  if (!format) return null;
  return new Promise(resolve=>{
    const child=execFile('ffmpeg',[
      '-nostdin','-loglevel','error','-threads','1','-filter_threads','1',
      '-protocol_whitelist','pipe','-f',format,'-i','pipe:0','-map','0:a:0','-vn',
      '-af','volume=0.26','-t','900','-ac','2','-ar','48000','-c:a','aac','-b:a','128k',
      '-movflags','empty_moov+frag_keyframe+default_base_moof','-f','mp4','pipe:1',
    ],{encoding:'buffer',env:{PATH:process.env.PATH},timeout:20000,maxBuffer:24*1024*1024,signal},
    (error,data)=>resolve(!error && data.length ? data : null));
    child.stdin.on('error',()=>{});
    child.stdin.end(bytes);
  });
}
