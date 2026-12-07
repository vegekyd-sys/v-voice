#!/usr/bin/env python3
"""Run on V as root. Starts a Candidate with production's models and settings:
its own Voice process on its own port, private state directory and HTTPS quick
tunnel, with a random entry token. The production Voice service is only read
(environment, node path, dependencies); the existing Gateway is used as a
client, never restarted. No call is placed and no model is called here.
Same shape as start-gpt-live-11.py, for any branch, by name and port.

  sudo python3 - --name one-codepath-20261203 --port 29703 --label '…' < start-relay-candidate.py
  sudo python3 - --name one-codepath-20261203 --port 29703 --stop < start-relay-candidate.py

--cli: this Candidate gets its own CLI socket and registry (<root>/cli, never
production's), for trying `v-voice` commands against it.

--env VOICE_KEY=value (repeatable): a Candidate-only setting on top of production's,
e.g. --env VOICE_TRAIT_TRIALS=seedrealtime-duplex for one arm of an A/B. Only VOICE_
names, and not one of the ownership keys removed below.
--synthetic: a synthetic-test Candidate for scripted calls (docs/UPDATE-GUIDE.md "合成测试 Candidate").
The service runs with VOICE_SYNTHETIC=1: bound to production's 接电话 group only (VOICE_PERSONAL_GROUP_CHAT_ID,
kept), no other entry, device or Feishu login; tools that write outside the group are refused. The home page says
so, release.json gets synthetic/syntheticSession, and <root>/synthetic.json marks it for scripts.
--synthetic-media: also lets it run the paid makaron media CLI (VOICE_SYNTHETIC_MEDIA=1). Off by default.
Without --synthetic a Candidate is for the owner's own acceptance calls only: scripts never dial it.
"""
import hashlib, json, os, pathlib, pwd, re, secrets, socket, subprocess, sys, time

import argparse
parser = argparse.ArgumentParser()
parser.add_argument('--name', required=True); parser.add_argument('--port', type=int, required=True)
parser.add_argument('--label', default='Candidate'); parser.add_argument('--summary', default='只在这个候选入口生效，未上线。')
parser.add_argument('--stop', action='store_true')
parser.add_argument('--cli', action='store_true')
parser.add_argument('--env', action='append', default=[])
parser.add_argument('--synthetic', action='store_true'); parser.add_argument('--synthetic-media', action='store_true')
args = parser.parse_args()

# Synthetic-test mode (--synthetic): the one 接电话 group and nothing else (lib/synthetic-gateway.mjs checks it again at start).
SYNTHETIC_DROP = ['VOICE_ENTRIES_FILE', 'VOICE_DEVICES_FILE', 'VOICE_DEVICE_VOLUME_FILE', 'VOICE_FEISHU_LOGIN_FILE', 'VOICE_PERSONAL_REPLY_ACCOUNT_ID',
                  'VOICE_IOS_PUBLIC_ENTRY', 'VOICE_XIAOZHI_PATH', 'VOICE_XIAOZHI_OTA_PATH', 'VOICE_XIAOZHI_PUBLIC_URL',
                  'VOICE_BACKEND_DEVICE_BUNDLE_ROOT', 'VOICE_BACKEND_DEVICE_MANIFEST_SHA256', 'VOICE_BACKEND_DEVICE_NODE', 'VOICE_BACKEND_DEVICE_ENDPOINT']
def synthetic_setup(env, manifest, synthetic, media):
    for key in ['VOICE_SYNTHETIC', 'VOICE_SYNTHETIC_MEDIA', 'VOICE_SYNTHETIC_BACKEND']:
        env.pop(key, None)
    if not synthetic:
        assert not media, '--synthetic-media needs --synthetic'
        return None
    assert any(item['path'] == 'lib/synthetic-gateway.mjs' for item in manifest['files']), 'This artifact predates synthetic mode'
    group = env.get('VOICE_PERSONAL_GROUP_CHAT_ID', '')
    assert re.fullmatch(r'oc_[a-f0-9]{32}', group), "Synthetic mode needs production's 接电话 group (VOICE_PERSONAL_GROUP_CHAT_ID)"
    for key in SYNTHETIC_DROP:
        env.pop(key, None)
    env['VOICE_SYNTHETIC'] = '1'
    if media:
        env['VOICE_SYNTHETIC_MEDIA'] = '1'
    return {'synthetic': True, 'syntheticSession': hashlib.sha256(('agent:makaron:feishu:group:' + group).encode()).hexdigest(), 'media': media}
def synthetic_marker(root, marker, account):
    # Non-private: what kind of Candidate this is, for scripts on V. Removed when started without --synthetic.
    path = root / 'synthetic.json'
    if not marker:
        path.unlink(missing_ok=True)
        return
    path.write_text(json.dumps({'version': root.name, **marker}))
    os.chmod(path, 0o644)
    os.chown(path, account.pw_uid, account.pw_gid)
SYNTHETIC_LABEL, SYNTHETIC_SUMMARY = '合成测试 Candidate', '合成测试 · 只连接电话群：后台只在本群回复，写日历、发消息、写文档被拒绝或只说明不执行。'
assert re.fullmatch(r'[a-z0-9-]{4,48}', args.name) and 29000 < args.port < 30000
NAME = args.name
root = pathlib.Path('/var/lib/v-voice-candidates') / NAME
unit, tunnel, port, source_unit = 'voice-' + NAME, 'voice-' + NAME + '-tunnel', args.port, 'openclaw-rtc-h5.service'
run = lambda *args: subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()
active = lambda name: subprocess.run(['systemctl', 'is-active', name], capture_output=True, text=True).stdout.strip() == 'active'

if args.stop:
    for name in [unit, tunnel]:
        # A transient unit is deleted when it stops: keep what it was started with.
        text = subprocess.run(['systemctl', 'cat', name], capture_output=True, text=True).stdout
        if text.strip():
            (root / f'{name}.unit.saved').write_text(text)
            os.chmod(root / f'{name}.unit.saved', 0o600)
        subprocess.run(['systemctl', 'stop', name], check=False)
    print(json.dumps({'stopped': [unit, tunnel], 'state': str(root)}))
    sys.exit(0)

manifest = json.loads((root / 'voice/manifest.json').read_text())
for item in manifest['files']:
    path = (root / 'voice' / item['path']).resolve()
    assert path.is_relative_to((root / 'voice').resolve())
    assert hashlib.sha256(path.read_bytes()).hexdigest() == item['sha256'], 'Candidate artifact hash mismatch: ' + item['path']
for name in [unit, tunnel]:
    assert not active(name), 'Own Candidate already running; use --stop first'
with socket.socket() as probe:
    probe.bind(('127.0.0.1', port))

pid = int(run('systemctl', 'show', source_unit, '-p', 'MainPID', '--value'))
assert pid > 1, 'Expected the running production Voice service as the environment source'
env = dict(item.split('=', 1) for item in pathlib.Path(f'/proc/{pid}/environ').read_text().split('\0') if '=' in item)
entry = next(arg for arg in pathlib.Path(f'/proc/{pid}/cmdline').read_text().split('\0') if arg.endswith('/lab/gpt-live-h5/server.mjs'))
node = os.readlink(f'/proc/{pid}/exe')
account = pwd.getpwnam(run('systemctl', 'show', source_unit, '-p', 'User', '--value') or 'openclaw')
marker = synthetic_setup(env, manifest, args.synthetic, args.synthetic_media)  # before anything is started

# Dependencies are copied, never linked: a Candidate must not write into production.
if not (root / 'voice/node_modules').exists():
    run('cp', '-a', '--reflink=auto', str(pathlib.Path(entry).parents[2] / 'node_modules'), str(root / 'voice/node_modules'))
for folder in ['state', 'transcripts', 'avatars', 'reports', 'tmp'] + (['cli'] if args.cli else []):
    (root / folder).mkdir(mode=0o700, exist_ok=True)
run('chown', '-R', f'{account.pw_name}:{account.pw_name}', str(root))
os.chmod(root, 0o700)

tunnel_started = int(time.time())
run('systemd-run', '--quiet', '--unit=' + tunnel, '--property=User=' + account.pw_name, '--property=UMask=0077',
    '/usr/local/bin/cloudflared', 'tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', f'http://127.0.0.1:{port}')
origin = None
for _ in range(40):
    # Only this start's lines: the unit name is reused, and an earlier tunnel's address is dead.
    # (Not api.trycloudflare.com: that is cloudflared's own request, named in its error when the request fails.)
    match = re.search(r'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com', run('journalctl', '-u', tunnel, '--no-pager', '--since', '@%d' % tunnel_started))
    if match:
        origin = match.group()
        break
    if not active(tunnel): break
    time.sleep(1)
assert origin, 'No HTTPS origin; inspect only this Candidate tunnel'

access = secrets.token_urlsafe(32)
# Production-only ownership: release control, device and entry maps, CLI socket, systemd runtime.
for key in ['VOICE_RELEASE_SOCKET', 'VOICE_RELEASE_BOOT_HOLD_UNTIL', 'VOICE_DEVICES_FILE', 'VOICE_DEVICE_VOLUME_FILE', 'VOICE_ENTRIES_FILE',
            'VOICE_FEISHU_LOGIN_FILE', 'VOICE_PERSONAL_REPLY_ACCOUNT_ID', 'VOICE_CLI_SOCKET', 'VOICE_CLI_REGISTRY',
            'INVOCATION_ID', 'JOURNAL_STREAM', 'MEMORY_PRESSURE_WATCH', 'MEMORY_PRESSURE_WRITE', 'RUNTIME_DIRECTORY', 'STATE_DIRECTORY', 'SYSTEMD_EXEC_PID']:
    env.pop(key, None)
env.update({'GPT_LIVE_H5_PORT': str(port), 'RTC_H5_PORT': str(port), 'GPT_LIVE_H5_BASE_PATH': '/voice', 'RTC_H5_BASE_PATH': '/voice',
            'GPT_LIVE_H5_PUBLIC_ORIGIN': origin, 'RTC_H5_PUBLIC_ORIGIN': origin, 'GPT_LIVE_H5_ACCESS_TOKEN': access, 'RTC_H5_ACCESS_TOKEN': access,
            'VOICE_STREAM_SPEAKER': '0',
            'RTC_H5_TRANSCRIPT_DIR': str(root / 'transcripts'), 'RTC_H5_AVATAR_LOG_DIR': str(root / 'avatars'), 'VOICE_CALL_REPORTS_DIR': str(root / 'reports'),
            'VOICE_IOS_BINDINGS_FILE': str(root / 'state/ios-grants.private.json'), 'VOICE_CANDIDATE_RELEASE_FILE': str(root / 'release.json'), 'TMPDIR': str(root / 'tmp')})
for item in args.env:
    key, _, value = item.partition('=')
    assert re.fullmatch(r'VOICE_[A-Z0-9_]{1,60}', key) and '\n' not in value, 'Only a VOICE_ setting: ' + key
    assert key not in ('VOICE_RELEASE_SOCKET', 'VOICE_CLI_SOCKET', 'VOICE_CLI_REGISTRY', 'VOICE_ENTRIES_FILE', 'VOICE_DEVICES_FILE', 'VOICE_SYNTHETIC', 'VOICE_SYNTHETIC_MEDIA'), 'Not an ownership key'
    assert key != 'VOICE_SYNTHETIC_BACKEND' or (args.synthetic and value == 'dry-run'), 'VOICE_SYNTHETIC_BACKEND=dry-run only with --synthetic'
    assert not args.synthetic or key not in SYNTHETIC_DROP + ['VOICE_PERSONAL_GROUP_CHAT_ID'], 'Not on a synthetic Candidate: ' + key
    env[key] = value
if args.cli:
    # A stale socket from an earlier start of this Candidate (the service refuses to take one over).
    (root / 'cli/control.sock').unlink(missing_ok=True)
    env.update({'VOICE_CLI_SOCKET': str(root / 'cli/control.sock'), 'VOICE_CLI_REGISTRY': str(root / 'cli/registry.json')})
launcher = "const fs=require('node:fs'),cp=require('node:child_process');const env=JSON.parse(fs.readFileSync(process.argv[2]));const p=cp.spawn(process.argv[3],process.argv.slice(4),{env,stdio:'inherit'});p.on('error',()=>{process.exitCode=1;});p.on('exit',code=>{process.exitCode=code??1;});"
release = {'version': NAME, 'label': args.label, 'summary': args.summary, 'sourceCommit': manifest['commit']}
if marker:
    release.update({'label': SYNTHETIC_LABEL if args.label == 'Candidate' else args.label, 'summary': SYNTHETIC_SUMMARY + args.summary, 'synthetic': True, 'syntheticSession': marker['syntheticSession']})
synthetic_marker(root, marker, account)
for name, value, mode in [('environment.private.json', json.dumps(env), 0o600), ('release.json', json.dumps(release, ensure_ascii=False), 0o600),
                          ('launch.private.cjs', launcher, 0o700), ('entry-link.private', f'{origin}/voice/#access={access}\n', 0o600)]:
    (root / name).write_text(value)
    os.chmod(root / name, mode)
    os.chown(root / name, account.pw_uid, account.pw_gid)

# Shares the production host: keep the Candidate small and low priority.
run('systemd-run', '--quiet', '--unit=' + unit, '--property=User=' + account.pw_name, '--property=WorkingDirectory=' + str(root / 'voice'),
    '--property=UMask=0077', '--property=KillMode=control-group', '--property=MemoryMax=1G', '--property=CPUQuota=100%', '--property=Nice=10',
    node, str(root / 'launch.private.cjs'), str(root / 'environment.private.json'), node, str(root / 'voice/lab/gpt-live-h5/server.mjs'))
ready = False
for _ in range(30):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1):
            ready = True
            break
    except OSError:
        time.sleep(1)
# A new quick tunnel answers 530 until Cloudflare has routed it; say whether the entry is reachable yet.
import urllib.request, urllib.error
reachable = False
for _ in range(30):
    try:
        urllib.request.urlopen(origin + '/voice/', timeout=8)
        reachable = True
    except urllib.error.HTTPError as error:
        reachable = error.code < 500
    except OSError:
        pass
    if reachable:
        break
    time.sleep(3)
print(json.dumps({'candidate': unit, 'tunnel': tunnel, 'sourceCommit': manifest['commit'], 'port': port, 'listening': ready, 'reachable': reachable, 'origin': origin,
                  'entryLinkFile': str(root / 'entry-link.private'), 'synthetic': bool(marker), 'sourceVoicePid': pid, 'usesExistingGateway': True, 'callStarted': False}))
