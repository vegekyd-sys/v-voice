// Offline browser check, no microphone or network. Use the same Playwright
// and browser settings as board-resize.mjs. Verify what the user actually
// sees, including the sub-target in a cell or one of several pictures.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {normalizeScene} from '../../lab/gpt-live-h5/board-scene.mjs';
const {chromium} = await import(process.env.VOICE_TEST_PLAYWRIGHT_MODULE ?? 'playwright');
const dir = resolve(import.meta.dirname, '../../lab/gpt-live-h5');
const ui = await build({
  stdin: {resolveDir:dir, loader:'jsx', contents:`
    import {createRoot} from 'react-dom/client';
    import {Board} from './ui/board.jsx';
    const root = createRoot(document.querySelector('main'));
    const canvas = document.createElement('canvas');
    canvas.width = 400; canvas.height = 300;
    const image = canvas.toDataURL();
    const works = {visible:(ids,page)=>window.seen.push(page)};
    window.seen = [];
    window.render = (scene, wrong = false) => {
      window.current = scene;
      const photos = new Map([['熊猫', {id:'p1',wrong}]]);
      root.render(<Board scene={scene} works={{...works,photos}} loadPhoto={()=>image}
        canvas={{zones:[{serial:1,rev:1,title:'旧页',blocks:[{t:'note',id:'prev',text:'原文'}]},scene]}} />);
    };
  `},
  bundle:true, write:false, jsx:'automatic', define:{'process.env.NODE_ENV':'"production"'},
});
const cases = [
  [{t:'table',cols:['项目','甲','乙'],rows:[['月费','99元','150元']]}, {id:'a',cell:[0,2]}, '150元'],
  [{t:'versus',sides:['甲','乙'],items:[{h:'人数',cells:['5人','10人']}]}, {id:'a/r1',cell:[0,0]}, '5人'],
  [{t:'versus',sides:['甲款','乙款','丙款','丁款'],items:[{h:'售价',cells:['40元','69元','120元','160元']}]}, {id:'a/r1',cell:[0,3]}, '160元'],
  [{t:'draw',h:'水向哪里流',items:[{k:'arrow',p:[12,42,85,10],h:'流向'}]}, {id:'a',label:'水向哪里流'}, '水向哪里流'],
  [{t:'compare',cols:[{id:'l',h:'甲',points:['99元']},{id:'r',h:'乙',points:['150元']}]}, {id:'a/r',cell:[1,0]}, '150元'],
  [{t:'steps',items:['刷牙','喝牛奶','背书包']}, {id:'a/i2'}, '喝牛奶'],
  [{t:'model',parts:[{id:'orb',k:'sphere',r:1}],items:[{id:'s1',h:'地面',lit:['orb']},{id:'s2',h:'升起',move:[{id:'orb',at:[0,2,0]}]}]}, {id:'a/s1'}, '地面'],
  [{t:'flow',nodes:[{id:'x',label:'蒸发'},{id:'y',label:'凝结'}],edges:[['x','y']]}, {id:'a/y'}, '凝结'],
];
const browser = await chromium.launch({executablePath:process.env.VOICE_TEST_CHROMIUM});
try {
  await Promise.all([375,430,1224].map(async width=>{
    const page=await browser.newPage({viewport:{width,height:780}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>route.abort());
    await page.setContent('<main style="width:100vw;height:75vh;display:flex"></main>');
    await page.addStyleTag({path:resolve(dir,'styles.css')});
    await page.addScriptTag({content:ui.outputFiles[0].text});
    let rev=0;
    const draw=async (blocks,guide,pins=[])=>{
      const scene=normalizeScene({serial:2,rev:++rev,blocks,pins,canvas:true,guide:{rev,ring:true,...guide}});
      assert(scene.guide);
      await page.evaluate(s=>window.render(s),scene);
      await page.waitForFunction(r=>document.querySelector('.board-page[data-current] .board-pointer[data-on]') &&
        (r ? document.querySelector('.board-page[data-current] .board-pin-ring[data-on]') :
          document.querySelector('.board-page[data-current] .board-direct-ring path[d]')),pins.length,{timeout:3000});
      await page.waitForTimeout(700);
    };
    for (const [block,guide,text] of cases) {
      await draw([{...block,id:'a'}],guide);
      const result=await page.evaluate(()=>{
        const target=document.querySelector('[data-direct]');
        const letters=target.matches('.board-vs-cell,td,th') ? target.firstElementChild : target.querySelector(':scope > .board-h > span, .board-key-text') ?? target;
        const a=letters.getBoundingClientRect(), b=document.querySelector('.board-direct-ring path').getBoundingClientRect();
        return {width:a.width,ring:b.width,text:target.textContent,dx:Math.abs(a.left+a.right-b.left-b.right)/2,dy:Math.abs(a.top+a.bottom-b.top-b.bottom)/2,
          visible:a.left>=-1 && a.right<=innerWidth+1 && a.top>=0 && a.bottom<=innerHeight && b.width>0};
      });
      if (['table','versus','draw'].includes(block.t)) assert(result.ring<result.width+32, 'circle wraps the selected text');
      if (block.sides?.length===4) assert(await page.evaluate(()=>{
        const grid=document.querySelector('.board-versus'), cells=grid.querySelectorAll('.board-vs-cell');
        return grid.scrollWidth<=grid.clientWidth+1 && [...grid.querySelectorAll('.board-vs-side')].every((el,i)=>{
          const a=el.getBoundingClientRect(),b=cells[i].getBoundingClientRect();
          return Math.abs(a.left+a.right-b.left-b.right)<5;
        });
      }),'four option names should line up with the four visible prices');
      assert(result.visible && result.text.includes(text) && result.dx<14 && result.dy<14, JSON.stringify({width,block,result}));
    }
    // The same cue when the 3D renderer is available. Render only its
    // step controls here. WebGL itself belongs to the separate model tests.
    await page.evaluate(()=>{globalThis.VBoardThree={supported:()=>true,mount:()=>({show(){},destroy(){}})};});
    const [model,part] = cases.find(([block])=>block.t==='model');
    await draw([{...model,id:'m'}],{...part,id:'m/s1'});
    assert.equal(await page.locator('.board-model-say [data-direct]').textContent(),'1地面');
    assert.equal(await page.locator('.board-model-dots button[aria-current]').getAttribute('aria-label'),'第 1 步：地面');
    // A regular print used to suppress pins whenever there was also a thumbnail.
    await draw([{t:'photo',id:'a',query:'熊猫'},{t:'list',id:'b',items:[{h:'竹叶',img:'竹子'}]}],
      {id:'a',pin:0},[{img:'熊猫',box:[600,100,800,300],q:'耳朵',kind:'ring'}]);
    assert.equal(await page.locator('figure.board-photo .board-pin-ring[data-on]').count(),1);
    assert.equal(await page.locator('.board-thumb .board-pin-ring[data-on]').count(),0);
    // The asset check can reject an image before its replacement is ready.
    // The old ring must disappear with it, even before the scene refreshes.
    await page.evaluate(()=>window.render(window.current,true));
    await page.waitForSelector('figure.board-photo',{state:'detached',timeout:2000});
    assert.equal(await page.locator('.board-pin-ring[data-on]').count(),0);
    await page.evaluate(()=>window.render(window.current));
    await page.waitForSelector('figure.board-photo img',{timeout:2000});
    await page.locator('.board-dots button').first().click();
    await page.waitForFunction(()=>seen.at(-1)===1);
    await page.locator('.board-dots button').last().click();
    await page.waitForFunction(()=>seen.at(-1)===0);
    await page.waitForSelector('.board-pointer[data-on]',{state:'detached',timeout:9500});
    assert.deepEqual(errors,[]);
    console.log(width,cases.length,'text targets, mixed image, rejected image, page selection and expiry OK');
    await page.close();
  }));
} finally { await browser.close(); }
