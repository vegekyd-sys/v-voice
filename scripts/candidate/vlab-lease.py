"""VLab-only lease for a background test, held for the UNIX connection lifetime.
No arguments, commands or ownership names are accepted over the socket.
"""
import os
import pathlib
import re
import signal
import socket
import subprocess
import sys

project, owner = sys.argv[1:]
if (not os.environ.get('VOICE_LAB_EXPECTED_HOST') or socket.gethostname() != os.environ['VOICE_LAB_EXPECTED_HOST'] or os.geteuid()
        or not re.fullmatch('voice-d-[a-z0-9-]{1,18}', project)
        or not re.fullmatch('[a-z0-9-]{1,90}', owner)):
    sys.exit('Invalid VLab lease service')
control = pathlib.Path('/srv/vlab-production-mirror/labs/control')
cmd = ['/usr/local/bin/labctl', 'lease', 'integration', '--owner', owner]
sock = pathlib.Path('/run') / (project+'-lease') / 'lease.sock'
os.umask(0o117)
server = socket.socket(socket.AF_UNIX)
server.bind(str(sock))
server.listen(1)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True:
    client, _ = server.accept()
    with client:
        # Never take over a lease, even another manually held by this thread.
        if ((control/'integration.json').exists()
                or subprocess.run(cmd, capture_output=True).returncode):
            try:
                client.sendall(b'busy')
            except OSError:
                pass
            continue
        try:
            client.settimeout(220)
            client.sendall(b'ok')
            client.recv(1)
        except OSError:
            pass
        finally:
            subprocess.run(cmd+['--release', 'true'], check=True, capture_output=True)
