"""Real Windows PowerShell + local HTTP regressions for interruption and verified resume."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
BODY = bytes(range(256)) * 8192
DIGEST = hashlib.sha256(BODY).hexdigest()
state = {"mode": "resume", "ranges": [], "calls": 0}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        state['calls'] += 1
        if self.path == '/health':
            body = json.dumps({'ok': True, 'service': 'HaijingToolsOffline', 'version': 2}).encode() if state['mode'] == 'health' else b'not-haijing'
            self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        offset = int(self.headers.get('Range', 'bytes=0-').split('=')[1].split('-')[0])
        state['ranges'].append(offset)
        partial = state['calls'] == 1
        if state['mode'] == 'ignore':
            offset = 0
        self.send_response(206 if offset else 200)
        if offset:
            start = offset + 1 if state['mode'] == 'bad-range' else offset
            self.send_header('Content-Range', f'bytes {start}-{len(BODY)-1}/{len(BODY)}')
        self.send_header('Content-Length', str(len(BODY) - offset)); self.send_header('ETag', '"fixture-v1"'); self.end_headers()
        self.wfile.write(BODY[offset:offset + 262144] if partial else BODY[offset:])
        self.wfile.flush()
        if partial:
            self.close_connection = True


with tempfile.TemporaryDirectory(prefix='haijing-download-test-') as temp:
    temp = Path(temp)
    wrapper = temp / 'download.ps1'
    wrapper.write_text("param($Helper,$Url,$Out,$Hash)\n$ErrorActionPreference='Stop'\n. $Helper\ntry { Get-HaijingVerifiedDownload -Urls @($Url) -Destination $Out -Sha256 $Hash -Label '测试组件' } catch { Write-Host $_.Exception.Message; exit 7 }\n", encoding='utf-8-sig')
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    shell = shutil.which('powershell.exe') or shutil.which('pwsh')
    assert shell, 'PowerShell is required'
    def download(mode, expected_ok=True, digest=DIGEST):
        state.update(mode=mode, ranges=[], calls=0)
        out = temp / (mode + '.bin')
        cmd = [shell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(wrapper), str(ROOT/'installer/Download.ps1'), f'http://127.0.0.1:{server.server_port}/file', str(out), digest]
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45)
        assert (result.returncode == 0) == expected_ok, (mode, result.stdout.decode('utf-8', errors='replace'), result.stderr.decode('utf-8', errors='replace'))
        if expected_ok:
            assert out.read_bytes() == BODY
        else:
            assert not out.exists(), 'unverified bytes became an installed file'
        return cmd
    try:
        cmd = download('resume')
        assert state['ranges'][0] == 0 and state['ranges'][1] > 0, state
        previous = state['calls']; subprocess.run(cmd, check=True, stdout=subprocess.PIPE, timeout=20)
        assert state['calls'] == previous, 'verified download was fetched again'
        download('ignore'); assert state['ranges'][1] > 0, state
        download('bad-range', expected_ok=False)
        download('bad-hash', expected_ok=False, digest='0'*64)
        # Probe actual health parsing, not just whether a TCP port accepts connections.
        health = temp / 'health.ps1'
        health.write_text('param($Helper,$Port)\n. $Helper\nGet-HaijingHealth -Port $Port | ConvertTo-Json -Compress\n', encoding='utf-8-sig')
        for mode, wanted in [('health','ready'), ('foreign','foreign')]:
            state.update(mode=mode, calls=0)
            r = subprocess.run([shell,'-NoProfile','-ExecutionPolicy','Bypass','-File',str(health),str(ROOT/'installer/Diagnostics.ps1'),str(server.server_port)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15)
            assert r.returncode == 0, r.stderr
            assert json.loads(r.stdout.decode('utf-8-sig'))['state'] == wanted, r.stdout
        print('PASS: interrupted range resume, ignored range restart, wrong-range refusal, SHA rejection, verified cache reuse, health identity')
    finally:
        server.shutdown(); server.server_close(); thread.join()
