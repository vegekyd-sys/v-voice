import test from 'node:test'
import assert from 'node:assert/strict'
import {packetLoader,pieceSize} from './room/transfer.mjs'

function run(size,request,extra={},signal=new AbortController().signal){
 return packetLoader({sizes:{face:size},request,...extra})('face',{signal,credentials:'same-origin',cache:'no-store'})
}
const piece=(bytes,n)=>new Response(bytes,{headers:{'X-Room-Offset':String(n*pieceSize)}})

test('a stalled main request resumes at the first incomplete decoded piece',async()=>{
 const requests=[],advanced=[],retry=[]
 const source=Uint8Array.from({length:pieceSize*2+13},(_,i)=>i%251)
 const result=await run(source.length,async(url,options)=>{
   assert.equal(options.credentials,'same-origin')
   assert.equal(options.cache,'no-store')
   const id=url.searchParams.get('piece')
   requests.push(id)
   if(!id)return new Response(source.slice(0,pieceSize+20))
   const n=Number(id)
   return piece(source.slice(n*pieceSize,(n+1)*pieceSize),n)
 },{progress:(_,at)=>advanced.push(at),retry:k=>retry.push(k)})
 assert.deepEqual(requests,[null,'1','2'])
 assert.deepEqual(retry,['face'])
 assert.deepEqual(result,source)
 assert.equal(advanced.at(-1),source.length)
 assert.deepEqual(advanced,[...advanced].sort((a,b)=>a-b))
})
test('an idle stream cannot lock the packet even if fetch never reports abort',async()=>{
 let attempts=0
 const result=await run(3,async url=>{
   attempts++
   if(!url.search)return new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array([8]))}}))
   return piece('abc',0)
 },{idle:25})
 assert.equal(attempts,2)
 assert.equal(new TextDecoder().decode(result),'abc')
})
test('closing a room cancels promptly without retries',async()=>{
 const ctrl=new AbortController()
 let calls=0
 const pending=run(2,()=>{calls++;return new Promise(()=>{})},{},ctrl.signal)
 ctrl.abort()
 await assert.rejects(pending,{name:'AbortError'})
 assert.equal(calls,1)
})
test('unauthorised responses are terminal, and wrong offsets or sizes never reach the decoder',async()=>{
 for(const status of [401,403,404]){
   let count=0
   await assert.rejects(run(4,()=>{count++;return new Response(null,{status})}),/unavailable/)
   assert.equal(count,1)
 }
 for(const value of [()=>piece('data',1),()=>piece('oversize',0),()=>piece('bad',0),()=>new Response('data')]){
   let count=0
   await assert.rejects(run(4,()=>{count++;return count===1?new Response(null,{status:503}):value()}))
   assert.equal(count,3)
 }
})
