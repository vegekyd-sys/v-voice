"""Exercise the local TV shell without credentials, microphone samples or a real dial."""
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import local

PAGE = b"""<!doctype html>
<div class="call-page"><div class="avatar">
<img id="avatar" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">
</div></div><script type="module" src="/tv-entry.bundle.mjs"></script>"""
ENGINE = b"""
const state={owner:'test',version:1,generation:0,revision:0,model:'test',layout:'medium',
             call:'idle',focus:'expand',actions:{dial:true}};
window.vVoiceTV={snapshot:state,commitLayout(){},requestDial(){
  fetch('/dial');
  state.actions.dial=false;state.call='connected';state.generation++;state.revision++;
  return true;
}};
"""


class Entry(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        status, mime, body = 200, 'text/html', b''
        if path == '/':
            self.server.loads += 1
            if self.server.case == 'broken_connection' and self.server.loads == 1:
                self.close_connection = True
                return
            if self.server.case == 'offline' or (self.server.case == 'transient' and self.server.loads == 1):
                status = 503
            elif self.server.case == 'denied':
                status = 403
            elif self.server.case != 'missing_host' or self.server.loads > 1:
                body = PAGE
        elif path == '/tv-entry.bundle.mjs':
            mime, body = 'text/javascript', ENGINE
            if self.server.case == 'transient' and self.server.loads == 2:
                status, body = 502, b''
        elif path == '/dial':
            self.server.dials += 1
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)


def check(server, case, loads, dials):
    local.guard()
    local.adb('shell', 'am', 'force-stop', local.PACKAGE)
    previous = re.search(r'web_instance=([^,]*)', local.status()).group(1)
    server.case, server.loads, server.dials = case, 0, 0
    local.adb('shell', 'am', 'start', '-W', '-a', 'live.tianyi.vvoice.tv.action.START_CALL',
              '-n', local.COMPONENT)
    deadline = time.monotonic() + 5
    while re.search(r'web_instance=([^,]*)', local.status()).group(1) == previous:
        assert time.monotonic() < deadline, 'Service did not start'
        time.sleep(.1)
    state = local.wait_for('call_state=connected' if dials else 'failure_code=TV_PAGE_UNAVAILABLE', 22)
    if dials:
        assert 'model=test' in state, state
        time.sleep(1)
    else:
        local.wait_for('foreground=0', 5)
    print(case, server.loads, 'loads', server.dials, 'dials', flush=True)
    assert (server.loads, server.dials) == (loads, dials)


if __name__ == '__main__':
    local.guard()
    with ThreadingHTTPServer(('127.0.0.1', 26326), Entry) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        local.install()
        assert 'configured=0' in local.status(), 'Use an unconfigured lab emulator'
        local.adb('shell', 'appops', 'set', local.PACKAGE, 'SYSTEM_ALERT_WINDOW', 'allow')
        try:
            check(server, 'normal', 1, 1)
            check(server, 'broken_connection', 2, 1)
            check(server, 'transient', 3, 1)
            check(server, 'missing_host', 2, 1)
            check(server, 'offline', 3, 0)
            check(server, 'denied', 1, 0)
        finally:
            local.adb('shell', 'am', 'force-stop', local.PACKAGE)
            local.adb('reverse', '--remove', 'tcp:26326')
            server.shutdown()
