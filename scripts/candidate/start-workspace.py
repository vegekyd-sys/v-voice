#!/usr/bin/env python3
"""Start an isolated, owner-only Ultra Candidate workspace on the Linux candidate host.

Run as root, before start-relay-candidate.py. Pass the printed socket path as
VOICE_WORKSPACE_SOCKET to that Candidate alone. No credentials enter the worker.
Use different names for tests and for the personal Candidate. Never reuse an
image for another owner. No changes to Gateway, production Voice or system units.
"""
import argparse, hashlib, json, os, pathlib, re, subprocess, time

if not __debug__:
    raise SystemExit('Workspace isolation checks must be enabled')

p = argparse.ArgumentParser()
p.add_argument('--name', required=True)
p.add_argument('--artifact', required=True)
p.add_argument('--commit', required=True)
p.add_argument('--vlab-owner', help='Use only this Candidate’s own mounted project under the VLab agent workspace')
args = p.parse_args()
if args.vlab_owner and os.uname().nodename != os.environ.get('VOICE_LAB_EXPECTED_HOST'):
    raise SystemExit('VLab host not pinned or unexpected')
assert re.fullmatch(r'voice-' + ('d' if args.vlab_owner else 'c') + r'-[a-z0-9-]{2,18}', args.name)
assert re.fullmatch('[0-9a-f]{40}', args.commit)
name = args.name
source = pathlib.Path(args.artifact)
manifest = json.loads((source / 'manifest.json').read_text())
assert manifest['commit'] == args.commit
checks = {f['path']: f['sha256'] for f in manifest['files']}
run = lambda *params: subprocess.run(params, check=True, capture_output=True, text=True)
assert subprocess.run(['systemctl','is-active','--quiet',name]).returncode != 0
# A directory outside the Candidate's writable files, owned by root.
os.umask(0o077)
private = pathlib.Path('/var/lib') / name
private.mkdir(mode=0o700, exist_ok=True)
assert private.stat().st_uid == 0 and not private.is_symlink() and private.stat().st_mode & 0o077 == 0
root = private / args.commit
root.mkdir(mode=0o755, exist_ok=True)
assert not root.is_symlink()
os.umask(0o022)
root.chmod(0o755)
for directory in ['usr/bin','usr/lib','usr/lib64','usr/share/git-core','opt','run','dev','tmp','workspace','etc','app/lab/realtime-direct-tools']:
    (root / directory).mkdir(parents=True, exist_ok=True)
for link, target in [('bin','usr/bin'),('lib','usr/lib'),('lib64','usr/lib64')]:
    if not (root/link).is_symlink():
        (root/link).symlink_to(target)
for path in ['lab/realtime-direct-tools/workspace-worker.mjs','lab/voice-ai.mjs']:
    data = (source / path).read_bytes()
    assert hashlib.sha256(data).hexdigest() == checks[path]
    (root / 'app' / path).write_bytes(data)
# Debian routes some commands and shared libraries through /etc/alternatives.
# Recreate only links to files already in the read-only toolchain. Never
# mount the host configuration directory or follow aliases outside those trees.
data_mounts = []
if args.vlab_owner:
    from vlab_toolchain import package_data
    # Runtime templates and dictionaries are often packaged separately.
    # Only the isolated worker mounts them, never the whole host share tree.
    for data in package_data():
        (root / data.relative_to('/')).mkdir(mode=0o755, exist_ok=True)
        data_mounts.append('BindReadOnlyPaths=' + str(data))
    links = root / 'etc/alternatives'
    links.mkdir(mode=0o755, exist_ok=True)
    assert links.resolve() == links and links.stat().st_uid == 0
    for alias in pathlib.Path('/etc/alternatives').glob('*'):
        if not alias.is_symlink():
            continue
        try:
            target = alias.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if not any(target.is_relative_to(base) for base in ('/usr/bin', '/usr/lib', '/usr/lib64')) or not target.is_file():
            continue
        path = links / alias.name
        if path.is_symlink():
            assert path.readlink() == target
        else:
            path.symlink_to(target)
# The disk is private, finite and retained when the caller hangs up. Never
# format, follow or replace an existing workspace.
image = private / 'files.ext4'
if args.vlab_owner:
    lab = pathlib.Path('/srv/vlab-production-mirror/labs')
    assert json.loads((lab/'control/integration.json').read_text())['owner'] == args.vlab_owner
    project = lab/'instances/db91-parity/workspace/w1/projects'/name
    assert project.resolve() == project and project.is_mount()
    assert (project/'widgets').is_dir() and not (project/'widgets').is_symlink()
    # A second namespace reads only mounted guide sources. No guide trees
    # (including executable scripts) in the call's terminal, no keys, shell
    # or project in the reader. New folders need no manifest or deployment.
    base = lab/'instances/db91-parity'
    roots = {
        'openclaw-workspace': project.parent.parent/'skills',
        'agents-skills-project': project.parent.parent/'.agents/skills',
        'openclaw-managed': base/'state/skills',
        'openclaw-extra': base/'state/plugin-skills',
        'openclaw-bundled': base/'runtime/openclaw/skills',
    }
    aliases = {}
    # The lab installs some managed and plugin skills as links. Pin only
    # their canonical skill roots, never an arbitrary replacement target.
    for src in ['openclaw-managed', 'openclaw-extra']:
        for path in roots[src].iterdir():
            if not path.is_symlink() or not re.fullmatch(r'[\w.-]+', path.name):
                continue
            target = path.resolve()
            directory = target.parent
            if target.name != path.name or directory.name != 'skills' or not directory.is_dir():
                continue
            if not (directory == base/'.agents/skills' or directory.is_relative_to(base/'runtime')
                    or directory.is_relative_to(base/'capability-alignment-20260911/plugin-sources')):
                continue
            group = next((k for k,v in roots.items() if v == directory), 'linked-'+str(len(roots)))
            roots[group] = directory
            aliases[src+'/'+path.name] = {'link':os.readlink(path),'root':group}
    assert all(v.resolve()==v and v.is_dir() and re.fullmatch(r'[/\w@+.-]+',str(v)) for v in roots.values())
    reader = name+'-guides'
    assert subprocess.run(['systemctl','is-active','--quiet',reader]).returncode != 0
    (root/'app/guides.mjs').write_bytes((source/'scripts/candidate/vlab-skills.mjs').read_bytes())
    props = [
        'RootDirectory='+str(root),'User=lab-db91-parity','Group=lab-db91-parity','UMask=0007',
        'RuntimeDirectory='+reader,'RuntimeDirectoryMode=0750','ProtectSystem=strict',
        'BindReadOnlyPaths=/usr/lib /usr/lib64 /opt/node-v22.23.1/bin/node:/opt/node',
        *['BindReadOnlyPaths='+str(v)+':/opt/guides/'+k for k,v in roots.items()],
        'PrivateDevices=yes','PrivateNetwork=yes','RestrictAddressFamilies=AF_UNIX',
        'ProtectProc=invisible','ProcSubset=pid','MountAPIVFS=yes','NoNewPrivileges=yes',
        'CapabilityBoundingSet=', 'RestrictNamespaces=yes','ProtectKernelTunables=yes',
        'MemoryMax=128M','TasksMax=32','CPUQuota=30%','LimitCORE=0','Restart=on-failure',
    ]
    subprocess.run(['systemd-run','--quiet','--collect','--unit='+reader,
                    *('--property='+prop for prop in props),
                    '--setenv=VOICE_LAB_ALIASES='+json.dumps(aliases,separators=(',',':')),
                    '/opt/node','/app/guides.mjs'],check=True)
    sock = pathlib.Path('/run')/reader/'guide.sock'
    for i in range(100):
        if sock.is_socket():
            break
        time.sleep(.1)
    assert sock.is_socket()
elif not image.exists():
    new = private / 'empty.ext4'
    with new.open('xb') as f:
        f.truncate(256 * 1024 * 1024)
    run('mkfs.ext4','-q','-F','-m','0',str(new))
    run('debugfs','-w','-R','set_inode_field / mode 040777',str(new))
    os.link(new, image)
    new.unlink()
if not args.vlab_owner:
    assert image.is_file() and not image.is_symlink()
properties = [
    'RootDirectory='+str(root), 'WorkingDirectory=/workspace', 'DynamicUser=yes', 'Group=' + ('lab-db91-parity' if args.vlab_owner else 'openclaw'),
    'RuntimeDirectory='+name, 'RuntimeDirectoryMode=0750', 'UMask=0007',
    'BindReadOnlyPaths=/usr/bin /usr/lib /usr/lib64 /usr/share/git-core /opt/node-v22.23.1/bin/node:/opt/node',
    *data_mounts,
    *(['BindPaths='+str(project)+':/workspace', 'BindReadOnlyPaths='+str(project/'widgets')+':/workspace/widgets'] if args.vlab_owner
      else ['MountImages='+str(image)+':/workspace:rw,nosuid,nodev']),
    'ProtectSystem=strict', 'ReadWritePaths=/workspace', 'TemporaryFileSystem=/tmp:rw,nosuid,nodev,size=32M,mode=1777',
    'NoNewPrivileges=yes', 'PrivateDevices=yes', 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX',
    'ProtectHome=yes', 'ProtectProc=invisible', 'ProcSubset=pid', 'InaccessiblePaths=-/sys -/proc',
    'CapabilityBoundingSet=', 'RestrictNamespaces=yes', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes',
    'ProtectControlGroups=yes', 'ProtectClock=yes', 'ProtectKernelLogs=yes', 'RestrictSUIDSGID=yes',
    'LockPersonality=yes', 'RestrictRealtime=yes', 'SystemCallArchitectures=native',
    'SystemCallFilter=~@privileged @mount @reboot @swap @raw-io @debug @obsolete',
    'MemoryMax=384M','MemorySwapMax=0','TasksMax=64','CPUQuota=75%','Nice=12','LimitNOFILE=512',
    'LimitCORE=0', 'KillMode=control-group','TimeoutStopSec=8s',
]
subprocess.run(['systemd-run','--quiet','--collect','--unit='+name,
    *('--property='+prop for prop in properties),
    '--setenv=HOME=/workspace','--setenv=PATH=/opt:/usr/bin:/bin','--setenv=LANG=C.UTF-8',
    '/opt/node','/app/lab/realtime-direct-tools/workspace-worker.mjs','--voice-isolated-worker'],check=True)
socket = pathlib.Path('/run') / name / 'work.sock'
for attempt in range(100):
    if socket.is_socket():
        print(socket)
        break
    time.sleep(0.1)
else:
    raise SystemExit('No workspace socket for '+name)
