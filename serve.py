#!/usr/bin/env python3
"""Liefert Xenoglyph aus: nur die Seiten in PAGES, sonst nichts (kein .git, kein Verzeichnis-Listing).

Bindet 127.0.0.1:8770; ins Tailnet kommt die Seite über `tailscale serve --https=8443` auf dem Windows-Host.
Die Datei wird je Anfrage gelesen: Änderungen an index.html brauchen keinen Neustart. Nur Standardbibliothek.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PAGES = {"/": ROOT / "index.html", "/index.html": ROOT / "index.html",
         "/studio/": ROOT / "studio" / "index.html", "/studio/index.html": ROOT / "studio" / "index.html",
         "/heimbahn/": ROOT / "heimbahn" / "index.html", "/heimbahn/index.html": ROOT / "heimbahn" / "index.html"}
HOST, PORT = "127.0.0.1", 8770
HEADERS = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    # Alles steht inline in der Seite; verbinden darf sie sich nur mit dem eigenen Dienst (Koop, Rangliste).
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                               "img-src data:; connect-src https://xenoglyph.derniesner.workers.dev wss://xenoglyph.derniesner.workers.dev; "
                               "base-uri 'none'; frame-ancestors 'none'",
}


class Handler(BaseHTTPRequestHandler):
    server_version = "xenoglyph"
    sys_version = ""

    def _send(self, with_body: bool) -> None:
        path = self.path.split("?", 1)[0]
        if path + "/" in PAGES:   # wie GitHub Pages: Ordner ohne Schrägstrich weiterleiten
            self.send_response(301)
            self.send_header("Location", path + "/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path not in PAGES:
            self.send_error(404)
            return
        body = PAGES[path].read_bytes()
        self.send_response(200)
        for key, value in HEADERS.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if with_body:
            self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 (Name aus http.server)
        self._send(True)

    def do_HEAD(self) -> None:  # noqa: N802
        self._send(False)

    def log_message(self, fmt: str, *args) -> None:
        pass   # kein Zugriffslog: die Seite misst nichts


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
