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


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/ci/context":
            response = {"cards": [card]}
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
