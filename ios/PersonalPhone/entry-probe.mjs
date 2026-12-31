// Exercise the two V entry points and the backend delegate on the same local signed relay.
// Only probe.mjs calls this after it has checked the dedicated simulator and the unbound app.
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync, writeFileSync, unlinkSync, rmdirSync, existsSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

export async function checkEntries({service, relay, label, issued, singleChat, slow = false, expected = '611'}) {
  const fromService = path => import(pathToFileURL(resolve(service, path)))
  const {createPokiWorker} = await fromService('lib/worker.mjs')
  const {createIphoneBackendEntry, IPHONE_BACKEND_PATH} = await fromService('lib/backend-entry.mjs')
  const {createIphoneMcp} = await fromService('../mcp/server.mjs')
  const {createIphoneClient} = await fromService('../core/client.js')
  const receipt = []
  const timeoutMs = slow ? 90_000 : singleChat ? 32_000 : 6000
  const operator = createPokiWorker({relay, label, record: event => receipt.push(event), maxMs: timeoutMs, callTimeoutMs: slow ? 60_000 : singleChat ? 30_000 : 5000})
  const token = randomBytes(32).toString('hex')
  const entry = createIphoneBackendEntry({operator, token: () => token})
  const server = createServer((req,res) => {
    if (!entry.handles(req.url)) return res.writeHead(404).end()
    return entry.handle(req,res)
  })
  const dir = mkdtempSync(join(tmpdir(), 'voice-entry-'))
  const tokenFile = join(dir,'token')
  let mcp
  try {
    writeFileSync(tokenFile, token, {flag:'wx',mode:0o600})
    await new Promise((ok,fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    const endpoint = 'http://127.0.0.1:' + server.address().port + IPHONE_BACKEND_PATH
    mcp = await createIphoneMcp({watchMs:0, env:{
      V_IPHONE_ENDPOINT:endpoint, V_IPHONE_TOKEN_FILE:tokenFile,
      V_IPHONE_TOOL_PROFILE:'handoff', V_IPHONE_TIMEOUT_MS:String(timeoutMs),
    }})
    const backend = createIphoneClient({endpoint,tokenFile,timeoutMs})
    const state = await backend.request('iphone.status', {})
    assert.equal(state.result.connected, true)
    const list = await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})
    assert.deepEqual(list.result.tools.map(tool => tool.name), ['ask_poki'])
    assert.deepEqual(Object.keys(list.result.tools[0].inputSchema.properties), ['task'])
    assert.equal((await mcp.call('look',{})).isError, true)
    assert.equal((await mcp.call('ask_poki',{check:true})).isError, true)
    const voice = async args => (await mcp.call('ask_poki',{...args,holder:'voice',details:true})).structuredContent
    const before = issued.length
    if (singleChat) {
      const result = await mcp.handle({jsonrpc:'2.0', id:3, method:'tools/call',
        params:{name:'ask_poki',arguments:{task:singleChat}}})
      const response = result.result.content[0].text.trim().split('\n')
      assert.match(response[0], /^status: ok\b/, response.join(' '))
      assert.deepEqual(response.slice(1), [expected])
      assert.deepEqual(issued.slice(before),[singleChat])
      const finished = receipt.filter(event => event.type==='iphone.task' && event.status==='done')
      assert.equal(finished.length,1)
      const {pokiCalls,waits} = finished[0].timing
      assert.equal(pokiCalls, 1 + waits)
      if (slow) {
        assert(waits >= 1 && waits <= 4, 'expected bounded status checks during one long task')
        console.log('PASS',waits,'status check(s) for one signed task')
      } else assert.equal(pokiCalls,1)
      return response[1]
    }
    const started = await voice({task:'fixture: 29 * 31'})
    assert.equal(started.state,'working')
    assert(started.taskId)
    const overlap = await mcp.call('ask_poki',{task:'fixture: 47 * 13',details:true})
    assert.equal(overlap.structuredContent.status,'busy')
    let result = started
    for (let n=0;n<80 && result.state==='working';n++) {
      await delay(50)
      result = await voice({check:true,taskId:started.taskId})
    }
    assert.equal(result.state,'done')
    assert.equal(result.text,'899')
    assert.deepEqual(issued.slice(before),['fixture: 29 * 31'])
    console.log('PASS voice task and poll, concurrent chat held busy, one signature')
    const chat = await mcp.handle({jsonrpc:'2.0',id:2,method:'tools/call',
      params:{name:'ask_poki',arguments:{task:'fixture: 47 * 13'}}})
    assert.match(chat.result.content[0].text,/\b611\b/)
    assert.doesNotMatch(chat.result.content[0].text,/answer \(field\)/)
    const direct = await backend.request('iphone.delegate',{task:'fixture: 53 * 17'})
    assert.equal(direct.status,'ok')
    assert.equal(direct.result.state,'done')
    assert.equal(direct.result.text,'901')
    assert.deepEqual(issued.slice(before),['fixture: 29 * 31','fixture: 47 * 13','fixture: 53 * 17'])
    const finished = receipt.filter(event => event.type==='iphone.task' && event.status==='done')
    assert.equal(finished.length,3)
    assert(finished.every(event => event.timing.pokiCalls===1))
    console.log('PASS chat MCP and direct V delegate, same simulator, one signed handoff per completion')
  } finally {
    mcp?.close()
    server.close()
    server.closeAllConnections()
    if (existsSync(tokenFile)) unlinkSync(tokenFile)
    rmdirSync(dir)
  }
}
