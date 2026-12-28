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
p.add_argument('--share-skill', action='append', default=[], metavar='NAME=SHA256',
               help='Pin a reviewed VLab workspace SKILL.md as a read-only reference')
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
# The disk is private, finite and retained when the caller hangs up. Never
# format, follow or replace an existing workspace.
image = private / 'files.ext4'
if args.vlab_owner:
    lab = pathlib.Path('/srv/vlab-production-mirror/labs')
    assert json.loads((lab/'control/integration.json').read_text())['owner'] == args.vlab_owner
    project = lab/'instances/db91-parity/workspace/w1/projects'/name
    assert project.resolve() == project and project.is_mount()
    assert (project/'widgets').is_dir() and not (project/'widgets').is_symlink()
    # Only individually reviewed instructions. Do not mount the parent
    # workspace, skill scripts, credentials or live, replaceable symlinks.
    if args.share_skill:
        import secrets
        # A restart can withdraw a guide without changing the Voice commit.
        library = root/'opt'/('library-'+secrets.token_hex(6))
        assert not (project/'library').is_symlink()
        for item in args.share_skill:
            skill, sep, digest = item.partition('=')
            assert re.fullmatch('[a-z0-9][a-z0-9-]{0,62}', skill) and sep and re.fullmatch('[0-9a-f]{64}', digest)
            guide = project.parent.parent/'skills'/skill/'SKILL.md'
            assert guide.resolve() == guide and guide.is_file() and guide.stat().st_size <= 65536
            content = guide.read_bytes()
            assert hashlib.sha256(content).hexdigest() == digest
            target = library/skill/'SKILL.md'
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            target.chmod(0o444)
elif args.share_skill:
    raise SystemExit('Shared instructions require a leased VLab project')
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
    *(['BindPaths='+str(project)+':/workspace', 'BindReadOnlyPaths='+str(project/'widgets')+':/workspace/widgets'] if args.vlab_owner
      else ['MountImages='+str(image)+':/workspace:rw,nosuid,nodev']),
    *(['BindReadOnlyPaths='+str(library)+':/workspace/library'] if args.share_skill else []),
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
