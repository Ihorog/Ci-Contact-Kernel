#!/usr/bin/env python3
import json
import os
import re
import subprocess
import sys
import time
import uuid
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ci_context_runtime import resolve_context_cards, execute_context_card

HOST = os.getenv("CI_LOCAL_AI_HOST", "0.0.0.0")
PORT = int(os.getenv("CI_LOCAL_AI_PORT", "8791"))
MODEL = os.getenv("CI_LOCAL_AI_MODEL", "qwen3:4b-instruct-2507-q4_K_M")
OLLAMA_URL = os.getenv("CI_OLLAMA_URL", "http://127.0.0.1:11434/api/chat")
VAULT_SCRIPT = Path(os.getenv("CI_VAULT_SCRIPT", r"C:\Users\simei\Ci-Rebuild\CiVault.ps1"))
MAX_MEDIA_DIRS = int(os.getenv("CI_MEDIA_MAX_DIRS", "80"))
MAX_MEDIA_ITEMS = int(os.getenv("CI_MEDIA_MAX_ITEMS", "40"))
RUNTIME_LOCATION = os.getenv(
    "CI_LOCAL_AI_LOCATION",
    "CiHub" if os.name == "nt" else "Orange",
)

IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".gif", ".bmp"}
VIDEO_EXT = {".mp4", ".mkv", ".avi", ".mov", ".webm", ".m4v", ".ts"}

SYSTEM_PROMPT = """Ти локальний процесор намірів Сі. Відповідай українською.
Поверни ЛИШЕ JSON без markdown. Не вигадуй виконання зовнішніх дій.
action: answer|open_gpt|media_search|vault_list|previous|next|tools|collapse_current|collapse_all|restore_context.
Для фото/відео/фільмів використовуй media_search і media_kind: photo|video|movie|any.
Якщо користувач прямо просить GPT/ChatGPT — open_gpt. Для звичайної розмови — answer.
Поля: action, answer, query, media_kind, requires_confirmation. Не додавай executor/evidence/projection — їх формує сервер.
requires_confirmation=true для видалення, фінансової, публічної або незворотної дії."""

def _json_request(url, payload, timeout=45):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _chat_requested(text):
    return bool(re.fullmatch(
        r"(?:будь ласка[, ]+)?(?:відкрий|відкрити|запусти|покажи|open|launch)\s+"
        r"(?:чат(?:\s+(?:із|з))?\s+)?(?:gpt|chatgpt|чат|чатгпт|джипіті)[.!?]?",
        text.strip(), re.IGNORECASE,
    ))


def _fallback(text):
    low = text.lower().strip()
    if _chat_requested(text):
        return {"action": "open_gpt", "answer": "", "query": text, "media_kind": "any", "requires_confirmation": False}
    if any(token in low for token in ("фото", "фотограф", "знімк")):
        return {"action": "media_search", "answer": "", "query": text, "media_kind": "photo", "requires_confirmation": False}
    if any(token in low for token in ("фільм", "кіно")):
        return {"action": "media_search", "answer": "", "query": text, "media_kind": "movie", "requires_confirmation": False}
    if any(token in low for token in ("відео", "ролик")):
        return {"action": "media_search", "answer": "", "query": text, "media_kind": "video", "requires_confirmation": False}
    if "назад" in low:
        return {"action": "previous", "answer": "", "query": text, "media_kind": "any", "requires_confirmation": False}
    if "далі" in low or "вперед" in low:
        return {"action": "next", "answer": "", "query": text, "media_kind": "any", "requires_confirmation": False}
    return {"action": "answer", "answer": "Не вдалося опрацювати запит у Ci.", "query": text, "media_kind": "any", "requires_confirmation": False}

def resolve_intent(text, context=None):
    if _chat_requested(text):
        return _fallback(text)
    context = context or {}
    relevant = {key: context[key] for key in ("locale", "surface", "verified_resources") if context.get(key)}
    payload = {
        "model": MODEL,
        "stream": False,
        "format": "json",
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps({"request": text, "context": relevant}, ensure_ascii=False)},
        ],
        "options": {"temperature": 0.15},
    }
    try:
        raw = _json_request(OLLAMA_URL, payload)
        content = raw.get("message", {}).get("content", "")
        result = json.loads(content)
        if result.get("action") == "open_gpt":
            return _fallback(text)
        result.setdefault("action", "answer")
        result.setdefault("answer", "")
        result.setdefault("query", text)
        result.setdefault("media_kind", "any")
        result.setdefault("requires_confirmation", False)
        result["processor"] = "local-ollama"
        result["model"] = MODEL
        return result
    except Exception as exc:
        result = _fallback(text)
        result["processor"] = "fallback"
        result["model"] = None
        result["processor_error"] = str(exc)[:180]
        return result


def _vault_list(path=""):
    if os.name != "nt":
        operator_root = os.getenv(
            "CI_OPERATOR_RUNTIME_ROOT",
            "/home/kazkar/cit/modules/ci_operator",
        )
        if operator_root not in sys.path:
            sys.path.insert(0, operator_root)
        import ci_operator_runtime
        result = ci_operator_runtime.vault("list", path=path)
        if not result.get("ok"):
            raise RuntimeError(str(result.get("error") or "vault_list_failed")[-300:])
        return result

    command = [
        "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", str(VAULT_SCRIPT), "-Action", "list", "-Path", path,
    ]
    run = subprocess.run(command, capture_output=True, text=True, timeout=35)
    if run.returncode != 0:
        raise RuntimeError((run.stderr or run.stdout or "vault_list_failed")[-300:])
    lines = [line.strip() for line in run.stdout.splitlines() if line.strip().startswith("{")]
    if not lines:
        raise RuntimeError("vault_list_no_json")
    return json.loads(lines[-1])


def _relative_vault_path(raw):
    value = str(raw or "").replace("\\", "/")
    value = re.sub(r"^https?://[^/]+", "", value, flags=re.I)
    value = re.sub(r"^/webdav/[^/]+/", "", value, flags=re.I)
    return value.strip("/")

def _matches_kind(name, kind):
    ext = Path(name).suffix.lower()
    if kind == "photo":
        return ext in IMAGE_EXT
    if kind in {"video", "movie"}:
        return ext in VIDEO_EXT
    return ext in IMAGE_EXT or ext in VIDEO_EXT


def search_media(query, kind="any"):
    words = [w for w in re.findall(r"[\wа-яіїєґ'-]+", query.lower(), re.I)
             if len(w) >= 3 and w not in {"покажи", "знайди", "фото", "фотографії", "відео", "фільми", "фільм", "мої", "наші"}]
    queue = deque([""])
    seen = set()
    matches = []
    scanned_dirs = 0
    failed_dirs = 0
    while queue and scanned_dirs < MAX_MEDIA_DIRS and len(matches) < MAX_MEDIA_ITEMS:
        current = queue.popleft()
        if current in seen:
            continue
        seen.add(current)
        scanned_dirs += 1
        try:
            listing = _vault_list(current)
        except Exception:
            failed_dirs += 1
            continue
        for item in listing.get("items", []):
            name = str(item.get("name") or "")
            path = _relative_vault_path(item.get("path") or name)
            if item.get("type") == "directory":
                if path and path not in seen:
                    queue.append(path)
                continue
            if not _matches_kind(name, kind):
                continue
            haystack = (path + " " + name).lower()
            score = sum(1 for word in words if word in haystack)
            matches.append({
                "name": name, "path": path, "size": item.get("size"),
                "modified": item.get("modified"), "score": score,
            })
    matches.sort(key=lambda row: (row["score"], str(row.get("modified") or "")), reverse=True)
    checked_dirs = scanned_dirs - failed_dirs
    if failed_dirs == 0 and checked_dirs > 0:
        scan_status = "verified"
    elif checked_dirs > 0:
        scan_status = "partial"
    else:
        scan_status = "failed"
    return matches[:MAX_MEDIA_ITEMS], {
        "scannedDirectories": scanned_dirs,
        "checkedDirectories": checked_dirs,
        "failedDirectories": failed_dirs,
        "scanStatus": scan_status,
    }


def _executor_for(action, context=None):
    context = context or {}
    platform = str(context.get("platform") or "").strip().lower()
    source = str(context.get("source") or "").strip().lower()
    device = str(context.get("device") or "device").strip()
    is_android = platform == "android" or "android" in source
    is_windows = platform in {"windows", "win32"} or "cihub" in source or "desktop" in source

    if action in {"vault_list", "media_search"}:
        return {"id": "CI.VAULT", "location": RUNTIME_LOCATION, "mode": "local"}
    if action == "open_gpt":
        if is_android:
            return {"id": "ANDROID", "location": device, "platform": "android", "mode": "client", "target": "com.openai.chatgpt"}
        if is_windows:
            return {"id": "CIHUB", "location": device or "CiHub", "platform": "windows", "mode": "client", "target": "https://chatgpt.com/"}
        return {"id": "CI.CLIENT", "location": device, "platform": platform or "unknown", "mode": "client", "target": "chatgpt"}
    if action in {"previous", "next", "tools", "collapse_current", "collapse_all", "restore_context"}:
        return {"id": "CI.POINT", "location": device, "platform": platform or "unknown", "mode": "local"}
    return {"id": "CI.LOCAL_AI", "location": RUNTIME_LOCATION, "mode": "local"}

def _projection_for(result):
    action = result.get("action") or "answer"
    if result.get("requires_confirmation"):
        return {"state": "confirm", "message": result.get("answer") or "Потрібне підтвердження.", "items": []}
    if action in {"vault_list", "media_search"}:
        payload = result.get("result") or {}
        items = []
        for item in (payload.get("items") or [])[:3]:
            items.append({"label": str(item.get("name") or item.get("path") or "").strip(), "path": item.get("path")})
        return {"state": "result", "message": result.get("answer") or "", "items": items}
    if action == "answer":
        return {"state": "result", "message": result.get("answer") or "", "items": []}
    return {"state": "context", "message": "", "items": []}


def _evidence_for(result):
    action = result.get("action") or "answer"
    if result.get("requires_confirmation"):
        return {"state": "confirmation_required", "verified": False, "source": "CI.LOCAL_AI"}
    if action == "vault_list":
        items = (result.get("result") or {}).get("items") or []
        return {"state": "verified", "verified": True, "source": "CI.VAULT", "itemCount": len(items)}
    if action == "media_search":
        payload = result.get("result") or {}
        items = payload.get("items") or []
        verified = payload.get("scanStatus") == "verified"
        return {
            "state": "verified" if verified else "resolved",
            "verified": verified,
            "source": "CI.VAULT",
            "matchCount": len(items),
            "scannedDirectories": payload.get("scannedDirectories", 0),
            "checkedDirectories": payload.get("checkedDirectories", 0),
            "failedDirectories": payload.get("failedDirectories", 0),
            "scanStatus": payload.get("scanStatus") or "failed",
        }
    return {"state": "resolved", "verified": False, "source": result.get("processor") or "CI.LOCAL_AI"}


def _finalize_result(result, context=None):
    context = context or {}
    result["executor"] = _executor_for(result.get("action") or "answer", context)
    result["execution_context"] = {k: v for k, v in context.items() if v}
    result["evidence"] = _evidence_for(result)
    result["projection"] = _projection_for(result)
    result["result_id"] = f"ci-{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"
    result["protocol"] = "ci-context-action-v0.5"
    return result

def process_intent(text, context=None):
    result = resolve_intent(text, context)
    action = result.get("action")
    if action == "vault_list":
        listing = _vault_list("")
        result["result"] = listing
        result["answer"] = result.get("answer") or f"У сховищі бачу {len(listing.get('items', []))} елементів верхнього рівня."
    elif action == "media_search":
        items, scan_meta = search_media(result.get("query") or text, result.get("media_kind") or "any")
        result["result"] = {"items": items, **scan_meta}
        if items:
            result["answer"] = (
                f"Знайшов {len(items)} медіафайлів."
                if scan_meta["scanStatus"] == "verified"
                else f"Знайшов {len(items)} медіафайлів, але перевірка сховища неповна."
            )
        elif scan_meta["scanStatus"] == "failed":
            result["answer"] = "Не вдалося перевірити сховище для пошуку медіа."
        elif scan_meta["scanStatus"] == "partial":
            result["answer"] = "Збігів не знайшов, але перевірка сховища неповна."
        else:
            result["answer"] = "За поточним файловим індексом збігів не знайшов."
    return _finalize_result(result, context)


def resolve_si_context(payload):
    return resolve_context_cards(payload, _json_request, OLLAMA_URL, MODEL)


def execute_si_context_card(payload):
    return execute_context_card(payload, process_intent, _finalize_result, resolve_si_context)


class Handler(BaseHTTPRequestHandler):
    server_version = "CiLocalAI/0.5"

    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {
                "ok": True,
                "service": "CI.LOCAL_AI",
                "model": MODEL,
                "ollama": OLLAMA_URL,
                "tokenRequired": False,
                "protocol": "ci-context-action-v0.5",
            })
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        if self.path not in {"/ci/intent", "/ci/context", "/ci/action"}:
            self._send(404, {"ok": False, "error": "not_found"})
            return
        try:
            length = min(int(self.headers.get("Content-Length", "0")), 65536)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if self.path == "/ci/context":
                cards = resolve_si_context(payload)
                self._send(200, {"ok": True, "cards": cards, "protocol": "ci-context-action-v0.5"})
                return
            if self.path == "/ci/action":
                result, next_cards = execute_si_context_card(payload)
                self._send(200, {"ok": True, "result": result, "next_cards": next_cards,
                                 "protocol": "ci-context-action-v0.5"})
                return
            text = str(payload.get("text") or payload.get("message") or "").strip()
            if not text:
                self._send(400, {"ok": False, "error": "text_required"})
                return
            raw_context = payload.get("context")
            context = dict(raw_context) if isinstance(raw_context, dict) else {}
            for key in (
                    "source", "platform", "device", "surface", "locale",
                    "device_key_id", "verified_resources", "conversation"):
                if payload.get(key) is not None and key not in context:
                    context[key] = payload.get(key)
            result = process_intent(text, context)
            self._send(200, {"ok": True, **result})
        except ValueError as exc:
            self._send(400, {"ok": False, "error": str(exc)[:300]})
        except Exception as exc:
            self._send(500, {"ok": False, "error": str(exc)[:300]})


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(json.dumps({"ok": True, "service": "CI.LOCAL_AI", "host": HOST, "port": PORT, "model": MODEL}, ensure_ascii=False), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
