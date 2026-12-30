// Shared verbatim with the microphone worklet. Resample the rendered
// reference on the very same clock, preserving phase across frame edges.
export class MicResampler {
 constructor(sampleRate,write){
  this.sampleRate=sampleRate;
  this.write=write;
  this.sum=0;this.count=0;this.phase=0;
  // The device chooses the context rate. A 16 kHz route must produce
  // three samples for every two inputs, even across render quanta.
  if(sampleRate<24000){
   this.recent=new Float32Array(16);this.head=0;this.primed=false;
   // Windowed sinc, 16 taps, 96 fractional steps. Integer phases for
   // 8/12/16 kHz land exactly on the table. No lookahead or extra frame.
   this.bank=new Float32Array(97*16);
   for(let p=0;p<=96;p++){
    let sum=0;
    for(let j=0;j<16;j++){
     const x=Math.PI*(j-7-p/96);
     const v=(x===0?1:Math.sin(x)/x)*(.42+.5*Math.cos(x/8)+.08*Math.cos(x/4));
     this.bank[p*16+j]=v;sum+=v;
    }
    for(let j=0;j<16;j++)this.bank[p*16+j]/=sum;
   }
  }
 }
 process(data){
  const sampleRate=this.sampleRate;
  if(this.recent){
   for(const value of data){
    if(!this.primed){this.recent.fill(value);this.primed=true;}
    this.head=(this.head-1)&15;this.recent[this.head]=value;
    this.phase+=24000;
    while(this.phase>=sampleRate){
     this.phase-=sampleRate;
     const offset=Math.round(this.phase/250)*16;
     let sample=0;
     for(let j=0;j<16;j++)sample+=this.recent[(this.head+j)&15]*this.bank[offset+j];
     this.write(sample);
    }
   }
  }else{
   for(const value of data){
    this.sum+=value;this.count++;this.phase+=24000;
    if(this.phase>=sampleRate){
     this.phase-=sampleRate;this.write(this.sum/this.count);this.sum=0;this.count=0;
    }
   }
  }
 }
}
