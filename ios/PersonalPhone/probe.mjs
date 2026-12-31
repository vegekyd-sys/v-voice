// Run on a newly created simulator with the candidate installed. No production configuration.
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {generateKeyPairSync, randomUUID} from 'node:crypto'
import {readFileSync, existsSync, unlinkSync, writeFileSync, mkdtempSync, rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {checkEntries} from './entry-probe.mjs'

const [, , id, service, ...packages] = process.argv
assert.match(id, /^[A-F0-9-]{36}$/i)
const {createPokiRelay} = await import(pathToFileURL(resolve(service, 'lib/poki-relay.mjs')))
const bundle = 'com.versa.vvoice'
const sim = (...args) => execFileSync('xcrun', ['simctl', ...args], {encoding: 'utf8'})
const devices = Object.values(JSON.parse(sim('list', 'devices', '-j')).devices).flat()
assert(devices.some(d => d.udid === id && d.name.startsWith('VoiceOne-') && d.state === 'Booted'))
const apps = sim('listapps', id)
assert(!/nz\.zheha\.poki|CFBundleDisplayName\s*=\s*"?Poki/i.test(apps), 'Use a simulator without Poki installed')
const versions = Object.values(JSON.parse(readFileSync(new URL('versions.json', import.meta.url))))
function revision(app) {
  const read = key => execFileSync('plutil', ['-extract', key, 'raw', join(app, 'Info.plist')], {encoding:'utf8'}).trim()
  assert.equal(read('CFBundleIdentifier'), bundle)
  assert.equal(read('DTPlatformName'), 'iphonesimulator')
  assert(!read('PokiPersonalVKey') && !read('PersonalRelayHost'))
  if (standby) {
    const entry = new URL(read('VVoicePublicServiceURL'))
    assert.equal(entry.hostname,'127.0.0.1','standby test requires a loopback Voice service')
  }
  const commit = read('PersonalPhoneRevision')
  assert(versions.some(v => v.commit === commit))
  return commit
}
const {personalRequests} = await import(pathToFileURL(resolve(service, 'lib/personal-request.mjs')))
const {privateKey, publicKey} = generateKeyPairSync('ed25519')
const dir = mkdtempSync(join(tmpdir(), 'voice-one-'))
const key = join(dir, 'test.pem')
let sign
try {
  writeFileSync(key, privateKey.export({format:'pem', type:'pkcs8'}), {mode:0o600, flag:'wx'})
  sign = personalRequests(key)
} finally {
  if (existsSync(key)) unlinkSync(key)
  rmdirSync(dir)
}
let file, previous, mode
const issued = []
function authorizeTask(session, task) {
  if (mode === 'replay') return previous
  if (mode === 'tamper') return sign(session, task + '!')
  issued.push(task)
  previous = sign(session, task)
  return previous
}
let phones = []
let firstIdentity
const marker = 'voice-fixture-' + randomUUID()
const markerPath = () => join(sim('get_app_container', id, bundle, 'data').trim(), 'Documents', marker)
let createdMarker = false
const standby = packages[0] === '--standby'
if (standby) {
  assert.equal(packages.length,1)
  assert(devices.find(d => d.udid === id).name.startsWith('VoiceOne-Background-'))
}
const relay = createPokiRelay({authorizeTask, phones: () => phones, requestTimeoutMs: standby ? 60_000 : 5000})
const server = createServer((req, res) => res.writeHead(404).end())
let link, rejecting = false, refusedConnections = 0
server.on('upgrade', (req, socket, head) => {
  try {
    // Model an unreachable relay locally. Leave the simulator and Mac network intact.
    if (rejecting) { refusedConnections++; socket.destroy(); return }
    if (!phones.length) phones = [JSON.parse(readFileSync(file))]
    link = socket
    relay.handleUpgrade(req, socket, head)
  } catch { socket.destroy() }
})
await new Promise(ok => server.listen(0, '127.0.0.1', ok))
try {
  if (standby) {
    revision(sim('get_app_container', id, bundle, 'app').trim())
    file = join(sim('get_app_container', id, bundle, 'data').trim(), 'tmp/probe.json')
    const {checkStandby} = await import('./Tests/standby.mjs')
    await checkStandby({service, relay, sim, id, bundle, publicKey, server, issued, file,
      offline:value=>{rejecting=value; return refusedConnections},
      identity:()=>phones[0], socket:()=>link, setMode:x=>{mode=x}})
  }
  for (const app of standby ? [] : packages.length ? packages : [null, null]) {
    const expected = app && revision(app)
    if (app) sim('install', id, resolve(app))
    const current = revision(sim('get_app_container', id, bundle, 'app').trim())
    if (app) assert.equal(current, expected)
    console.log('Testing', versions.find(v => v.commit === current).tag)
    file = join(sim('get_app_container', id, bundle, 'data').trim(), 'tmp/probe.json')
    assert(!existsSync(file), 'Use a clean simulator')
    try {
      execFileSync('xcrun', ['simctl', 'launch', id, bundle, '--phone-offline-review'], {
        env: {...process.env, SIMCTL_CHILD_PHONE_TEST_PORT: String(server.address().port),
              SIMCTL_CHILD_PHONE_TEST_PUBLIC_KEY: publicKey.export({format:'jwk'}).x}
      })
      for (let i = 0; i < 150 && !relay.connected(phones[0]?.label); i++) await delay(200)
      const label = phones[0]?.label
      assert(label && relay.connected(label), 'No signed hello')
      if (firstIdentity) {
        assert(phones[0].label === firstIdentity.label && phones[0].secretHash === firstIdentity.secretHash, 'identity changed across launches')
        assert.equal(readFileSync(markerPath(), 'utf8'), marker)
        console.log('PASS Keychain identity, connector and app container persisted across launches')
      } else {
        writeFileSync(markerPath(), marker, {flag:'wx'})
        createdMarker = true
      }
      firstIdentity = phones[0]
      console.log('PASS single app, local Ed25519 hello and connector verification')
      const status = await relay.callTool(label, 'status')
      assert(!status.isError && status.content.some(x => x.text?.includes('runner:')))
      console.log('PASS MCP initialize and status, device transport disabled')
      const task = 'fixture: 263 * 37'
      mode = 'valid'
      const ok = await relay.callTool(label, 'ask_poki', {task})
      assert(!ok.isError && ok.content.some(x => x.text === 'fixture: 9731'), 'signed fixture failed')
      for (mode of ['replay', 'tamper']) {
        const bad = await relay.callTool(label, 'ask_poki', {task})
        assert(bad.isError && bad.content.some(x => x.text?.includes('signed owner task required')))
      }
      await assert.rejects(relay.callTool(label, 'ask_poki', {task, personalV:{}}), /cannot supply/)
      console.log('PASS signed ask_poki fixture and replay, tamper, caller-proof rejection')
      mode = 'valid'
      await checkEntries({service, relay, label, issued})
      // Lose the transport, not the process or the identity. The next signed hello must
      // be from the same phone; never submit a second copy of the task on reconnect.
      const count = issued.length
      const dropped = link
      dropped.destroy()
      for (let i = 0; i < 90 && (link === dropped || !relay.connected(label)); i++) await delay(100)
      assert(link !== dropped && relay.connected(label), 'No second signed hello after disconnect')
      const reconnected = await relay.callTool(label, 'status')
      assert(!reconnected.isError)
      assert.equal(issued.length,count)
      console.log('PASS signed reconnection to the same relay after a socket drop')
      phones = []
      assert(!relay.connected(label))
      await assert.rejects(relay.callTool(label, 'status'), /not connected/)
      console.log('PASS revocation closes the session and refuses further calls')
    } finally {
      try { sim('terminate', id, bundle) } catch {}
      if (existsSync(file)) unlinkSync(file)
    }
  }
} finally {
  relay.close()
  server.close()
  if (createdMarker) {
    const path = markerPath()
    if (existsSync(path) && readFileSync(path, 'utf8') === marker) unlinkSync(path)
  }
}
