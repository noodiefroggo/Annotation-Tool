"""Serves the viewer the way a website does, to test website mode on this computer.

There is no API here, so the viewer runs on its browser store, and it lives under /app/ so
relative paths are tested the way a site serves it under its own path.

    python web_preview.py [port]      then open http://localhost:<port>/app/
"""
import http.server
import mimetypes
import sys
from pathlib import Path

STATIC = Path(__file__).resolve().parent / "static"
mimetypes.add_type("text/javascript", ".mjs")


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        path = path.split("?", 1)[0]
        if path in ("/app", "/app/"):
            return str(STATIC / "index.html")
        if path.startswith("/app/static/"):
            name = path[len("/app/static/"):]
            if "/" not in name and ".." not in name:
                return str(STATIC / name)
        return str(STATIC / "missing")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3195
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
