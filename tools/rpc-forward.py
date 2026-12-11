"""Local JSON-RPC forwarder: lets tools that ignore HTTPS_PROXY (gnokey) reach a remote Gno RPC.
Usage: python3 rpc-forward.py https://rpc.onyx.testnets.gno.land/ 26657"""
import sys, urllib.request, http.server
UP, PORT = sys.argv[1], int(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def _go(self, body=None):
        url = UP.rstrip('/') + (self.path if self.path != '/' else '/')
        req = urllib.request.Request(url, data=body, method=self.command, headers={'content-type': 'application/json'})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    data = r.read(); self.send_response(r.status)
                    self.send_header('content-type', 'application/json'); self.send_header('content-length', str(len(data))); self._cors(); self.end_headers(); self.wfile.write(data); return
            except Exception as e:
                err = str(e)
        self.send_response(502); self._cors(); self.end_headers(); self.wfile.write(err.encode())
    def _cors(self):
        # Local testing only: lets a page on localhost call the forwarder.
        self.send_header('access-control-allow-origin', '*'); self.send_header('access-control-allow-headers', 'content-type')
    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.send_header('access-control-allow-methods', 'GET, POST'); self.end_headers()
    def do_POST(self): self._go(self.rfile.read(int(self.headers.get('content-length', 0))))
    def do_GET(self): self._go()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
