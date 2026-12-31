// A real unbound app, a foreground chat client, and ephemeral Ed25519 relay only.
// UI prompts in the command output refer exclusively to the dedicated simulator.
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFileSync, existsSync, unlinkSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {generateKeyPairSync, randomUUID, randomInt} from 'node:crypto'
import {checkEntries} from '../entry-probe.mjs'

async function until(check, message, ms=12_000) {
  const expires = Date.now() + ms
  while (Date.now() < expires) {
    if (check()) return
    await delay(120)
  }
  assert.fail(message)
}

export async function checkStandby({service,relay,sim,id,bundle,publicKey,server,issued,file,identity,socket,setMode,offline}) {
  const chat = 'test.vvoice.local.chat'
  const tmp = dirname(file)
  const history = join(tmp,'standby-receipts.json')
  const received = join(sim('get_app_container',id,chat,'data').trim(),'tmp/received')
  const trip = process.env.PHONE_SIM_ITINERARY === '1'
  const platform = execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim()+'/Platforms/iPhoneSimulator.platform/Developer'
  const simulatorSDK = trip ? {
    VVOICE_TRIP_SIM:id, POKI_SIMULATOR_DEVELOPER_DIR:platform,
    DYLD_FRAMEWORK_PATH:platform+'/Library/Frameworks:'+platform+'/Library/PrivateFrameworks',
    DYLD_LIBRARY_PATH:platform+'/usr/lib'
  } : {}
  const primary = publicKey.export({format:'jwk'}).x
  const peer = generateKeyPairSync('ed25519').publicKey.export({format:'jwk'}).x
  const label = () => identity()?.label
  const online = () => !!label() && relay.connected(label())
  const terminate = app => {
    try { execFileSync('xcrun',['simctl','terminate',id,app],{stdio:'ignore'}) } catch {}
  }
  const clean = path => { if (existsSync(path)) unlinkSync(path) }
  const launch = (app,env,...args) => execFileSync('xcrun',['simctl','launch',id,app,...args],{env:{
    HOME:process.env.HOME,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,
    ...Object.fromEntries(Object.entries(env).map(([k,v])=>['SIMCTL_CHILD_'+k,String(v)]))
  }})
  // simctl launch returns before the phone engine initializes. A slow launch
  // must not count as proof that the previous grant was rejected. Inspect only
  // the unbound simulator container, never log its preferences or cache.
  const library = join(dirname(tmp), 'Library')
  const log = join(library, 'Caches/poki-log.txt')
  const launched = '[app] Poki started ('
  const logLines = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []
  const lastStartup = () => logLines().findLast(line => line.includes(launched))
  const prefs = join(library,'Preferences',bundle+'.plist')
  // CFPreferences can defer the plist write until the app exits. Check at
  // that boundary, before relaunching, rather than sampling a live cache.
  const savedConsent = () => !existsSync(prefs) ? null : execFileSync('python3', [
    '-B', '-c', 'import plistlib,sys; print(int("personalV.standby.v1" in plistlib.load(open(sys.argv[1],"rb"))))', prefs
  ], {encoding:'utf8'}).trim() === '1'
  const checkConsent = expected => until(() => savedConsent() === expected,
      expected ? 'persistent grant not saved' : 'unexpected persistent grant', 12_000)
  let lastLink
  async function start({panel=true, publicKey=primary, expect=false, staleBoot=false, previousGrant}={}) {
    terminate(bundle)
    await until(()=>!online(), 'previous receiver still online')
    if (previousGrant !== undefined) {
      await checkConsent(previousGrant)
      console.log('PASS persisted consent on exit', previousGrant ? 'enabled' : 'cleared')
    }
    clean(history)
    clean(file)
    lastLink = socket()
    const previousStartup = lastStartup()
    launch(bundle, {...simulatorSDK, PHONE_TEST_PORT:server.address().port,PHONE_TEST_PUBLIC_KEY:publicKey},
       '--phone-standby-review',...(panel?['--voice-phone-setup']:[]),
       // Process-local NSArgumentDomain only. Force a mismatch with the app's
       // remembered boot, without changing iOS settings or touching credentials.
       ...(staleBoot?['-automationStartedBoot','1','-automationAllowance','()']:[]))
    if (expect) {
      await until(online, 'automatic restore failed')
      assert.notEqual(socket(),lastLink)
      assert.deepEqual(JSON.parse(readFileSync(file)),identity())
      console.log(panel ? 'PASS restore before manual stop' : 'PASS signed handshake after ordinary launch without opening the settings screen')
    } else {
      await until(() => {
        const started = lastStartup()
        return started && started !== previousStartup
      }, 'phone engine never initialized for offline check', 90_000)
      await delay(3200)
      assert(!online() && !existsSync(file) && socket()===lastLink,'connected without the matching grant')
      console.log('PASS new engine startup without a relay connection')
    }
  }
  const records = () => existsSync(history) ? JSON.parse(readFileSync(history)) : []
  const checkReceipts = count => {
    const events = records()
    assert.equal(events.length,count)
    for (const item of events) {
      assert(item.background && item.playing && item.outputOnly && item.mix && item.lease === false, JSON.stringify(item))
    }
    console.log('PASS',count,'background receipt(s), live playback, mixWithOthers, no input')
  }
  const enter = async prompt => {
    console.log('Simulator UI:',prompt)
    await until(online, 'no signed hello after consent',240_000)
    assert.notEqual(socket(),lastLink)
    assert.deepEqual(JSON.parse(readFileSync(file)),identity())
  }

  // A simulated "running" alone hid a real device race: a previous Rust
  // supervisor emitted idle after its replacement was already running.
  // Require a fresh mounted-only event after the *actual* idle transition.
  // Read only this isolated simulator's Voice cache, never print its contents.
  async function checkLauncherRestart() {
    const mounted = '[runner] using the computer-mounted developer disk image'
    await until(() => {
      const lines = logLines()
      const current = lines.findLastIndex(line => line.includes(launched))
      if (current < 0) return false
      const first = lines.findIndex((s,i) => i > current && s.includes(mounted))
      if (first < 0) return false
      const idle = lines.findIndex((s,i) => i > first && (s.includes('session close for standing by:') ||
                                                        s.includes('Automation Mode pause for standing by:')))
      if (idle < 0) return false
      const next = lines.findIndex((s,i) => i > idle && s.includes(mounted))
      if (next < 0) return false
      const resumed = lines.slice(next+1)
      assert(!resumed.some(s => s.endsWith('[runner] idle') || s.includes('Not started')),
             'stale launcher idled a live session')
      return resumed.some(s => s.includes('[session-timing] screen_read_succeeded'))
    }, 'missing Rust launcher start, idle, restart or successful screen read', 8_000)
    console.log('PASS real Rust launcher started, slept and restarted before a verified read')
  }

  async function chatRequest(seconds) {
    const token = randomUUID()
    // Generated after the Voice process launched. This random value goes only to the foreground UI.
    const gate = trip ? 'Gate-'+randomInt(10000,100000) : null
    const before = issued.length
    const initialLink = socket()
    const started = Date.now()
    let sent = 0
    let failure
    const entry = createServer(async (req,res) => {
      if (req.url !== '/'+token || req.method !== 'POST' || sent) return res.writeHead(403).end()
      try {
        sent = Date.now()
        console.log('POST from foreground chat after',sent-started,'ms')
        let input = ''
        for await (const chunk of req) input += chunk
        assert.equal(input, trip ? 'fixture: read itinerary' : 'fixture: 47 * 13')
        const result = await checkEntries({service,relay,label:label(),issued,singleChat:input,expected:gate ?? '611'})
        res.writeHead(200).end(result)
      } catch (error) { failure = error; res.writeHead(500).end() }
    })
    try {
      await new Promise(ok=>entry.listen(0,'127.0.0.1',ok))
      terminate(chat)
      clean(received)
      launch(chat,{...(gate ? {LOCAL_GATE:gate}:{}), LOCAL_CHALLENGE:token,LOCAL_DELAY:seconds,LOCAL_PORT:entry.address().port})
      console.log('Waiting',seconds,'s with chat in front, no tasks sent')
      // Separate a late foreground client timer from an unresponsive phone.
      await until(()=>failure || sent, 'foreground chat did not send', seconds*1000+90_000)
      await until(()=>failure || (existsSync(received) && readFileSync(received,'utf8')===token),
                  'no chat response after POST',38_000)
      if (failure) throw failure
      assert(sent-started>=seconds*1000)
      assert.equal(issued.length,before+1)
      assert(online())
      console.log('PASS signed receiver online at response, socket', socket()===initialLink ? 'retained' : 'reconnected')
      if (trip) console.log('PASS two foreground buttons and random gate readback',gate)
      console.log('PASS foreground chat to MCP ask_poki and back, delay',sent-started,'ms, round trip',Date.now()-sent,'ms')
      if (trip && seconds >= 80) await checkLauncherRestart()
    } finally { entry.close(); entry.closeAllConnections(); clean(received) }
  }

  try {
    await start()
    await enter('选择仅本次允许')
    const short = await relay.callTool(label(),'ask_poki',{task:'fixture: 263 * 37'})
    assert(!short.isError && short.content.some(x=>x.text==='fixture: 9731'))
    assert.equal(records()[0].playing,false)
    assert.equal(records()[0].lease,true)
    await start({previousGrant:false})
    console.log('PASS previous one-run consent did not restore')
    await enter('选择允许并保持连接，然后点完成')
    await delay(5500)
    const idle = Number(process.env.PHONE_SIM_IDLE_SECONDS || 185)
    assert(Number.isInteger(idle) && idle >= 3 && idle <= 900)
    await chatRequest(idle)
    checkReceipts(1)
    const dropped = socket(), n = issued.length
    const lost = Date.now()
    dropped.destroy()
    await until(()=>socket()!==dropped && online(),'no reconnect after background socket drop')
    assert.equal(issued.length,n)
    console.log('PASS signed background reconnect',Date.now()-lost,'ms, no replay')
    const outage = Number(process.env.PHONE_SIM_OUTAGE_SECONDS || 0)
    assert(Number.isInteger(outage) && outage >= 0 && outage <= 300)
    if (outage) {
      const last = socket(), blocked = offline(true)
      console.log('Rejecting relay connections for',outage,'s with chat in front')
      last.destroy()
      await until(()=>!online(),'stale phone connection during outage')
      await assert.rejects(relay.callTool(label(),'ask_poki',{task:'fixture: read itinerary'}),/not connected/)
      await delay(outage*1000)
      assert(!online())
      assert.equal(issued.length,n)
      const denied = offline(false) - blocked, restored = Date.now()
      assert(denied>0, 'expected at least one blocked reconnect')
      await until(()=>socket()!==last && online(),'no signed reconnect after extended outage',60_000)
      assert.equal(issued.length,n)
      checkReceipts(1)
      console.log('PASS',denied,'attempt(s) refused, background reconnect after recovery',Date.now()-restored,'ms, offline request never signed')
    }
    await checkEntries({service,relay,label:label(),issued})
    checkReceipts(4)
    const since = Date.now()
    await checkEntries({service,relay,label:label(),issued,singleChat:'fixture: slow 47 * 13',slow:true})
    console.log('PASS slow task, one signature, duration', Date.now()-since,'ms')
    assert(Date.now()-since >= 65_500)
    checkReceipts(5)
    await start({expect:true,panel:false,previousGrant:true})
    // Simulate an ordinary foreground open, without ever navigating to device settings.
    // Give the simulator's native foreground session time to open before switching apps.
    if (trip) await delay(2500)
    const restoredIdle = Number(process.env.PHONE_SIM_RESTORE_IDLE_SECONDS || 15)
    assert(Number.isInteger(restoredIdle) && restoredIdle >= 3 && restoredIdle <= 900)
    await chatRequest(restoredIdle)
    checkReceipts(1)
    for (const mode of ['tamper','replay']) {
      setMode(mode)
      const outcome = await relay.callTool(label(),'ask_poki',{task:trip ? 'fixture: read itinerary' : 'fixture: 47 * 13'})
      assert(outcome.isError && outcome.content.some(x=>x.text?.includes('signed owner task required')))
    }
    setMode('valid')
    checkReceipts(1)
    console.log('PASS tamper and replay refused after automatic restore')
    if (trip) {
      await start({expect:true,panel:false,staleBoot:true})
      await delay(1500)
      terminate(chat)
      launch(chat,{})
      await delay(2000)
      const before = issued.length
      const refused = await relay.callTool(label(),'ask_poki',{task:'fixture: read itinerary'})
      assert(!refused.isError && refused.content.some(x=>x.text?.startsWith('result: not done: 请在 V Voice 完成 iOS 自动化确认')))
      assert.equal(issued.length,before+1)
      assert.deepEqual(records(),[])
      console.log('PASS expired foreground authorization returns an explanation before doing any work')
      terminate(chat)
    }
    await start({expect:true})
    console.log('Simulator UI: 点停止并断开')
    await until(()=>!online(),'still online after stop',240_000)
    await assert.rejects(relay.callTool(label(),'status'),/not connected/)
    await start({previousGrant:false})
    console.log('PASS owner stop disconnects and clears automatic restore')
    await enter('再次选择允许并保持连接，准备检查验签公钥变化')
    await start({publicKey:peer,previousGrant:true})
    await start({previousGrant:false})
    console.log('PASS changed verifier requires new consent even after restoring old configuration')
  } finally {
    terminate(chat)
    terminate(bundle)
    clean(file)
    clean(history)
  }
}
