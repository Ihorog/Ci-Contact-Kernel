#!/usr/bin/env python3
"""Disposable local replay test; no Android, Auth, network provider or real owner."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

BASE = "http://127.0.0.1:18791"
ROOT = Path(__file__).resolve().parents[2]

def post(path, body, headers=None):
    req = urllib.request.Request(BASE + path, json.dumps(body).encode(),
                                 {"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, None

with tempfile.TemporaryDirectory() as directory:
    folder = Path(directory)
    server = None
    def start():
        process = subprocess.Popen([sys.executable, str(ROOT / ".github/scripts/ci-point-synthetic-executor.py")],
                                   cwd=ROOT, env={**os.environ, "CI_SYNTHETIC_DIR": directory},
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(50):
                if process.poll() is not None:
                    raise RuntimeError("fixture failed to start")
                try:
                    if post("/ci/context", {})[0] == 200:
                        return process
                except (OSError, urllib.error.URLError):
                    pass
                time.sleep(.1)
            raise RuntimeError("fixture unavailable")
        except BaseException:
            process.terminate()
            process.wait(timeout=5)
            raise

    try:
        server = start()
        op = "ci-op-" + str(uuid.uuid4())
        signal = {"signalId": op, "idempotencyKey": op}
        headers = {"Idempotency-Key": op}
        status, first = post("/ci/signal", signal, headers)
        assert status == 200 and first["task"]["signalId"] == op
        assert post("/ci/signal", signal, headers) == (200, first)
        status, context = post("/ci/context", {})
        assert status == 200 and not (folder / "receipt.json").exists()
        request = {"operation_id": op, "card": context["cards"][0]}
        status, result = post("/ci/action", request)
        assert status == 200
        artifact = folder / "ci-test.mp3"
        data = artifact.read_bytes()
        receipt_file = folder / "receipt.json"
        receipt = receipt_file.read_bytes()
        evidence = result["result"]["evidence"]
        assert evidence == json.loads(receipt)
        assert evidence["operation_id"] == op and evidence["reads"] == 1
        assert evidence["sha256"] == hashlib.sha256(data).hexdigest()
        assert evidence["bytes"] == len(data) and evidence["verified"] is True
        # Remove the source: any accidental re-read now fails. A replay must
        # return the previously verified historical receipt, not fresh evidence.
        artifact.unlink()
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            repeated = list(pool.map(lambda _: post("/ci/action", request), range(16)))
        assert repeated == [(200, result)] * 16
        assert receipt_file.read_bytes() == receipt
        assert post("/ci/action", {**request, "operation_id": "ci-op-" + str(uuid.uuid4())})[0] == 409
        assert post("/ci/action", {**request, "card": {"id": "other"}})[0] == 409
        # Another context may arrive without changing the originating receipt.
        other = "ci-op-" + str(uuid.uuid4())
        assert post("/ci/signal", {"signalId": other, "idempotencyKey": other},
                    {"Idempotency-Key": other})[0] == 200
        assert post("/ci/action", request) == (200, result)
        assert post("/ci/action", {**request, "operation_id": other})[0] == 409
        server.terminate()
        server.wait(timeout=5)
        server = start()
        assert post("/ci/action", request) == (200, result)
        assert receipt_file.read_bytes() == receipt
        print("CI_SYNTHETIC_REUSE_VERIFIED=PASS operation=" + op
              + " reads=1 replay=16/16 restart=1 interleaved=1 conflict=3/3")
        print("artifact_sha256=" + evidence["sha256"])
        print("receipt_sha256=" + hashlib.sha256(receipt).hexdigest())
        receipt_file.write_text('{"operation_id":"wrong","verified":true}')
        assert post("/ci/action", request)[0] == 409
        print("CI_SYNTHETIC_INVALID_RECEIPT=PASS")
    finally:
        if server is not None and server.poll() is None:
            server.terminate()
            server.wait(timeout=5)
