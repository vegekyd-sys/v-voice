// A normal visit uses a single Brotli response for each group. A stalled
// transfer switches just that group to small, independent, authenticated
// pieces. Byte offsets refer to the *decoded* data in both cases.
export const pieceSize=1024*1024
// A relative URL discards the phone selector on the module URL. Give
// posters, renderer, every packet and retries the same admission path.
export function roomResource(name,base){
 const url=new URL('./'+name,base)
 const phone=new URL(base).searchParams.get('phone')
 if(phone)url.searchParams.set('phone',phone)
 return url
}
export function packetLoader({sizes,progress=()=>{},retry=()=>{},idle=6200,request=fetch,base=import.meta.url}){
 return async function download(group,options){
   const size=sizes[group]
   if(!Number.isSafeInteger(size)||size<1)throw Error('Missing data size')
   const target=new Uint8Array(size)
   const outer=options.signal
   const url=roomResource(group+'.br',base)
   let next=0
   async function read(start,end,piece){
     if(outer.aborted)throw outer.reason
     const controller=new AbortController()
     const stop=()=>controller.abort()
     let timer
     function reset(){clearTimeout(timer);timer=setTimeout(stop,idle)}
     outer.addEventListener('abort',stop,{once:true})
     reset()
     // A suspended fetch or body stream can ignore AbortSignal. Also
     // release our own waiter so that this packet can resume independently.
     const cancelled=new Promise((_,reject)=>controller.signal.addEventListener('abort',
       ()=>reject(outer.aborted?outer.reason:Error('Packet idle')),{once:true}))
     async function consume(){
       const path=new URL(url)
       if(piece!=null)path.searchParams.set('piece',String(piece))
       const res=await request(path,{...options,signal:controller.signal})
       if(controller.signal.aborted)throw Error('Cancelled transfer')
       if(!res.ok){
         const error=Error('Packet unavailable')
         error.terminal=res.status===401||res.status===403||res.status===404
         throw error
       }
       if(piece!=null&&Number(res.headers.get('X-Room-Offset')??-1)!==start)throw Error('Packet offset')
       let at=start
       function accept(bytes){
         if(outer.aborted||controller.signal.aborted)throw Error('Cancelled transfer')
         if(at+bytes.byteLength>end)throw Error('Packet too large')
         target.set(bytes,at);at+=bytes.byteLength
         next=Math.max(at,next)
         progress(group,next,size,piece!=null)
         reset()
       }
       if(res.body?.getReader){
         const reader=res.body.getReader()
         try{
           while(true){
             const item=await reader.read()
             if(item.done)break
             accept(item.value)
           }
         }finally{reader.releaseLock()}
       }else accept(new Uint8Array(await res.arrayBuffer()))
       if(at!==end)throw Error('Truncated packet')
     }
     try{await Promise.race([consume(),cancelled])}
     catch(error){
       stop()
       throw error
     }finally{clearTimeout(timer);outer.removeEventListener('abort',stop)}
   }
   try{await read(0,size)}
   catch(error){
     if(outer.aborted||error.terminal)throw error
     // Re-fetch the incomplete piece only. Never use a partial packet.
     retry(group)
     const last=Math.ceil(size/pieceSize)
     const first=Math.min(last-1,Math.floor(next/pieceSize))
     for(let i=first;i<last;i++){
       const start=pieceSize*i,end=Math.min(size,start+pieceSize)
       try{await read(start,end,i)}
       catch(e){
         if(outer.aborted||e.terminal)throw e
         await read(start,end,i)
       }
     }
   }
   return target
 }
}
