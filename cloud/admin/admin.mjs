const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
const button=(text,handler,cls)=>{
  const b=el('button',text,cls);
  b.type='button';
  b.onclick=handler;
  return b;
};
const field=(caption,node)=>{
  const label=el('label',caption);
  label.append(node);
  return label;
};
const hint=text=>el('p',text,'hint');
const input=(name,value='',type='text')=>Object.assign(el('input'),{name,value,type});
const fields=(...nodes)=>{
  const div=el('div',null,'fields');
  div.append(...nodes);
  return div;
};
const facts=pairs=>{
  const dl=el('dl');
  for(const [term,detail] of pairs)dl.append(el('dt',term),el('dd',detail));
  return dl;
};
const grid=(head,rows)=>{
  const div=el('div',null,'scroll'),table=el('table'),tr=el('tr');
  tr.append(...head.map(name=>el('th',name)));
  table.createTHead().append(tr);
  const body=table.createTBody();
  for(const row of rows){
    const r=body.insertRow();
    for(const value of row)r.insertCell().append(value);
  }
  div.append(table);
  return div;
};
let info,tenant,selected,records=[],next,version=0,timer;
const names={credit:'管理员充值',adjustment:'余额调整',save:'更新配置',bootstrap:'导入配置',create:'开通租户',rotate:'轮换密钥'};
const title=id=>info.models[id]??names[id]??id;
// Earlier receipts did not record the provider. Never attribute them to today's route.
const rowTitle=row=>row.kind==='direct'?title(row.detail.model)+' · 站点直连':row.kind==='ultra'&&!row.detail.route?'Ultra · 旧版记录':title(row.kind);
const number=n=>n.toLocaleString('zh-CN',{maximumFractionDigits:6});
const format=n=>number(n/info.unit);
const formatRate=n=>(n/info.unit).toLocaleString('zh-CN',{maximumFractionDigits:12});
const change=n=>(n>0?'+':'')+format(n);
const micros=s=>{
  if(!/^\d{1,7}(?:\.\d{1,6})?$/.test(s.trim()))throw Error('请填写有效积分，最多六位小数');
  const [integer,fraction='']=s.trim().split('.');
  return Number(integer)*info.unit+Number(fraction.padEnd(6,'0'));
};
const time=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
async function api(action,data={}){
  const response=await fetch('/api/'+action,{method:'POST',headers:{'content-type':'application/json','x-voice-admin':'1'},
    body:JSON.stringify(data),signal:AbortSignal.timeout(15000)});
  const json=await response.json();
  if(!response.ok)throw Error(json.error||'请稍后重试');
  return json;
}
function notice(text){
  clearTimeout(timer);
  $('toast').hidden=false;
  $('toast').textContent=text;
  timer=setTimeout(()=>$('toast').hidden=true,3500);
}
function problem(error){
  const box=$('dialog').open?$('problem'):$('error');
  box.textContent=error instanceof TypeError||error.name==='TimeoutError'?'连接中断，请恢复管理隧道并刷新核对。':error.message;
  box.hidden=false;
}
function modal(titleText,...items){
  $('title').textContent=titleText;
  $('problem').hidden=true;
  $('body').replaceChildren(...items);
  if(!$('dialog').open)$('dialog').showModal();
  $('dialog').scrollTop=0;
}
$('dismiss').onclick=()=>$('dialog').close();
$('dialog').onclose=()=>$('body').replaceChildren();
function form(submitText,onSubmit,extra){
  const node=el('form'),actions=el('footer',null,'actions');
  const submit=el('button',submitText,'accent');
  if(extra)actions.append(extra);
  actions.append(button('取消',()=>$('dialog').close()),submit);
  node.append(actions);
  node.onsubmit=async e=>{
    e.preventDefault();
    if(submit.disabled)return;
    const lock=[...actions.querySelectorAll('button'),$('dismiss')];
    for(const b of lock)b.disabled=true;
    $('dialog').oncancel=event=>event.preventDefault();
    $('problem').hidden=true;
    try{await onSubmit();}
    catch(error){problem(error);}
    finally{
      for(const b of lock)b.disabled=false;
      $('dialog').oncancel=null;
    }
  };
  return node;
}
function showKey(token){
  const secret=Object.assign(el('textarea'),{id:'secret',value:token,readOnly:true,rows:3,spellcheck:false});
  modal('站点密钥仅显示这一次',hint('请保存到该租户服务器的私有环境变量 VOICE_CLOUD_TOKEN 中。关闭后只能轮换新密钥。'),secret,
    button('复制密钥',async e=>{
      try{await navigator.clipboard.writeText(token);e.target.textContent='已复制';}
      catch{secret.select();e.target.textContent='已选中，请手动复制';}
    },'accent'));
}
function rotate(account){
  const node=form('确认轮换',async()=>{
    const result=await api('rotate',{tenant:account.tenant,revision:account.revision});
    showKey(result.token);
    await refresh();
  });
  node.prepend(hint('旧密钥将立即失效，正在使用的云端通话会断开。请及时更新客户站点。'));
  modal('轮换 '+account.name+' 的密钥',node);
}
function edit(account){
  const fresh=!account;
  const id=input('tenant',account?.tenant),name=input('name',account?.name);
  id.disabled=!fresh;
  id.maxLength=64;
  name.maxLength=60;
  id.required=name.required=true;
  const enabled=Object.assign(input('enabled','','checkbox'),{checked:account?.enabled??true});
  const toggle=field('启用租户',enabled);
  toggle.className='switch';
  const limit=Object.assign(input('concurrency',account?.concurrency??1,'number'),{required:true,min:1,max:100});
  const group=el('fieldset'),choices=el('div',null,'choices');
  group.append(el('legend','开通服务'),choices);
  const options=Object.entries(info.models).map(([key,label])=>{
    const publicOnly=['board','deepseek-images','summary'].includes(key)&&!account?.tariff;
    const available=info.services.includes(key)&&!publicOnly;
    const box=Object.assign(input('model',key,'checkbox'),{checked:account?account.models.includes(key):available});
    if(!available&&!box.checked)box.disabled=true;
    choices.append(field(label+(publicOnly?'（需公开价）':available?'':'（未配置）'),box));
    return box;
  });
  const controls={};
  const rows=Object.entries(info.prices).filter(([key])=>!account?.tariff || account.rates[key]!==undefined).map(([key,label])=>{
    const rate=account?.rates[key]??info.defaults[key];
    if(account?.tariff)return [label,number(rate),number(rate*info.markup)];
    const cost=controls[key]=input(key,rate===undefined?'':String(rate));
    cost.inputMode='numeric';
    cost.setAttribute('aria-label',label+' 单位成本');
    cost.maxLength=10;
    cost.placeholder='未定价';
    const sale=el('span');
    const update=()=>sale.textContent=/^\d+$/.test(cost.value)?number(Number(cost.value)*info.markup):'—';
    cost.oninput=update;
    update();
    return [label,cost,sale];
  });
  const node=form(fresh?'开通并生成密钥':'保存配置',async()=>{
    const rates={};
    for(const [key,control] of Object.entries(controls)){
      const value=control.value.trim();
      if(!value)continue;
      if(!/^\d+$/.test(value))throw Error('单位成本请填整数，免费项目填写 0');
      rates[key]=Number(value);
    }
    const next={tenant:id.value.trim(),name:name.value.trim(),enabled:enabled.checked,revision:account?.revision,
      concurrency:Number(limit.value),models:options.filter(box=>box.checked).map(box=>box.value),rates,tariff:account?.tariff};
    const save=async()=>{
      const result=await api(fresh?'create':'save',next);
      selected=next.tenant;
      $('filter').value='';
      if(fresh)showKey(result.token);
      else{$('dialog').close();notice('配置已保存');}
      await refresh();
    };
    if(account?.enabled&&!next.enabled){
      const confirm=form('确认停用',save);
      confirm.prepend(hint('停用会中断该租户正在使用的云端电话，同时保存本次修改。'));
      modal('停用 '+account.name,confirm);
    }else await save();
  },fresh?null:button('轮换密钥',()=>rotate(account),'danger'));
  node.prepend(fields(field('租户名称',name),field('租户 ID',id)),fields(field('同时通话上限',limit),toggle),
    group,el('h3','单位成本与售价'),hint(account?.tariff?'API 公开价 · 百万分之一积分，费率管理请使用网站后台。':'填写每个单位的成本，1 代表百万分之一积分。售价为成本的 2 倍，改价仅影响新发起的服务。'),
    grid(['计量单位','成本','售价'],rows));
  modal(fresh?'新建租户':'租户配置',node);
}
function adjust(){
  const account=tenant;
  const direction=el('select');
  direction.add(new Option('充值','1'));
  direction.add(new Option('扣减调整','-1'));
  const amount=input('amount'),receipt=input('receipt',crypto.randomUUID()),note=input('note');
  amount.inputMode='decimal';amount.required=receipt.required=true;
  receipt.maxLength=80;note.maxLength=120;
  const confirm=el('p','', 'note');
  function preview(){
    try{const n=micros(amount.value)*Number(direction.value);
      confirm.textContent='本次 '+change(n)+' 积分，调整后可用 '+format(account.balance-account.held+n)+' 积分。';
    }catch{confirm.textContent='只调整试用积分，不会发起付款。';}
  }
  direction.onchange=amount.oninput=preview;
  preview();
  const node=form('核对金额',()=>{
    const delta=micros(amount.value)*Number(direction.value);
    if(!delta)throw Error('金额需要大于零');
    if(delta<0&&-delta>account.balance-account.held)throw Error('超出可用余额');
    if(!/^[a-zA-Z0-9_-]{1,80}$/.test(receipt.value.trim()))throw Error('单号只能用字母、数字、下划线和短横线');
    const data={tenant:account.tenant,amount:delta,receipt:receipt.value.trim(),note:note.value.trim()};
    const next=form('确认入账',async()=>{
      const {posted}=await api('adjust',data);
      $('dialog').close();
      notice(posted?'已入账 '+change(delta)+' 积分':'此单已入账，未重复调整');
      await refresh();
    },button('返回修改',()=>modal('充值与调整',node)));
    next.prepend(facts([['租户',account.name+' / '+account.tenant],['试用积分变动',change(delta)],['单号',data.receipt],['备注',data.note||'—']]));
    modal('确认调整',next);
  });
  node.prepend(hint(account.name+' · 可用 '+format(account.balance-account.held)+' 积分'),
    fields(field('操作',direction),field('积分',amount)),field('单号（可使用外部订单号，重复提交只入账一次）',receipt),field('备注',note),confirm);
  modal('充值与调整',node);
}
function renderList(){
  const query=$('filter').value.toLowerCase().trim();
  const list=info.tenants.filter(t=>[t.tenant,t.name].some(v=>v.toLowerCase().includes(query)));
  $('count').textContent=info.tenants.length;
  $('tenants').replaceChildren(...list.map(t=>{
    const node=button(null,()=>{selected=t.tenant;refresh();});
    node.append(el('strong',t.name,t.enabled?'':'off'),el('small',t.tenant));
    node.setAttribute('aria-current',String(selected===t.tenant));
    return node;
  }));
  if(!list.length)$('tenants').append(hint(query?'没有匹配的租户':'尚无租户'));
}
function rateTable(rates){
  return grid(['服务单位','成本（积分）','售价（积分）'],Object.entries(info.prices).map(([k,name])=>
    [name,rates[k]===undefined?'—':formatRate(rates[k]),rates[k]===undefined?'—':formatRate(rates[k]*info.markup)]));
}
function renderTenant(){
  $('name').textContent=tenant.name;
  $('sub').textContent=tenant.tenant+' · 配置版本 '+tenant.revision;
  $('enabled').textContent=tenant.enabled?'已启用':'已停用';
  $('enabled').className=tenant.enabled?'dot':'dot off';
  $('balance').textContent=format(tenant.balance-tenant.held);
  $('frozen').textContent='账面 '+format(tenant.balance)+'  ·  已预留 '+format(tenant.held);
  $('services').replaceChildren(...tenant.models.map(id=>el('span',title(id)+(info.services.includes(id)?'':' · 暂不可用'),'chip')));
  $('meter').textContent='通话中 '+tenant.pending.filter(t=>info.calls.includes(t.kind)).length+' / '+tenant.concurrency+'  ·  按成本 × '+info.markup+' 试算';
  $('rates').replaceChildren(hint('按每笔服务开始时的价表计算，成本合计向上取整至百万分之一积分，再乘 '+info.markup+'。未开通的服务不会扣除积分。'),rateTable(tenant.rates));
}
function status(row){
  if(row.kind==='direct')return '未计费';
  const d=row.detail;
  if(row.decision)return row.decision==='waive'?'已免收':'已核对';
  if(row.review)return '待核对';
  if(d.shortfall)return '余额不足';
  if(d.status==='interrupted')return '异常中断';
  if(d.status&&d.status!=='complete')return ({balance:'余额用完',revoked:'授权失效',failed:'请求失败','setup-failed':'连接失败','provider-error':'服务异常'})[d.status]||'已中断';
  if(d.missing?.length||d.unconfirmed||d.usage?.ttsFailed)return '待核对';
  return d.usage?'已试算':'已入账';
}
function usage(row){
  const d=row.detail,u=d.usage;
  if(row.kind==='direct')return number(d.durationMs/1000)+' 秒';
  if(d.qty?.seedVoice!=null)return number(d.qty.seedVoice+d.qty.seedVideo)+' 秒 · 视频 '+number(d.qty.seedVideo)+' 秒';
  if(d.qty?.grokSession!=null)return number(d.qty.grokSession)+' 秒 · 文本 '+number(d.qty.grokText)+' 条';
  if(d.qty?.duplexInput!=null)return number(d.qty.duplexInput+d.qty.duplexOutput)+' 音频 tokens（估算）';
  if(!u)return d.note||'—';
  if(row.kind==='images'||row.kind==='deepseek-images')return u.images+' 次';
  if(row.kind==='summary'||row.kind==='board')return number(Object.values(d.qty??{}).reduce((a,b)=>a+b,0))+' tokens';
  if(row.kind==='ultra')return number(u.prompt+u.completion)+' tokens · '+u.ttsChars+' 字';
  return '收 '+number(Math.round(u.inputTicks/480)/100)+' s · 发 '+number(Math.round(u.outputBytes/480)/100)+' s';
}
function detail(row){
  const d=row.detail,u=d.usage;
  const items=[['时间 (UTC)',row.created],['流水号',row.id],['积分变动',change(row.delta)+' · '+status(row)]];
  if(!u){
    modal(rowTitle(row),facts([...items,['备注',d.note||'—']]));
    return;
  }
  const qty=d.qty??{asrSeconds:u.audioBytes16k/32000,ttsChars:u.ttsChars,prompt:u.prompt-u.cached,cached:u.cached,completion:u.completion};
  const rows=Object.entries(qty).map(([k,n])=>[info.prices[k],number(n),d.rates[k]===undefined?'缺价':formatRate(d.rates[k])]);
  items.push(['成本与试算',format(d.cost)+' × '+d.markup+' = '+format(d.cost*d.markup)+' 积分']);
  if(d.shortfall)items.push(['超出可用余额',format(d.shortfall)+' 积分（未扣除）']);
  if(d.started)items.push(['开始 (UTC)',time(d.started)+' · 配置版本 '+d.revision]);
  if(row.kind==='ultra')items.push(['推理线路',d.route??'旧版未记录'],['推理用量回执',u.receipts+' / '+u.chatRequests+' 次']);
  if(u.frames)items.push(['收到的画面',u.frames+' 帧']);
  if(u.ttsFailed)items.push(['合成失败',u.ttsFailed+' 次']);
  modal(rowTitle(row),facts(items),grid(['计量单位','用量','成本单价（积分）'],rows));
}
function renderRows(){
  $('rows').replaceChildren(...records.map(row=>{
    const tr=el('tr');
    for(const content of [row.created,rowTitle(row),usage(row),change(row.delta),status(row),button('详情',()=>detail(row),'detail')]){
      tr.insertCell().append(content);
    }
    if(row.delta>0)tr.cells[3].className='good';
    if(!['已入账','已试算'].includes(status(row)))tr.cells[4].className='warn';
    return tr;
  }));
  if(!records.length){
    const cell=$('rows').insertRow().insertCell();
    cell.colSpan=6;cell.textContent='所选日期内暂无记录';
  }
  $('more').hidden=next==null;
}
const query=()=>({tenant:selected,from:$('from').value||undefined,to:$('to').value||undefined});
async function refresh(append=false){
  const ticket=++version;
  $('error').hidden=true;
  try{
    if(!append){
      const result=await api('overview');
      if(version!==ticket)return;
      info=result;
      tenant=info.tenants.find(t=>t.tenant===selected)??info.tenants[0];
      selected=tenant?.tenant;
      renderList();
      $('customer').hidden=!tenant;
      $('empty').hidden=!!tenant;
      if(!tenant){$('empty').textContent='新建租户后，在这里配置模型和充值。';return;}
      renderTenant();
      records=[];next=null;renderRows();
      $('totals').replaceChildren();
      $('byService').replaceChildren();
      $('audit').replaceChildren();
    }
    const data=await api('statement',{...query(),before:append?next:undefined});
    if(version!==ticket)return;
    next=data.next;
    records.push(...data.entries);
    const sum=(list,k)=>list.reduce((n,row)=>n+row[k],0);
    const spent=data.serviceTotals;
    const calls=spent.filter(r=>info.calls.includes(r.kind));
    const totals=[['语音记录',sum(calls,'count')+' 笔'],['图片搜索',sum(spent,'count')-sum(calls,'count')+' 笔'],
      [info.trial?'试算消耗':'净消耗',format(-sum(spent,'net'))],['充值与调整',format(sum(data.summary,'delta')-sum(spent,'net'))]];
    $('totals').replaceChildren(...totals.map(([k,v])=>{const node=el('span',k+' ');node.append(el('b',v));return node;}));
    $('byService').replaceChildren(spent.length?grid(
      ['服务','笔数','成本（积分）','净扣积分','未扣差额','待核对'],
      spent.map(r=>[r.kind==='ultra'?'Ultra':title(r.kind),r.count,format(r.cost),format(-r.net),format(r.shortfall),r.review])
    ):hint('所选日期内没有语音或搜图记录。'));
    $('audit').replaceChildren(hint('最近 25 次配置变更，时间均为 UTC。'),grid(['时间','操作','版本','状态',''],data.audit.map(a=>[
      a.created,title(a.action),String(a.revision),a.profile.enabled?'已启用':'已停用',button('查看快照',()=>modal('配置版本 '+a.revision,
        facts([['租户',a.profile.name],['开通服务',a.profile.models.map(title).join('、')],['并发上限',a.profile.concurrency]]),rateTable(a.profile.rates)),'detail')])));
    renderRows();
  }catch(error){if(version===ticket)problem(error);}
}
async function download(){
  $('csv').disabled=true;
  const params=query();
  const rows=[['UTC','租户 ID','流水号','类型','状态','积分变动','成本','单价倍率','推理线路','用量','备注']];
  try{
    let before;
    do{
      const data=await api('statement',{...params,before,limit:1000});
      for(const row of data.entries)rows.push([row.created,row.tenant,row.id,rowTitle(row),status(row),row.delta/info.unit,
        row.detail.cost===undefined?'':row.detail.cost/info.unit,row.detail.markup??'',row.detail.route??'',JSON.stringify(row.detail.qty??row.detail.usage??{}),row.detail.note??'']);
      before=data.next;
    }while(before);
    const quote=v=>'"'+(typeof v==='string'&&/^\s*[=+@-]/.test(v)?"'":'')+String(v).replaceAll('"','""')+'"';
    const link=el('a');
    link.href=URL.createObjectURL(new Blob(['\uFEFF',rows.map(row=>row.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
    link.download='voice-'+params.tenant+'.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  }catch(error){problem(error);}
  finally{$('csv').disabled=false;}
}
$('new').onclick=()=>edit();
$('settings').onclick=()=>edit(tenant);
$('credit').onclick=adjust;
$('refresh').onclick=()=>refresh();
$('more').onclick=()=>refresh(true);
$('filter').oninput=()=>{if(info)renderList();};
$('from').onchange=$('to').onchange=()=>refresh();
$('clear').onclick=()=>{$('from').value=$('to').value='';refresh();};
$('csv').onclick=download;
for(const tab of document.querySelectorAll('[data-tab]'))tab.onclick=()=>{
  for(const b of document.querySelectorAll('[data-tab]')){
    b.setAttribute('aria-pressed',String(tab===b));
    $(b.dataset.tab).hidden=tab!==b;
  }
};
await refresh();
