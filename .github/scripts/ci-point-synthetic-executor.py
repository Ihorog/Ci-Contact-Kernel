#!/usr/bin/env python3
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


directory = Path(os.environ["CI_SYNTHETIC_DIR"])
audio = directory / "ci-test.mp3"
audio.write_bytes(b"ID3syntheticdata")
receipt = directory / "receipt.json"
card = {
    "id": "synthetic-mp3-metadata",
    "label": "Метадані тестового MP3",
    "context": {"intent": "Метадані тестового MP3", "state": "actual"},
    "routing": {"action": "read_synthetic_mp3"},
    "execution": {"mode": "local", "status": "ready", "requiresConfirmation": False},
}


web_card = {
    **card, "id": "synthetic-web-choice", "label": "Вибрати запис",
    "context": {"intent": "Вибрати запис", "state": "actual"},
    "routing": {"action": "list_synthetic_items"},
}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/ci-point/action/":
            self.send_error(404)
            return
        data = Path("public/ci-point/action/index.html").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        web_mode = (directory / "web-mode").exists()
        if self.path == "/ci/signal":
            key = body.get("signalId", "")
            if not key.startswith("ci-op-") or key != self.headers.get("Idempotency-Key") or key != body.get("idempotencyKey"):
                self.send_error(409)
                return
            response = {"task": {"id": "receipt-" + key, "signalId": key, "idempotencyKey": key, "status": "QUEUED"}}
            (directory / "signal.json").write_text(json.dumps(response))
        elif self.path == "/ci/context":
            response = {"cards": [web_card if web_mode else card]}
        elif self.path == "/ci/action" and web_mode:
            operation_id = body.get("operation_id", "")
            if (not operation_id.startswith("ci-op-") or
                    body.get("card", {}).get("id") != web_card["id"]):
                self.send_error(409)
                return
            with (directory / "web-operations").open("a") as out:
                out.write(operation_id + "\n")
            response = {"result": {
                "query": "Вибрати запис", "action": "answer",
                "projection": {"items": ["First", "Second", "Third", "Fourth"]},
                "requires_confirmation": False,
                "evidence": {"operation_id": operation_id, "source": "synthetic-local-executor"},
            }}
        elif self.path == "/ci/action":
            operation_id = body.get("operation_id", "")
            if (receipt.exists() or not operation_id.startswith("ci-op-")
                    or body.get("card", {}).get("id") != card["id"]):
                self.send_error(409)
                return
            with audio.open("rb") as stream:
                size = len(stream.read())
            evidence = {
                "operation_id": operation_id,
                "name": audio.name,
                "bytes": size,
                "reads": 1,
                "verified": True,
                "source": "synthetic-local-executor",
            }
            receipt.write_text(json.dumps(evidence), encoding="utf-8")
            response = {"result": {
                "action": "answer",
                "answer": f"{audio.name} · {size} bytes",
                "requires_confirmation": False,
                "evidence": evidence,
            }}
        else:
            self.send_error(404)
            return
        data = json.dumps(response, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


HTTPServer(("127.0.0.1", 18791), Handler).serve_forever()
