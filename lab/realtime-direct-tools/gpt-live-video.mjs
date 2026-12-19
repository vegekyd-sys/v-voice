import {execFile} from 'node:child_process';
import {randomInt} from 'node:crypto';

// The phone already adapts JPEG size and frequency to microphone traffic. Each
// picture becomes an independent H.264 keyframe, so a missed packet, a change
// in aspect ratio or a camera restart never requires an older frame.
export function encodeLiveFrame(jpeg,signal){
  return new Promise((resolve,reject)=>{
    const child=execFile('ffmpeg',[
      '-nostdin','-loglevel','error','-threads','1','-filter_threads','1',
      '-protocol_whitelist','pipe','-max_pixels','4194304','-f','mjpeg','-i','pipe:0',
      '-frames:v','1','-an','-vf',"scale='min(iw,960)':'min(ih,960)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
      '-pix_fmt','yuv420p','-c:v','libx264','-threads','1','-profile:v','baseline','-level','3.1',
      '-preset','ultrafast','-tune','zerolatency','-crf','25','-f','h264','pipe:1',
    ],{env:{PATH:process.env.PATH},encoding:'buffer',signal,timeout:2000,maxBuffer:512*1024},
    (error,bytes)=>error||!bytes.length?reject(Error('无法编码视频画面')):resolve(bytes));
    child.stdin.on('error',()=>{}); // Early decoder exit also closes stdin.
    child.stdin.end(jpeg);
  });
}

export const VIDEO_PT=102;
export class GptLiveVideo {
  constructor({sender,werift,encode=encodeLiveFrame,now=Date.now,onState=()=>{}}){
    this.sender=sender;this.encode=encode;this.now=now;this.onState=onState;
    this.packetizer=new werift.H264Packetizer({payloadType:VIDEO_PT,inputFormat:'annexb',maxPayloadSize:1100});
    this.origin=now();this.timestamp=randomInt(2**32);
  }
  async send(jpeg,{still=false}={}){
    if(this.closed||this.pending||!Buffer.isBuffer(jpeg)||jpeg.length>1024*1024||
      jpeg[0]!==255||jpeg[1]!==216||jpeg[2]!==255)return false;
    const job=this.pending=new AbortController();
    try{
      const encoded=await this.encode(jpeg,job.signal);
      if(job.signal.aborted)return false;
      if(!await this.transmit(encoded,job.signal))return false;
      this.last=encoded;
      if(!this.active||still!==this.still)this.onState(still?'photo':'sharing');
      this.active=true;this.still=still;this.refresh();
      return true;
    }catch{return false;}
    finally{if(this.pending===job)this.pending=null;}
  }
  async transmit(bytes,signal){
    const ts=(this.timestamp+Math.round((this.now()-this.origin)*90))>>>0;
    const packets=this.packetizer.packetize(bytes,ts,{isKeyframe:true});
    for(const packet of packets){
      if(signal.aborted)return false;
      await this.sender.sendRtp(packet);
    }
    return packets.length>0&&!signal.aborted;
  }
  refresh(){
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.stop(),5000);
    this.timer.unref?.();
  }
  // A 'same' thumbnail means that the sharp picture is still current.
  async repeat(){
    if(this.closed||this.pending||!this.last||this.still)return false;
    const job=this.pending=new AbortController();
    try{
      const sent=await this.transmit(this.last,job.signal);
      if(sent)this.refresh();
      return sent;
    }catch{return false;}
    finally{if(this.pending===job)this.pending=null;}
  }
  stop(){
    clearTimeout(this.timer);this.pending?.abort();this.pending=null;this.last=null;
    if(this.active&&!this.closed)this.onState('off');
    this.active=false;
  }
  close(){this.closed=true;this.stop();}
}
