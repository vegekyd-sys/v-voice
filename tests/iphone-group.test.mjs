import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversationEntries} from '../lib/conversation-entries.mjs';
import {createFeishuPhoneLogin} from '../lib/feishu-phone-login.mjs';
import {createFeishuConversationDirectory,feishuConversationPhone} from '../lib/feishu-conversation-directory.mjs';

const actor={type:'feishu',openId:'ou_owner',tenantKey:'tenant'};
const req={headers:{}};
const ios={principalFor:()=>actor};
const url=chat=>feishuConversationPhone('default',chat);
const dm='agent:makaron:feishu:direct:ou_owner';
const key=chat=>'agent:makaron:feishu:group:'+chat;
function fixture({badDm=false,refuseGroup=false}={}){
  const calls=[];
  const records=['dm','group'].map((kind,i)=>({kind,id:'registered-'+kind,callerId:'tianyi',agentId:'makaron',
    accountId:'cli_bot',permissionProfile:'personal-tianyi',accessToken:String(i).repeat(40),
    ...(i?{sessionKey:key('oc_backup')}:{nativeChatId:'oc_dm',sessionKey:dm})}));
  const entries=createConversationEntries(records);
  const gateway={async request(method,params){
    const who=params.voiceActor.actor,chat=who.chatId;
    calls.push({method,who,params});
    if(method==='voice.feishu.resolve'){
      if(refuseGroup&&chat!=='oc_dm')throw Error('membership revoked');
      return {agentId:'makaron',accountId:'default',kind:chat==='oc_dm'?'dm':'group',
        sessionKey:chat==='oc_dm'?(badDm?dm+'2':dm):key(chat),displayName:'test'};
    }
    return {ok:true,output:{details:{structuredContent:{state:'done'}}}};
  }};
  const cfg={appId:'cli_bot',accountId:'default',appSecret:'test',gateway};
  const login=createFeishuPhoneLogin({...cfg,entries,actors:[{...actor,callerId:'tianyi',defaultPhoneId:records[0].id,
    phoneIds:records.map(r=>r.id)}],publicOrigin:'https://test.invalid',basePath:'/voice',resolveConversation:createFeishuConversationDirectory(cfg)});
  return {login,calls,fixed:entries.resolve(new URL('https://test.invalid/voice/?phone=registered-group'))};
}

test('verified owner in Backup or a never-registered group gets only the signed phone operation',async()=>{
  for(const chat of ['oc_backup','oc_new']){
    const {login,calls}=fixture();
    const binding=await login.resolveDevice(actor,url(chat));
    const grant=login.groupPhone(req,binding,ios);
    assert.equal(grant.groupKey,key(chat));
    assert.equal(grant.ownerKey,dm);
    assert.equal(grant.gateway,undefined);
    assert.equal(calls.length,1);
    const name = chat === 'oc_backup' ? 'iphone_ask_poki' : 'iphone_control';
    await grant.invoke({task:'音乐'}, name);
    await grant.invoke({check:true,taskId:'t1'}, name);
    assert.deepEqual(calls.map(x=>x.method),['voice.feishu.resolve','voice.feishu.resolve','tools.invoke','tools.invoke']);
    for(const {who,params} of calls.slice(2)){
      assert.equal(who.chatId,'oc_dm');assert.equal(who.openId,actor.openId);
      assert.equal(params.sessionKey,dm);assert.equal(params.name,name);
      assert.equal(params.args.holder,'voice');
    }
    assert.equal(binding.sessionKey,key(chat));assert.equal(binding.replyTarget.to,chat);
    await binding.gateway.request('tools.invoke',{name:'v_map'});
    assert.equal(calls.at(-1).params.sessionKey,key(chat));
  }
});

test('membership, an entry URL and other identities cannot borrow the phone',async()=>{
  const {login,calls}=fixture();
  const b=await login.resolveDevice(actor,url('oc_backup'));
  for(const principal of [null,{type:'guest'},{...actor,tenantKey:'another'},{...actor,openId:'ou_other'}])
    assert.equal(login.groupPhone(req,b,{principalFor:()=>principal}),null);
  for(const patch of [{agentId:'other'},{nativeChatId:'oc_other'},{sessionKey:key('oc_fake')},{actorPrincipal:{...b.actorPrincipal,appId:'cli_fake'}}])
    assert.equal(login.groupPhone(req,{...b,...patch},ios),null);
  const other={...actor,openId:'ou_other'};
  const visitor=await login.resolveDevice(other,url('oc_backup'));
  assert.equal(login.groupPhone(req,visitor,{principalFor:()=>other}),null);
  assert.equal(login.groupPhone(req,visitor,ios),null);
  assert.ok(!calls.some(c=>c.method==='tools.invoke'));
});

test('fixed group entry requires the real owner and live group and personal admissions',async()=>{
  for(const flags of [{},{refuseGroup:true},{badDm:true}]){
    const {login,calls,fixed}=fixture(flags);
    assert.equal(login.groupPhone(req,fixed,null),null);
    const grant=login.groupPhone(req,fixed,ios);
    const result=grant.invoke({task:'test'});
    if (flags.refuseGroup||flags.badDm){
      await assert.rejects(result);
      assert.ok(!calls.some(c=>c.method==='tools.invoke'));
    } else {
      assert.equal((await result).state,'done');
      assert.deepEqual(calls.map(x=>x.who.chatId),['oc_backup','oc_dm','oc_dm']);
    }
  }
});
