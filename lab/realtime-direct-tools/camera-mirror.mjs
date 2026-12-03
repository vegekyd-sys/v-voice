import jpeg from 'jpeg-js';

export function mirrorCameraJpeg(bytes){
  const {data,width,height}=jpeg.decode(bytes,{useTArray:true,formatAsRGBA:true,maxResolutionInMP:3,maxMemoryUsageInMB:48});
  const output=new Uint8Array(data.length);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const from=(y*width+x)*4,to=(y*width+width-x-1)*4;
    output.set(data.subarray(from,from+4),to);
  }
  return jpeg.encode({data:output,width,height},88).data;
}
