"""Test server: live app UI at /ui/, harness files at /. Usage: python serve.py"""
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
UI = os.path.join(os.path.dirname(HERE), "ui")
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8", ".png": "image/png"}


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        if path.startswith("/ui/"):
            root, rel = UI, path[4:] or "index.html"
        else:
            root, rel = HERE, path[1:] or "tests.html"
        root = os.path.realpath(root)
        file = os.path.realpath(os.path.join(root, rel))
        if not file.startswith(root + os.sep) or not os.path.isfile(file):
            self.send_error(404)
            return
        with open(file, "rb") as f:
            body = f.read()
        if root != os.path.realpath(HERE) and rel == "index.html":
            at = body.find(b'<script type="module"')
            if at < 0:
                self.send_error(500, "no module script in index.html")
                return
            body = body[:at] + b'<script src="/mock.js"></script>\n' + body[at:]
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(os.path.splitext(file)[1], "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    print("http://127.0.0.1:8765/tests.html", flush=True)
    ThreadingHTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
