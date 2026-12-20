#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# The word-count example as a child-process connector in Python (JSON lines, SilkBroad/spec spec/connectors.md):
#   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
#     --connector-cmd "python3 examples/connectors/word_count.py"
# or as an HTTP connector (`python3 examples/connectors/word_count.py --http 8411`, then
#     --connector-url http://127.0.0.1:8411):
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_TEXT = 2048


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def problem(data):
    if not isinstance(data, dict) or list(data) != ["text"] or not isinstance(data["text"], str):
        return "expected { text }"
    if not 1 <= len(data["text"].encode()) <= MAX_TEXT:
        return "text must be 1-%d bytes" % MAX_TEXT
    return None


DESCRIBE = {"type": "describe", "service": "text/word-count-v1", "details": {"maxText": MAX_TEXT}, "meters": ["unit:word"]}


def answer(msg):
    """The replies to one validate or run message."""
    kind, job = msg.get("type"), msg.get("id")
    error = problem(msg.get("input"))
    if error:
        return [{"type": "error", "id": job, "code": "bad_input", "message": error}]
    if kind == "validate":
        return [{"type": "valid", "id": job}]
    words = len(msg["input"]["text"].split())
    replies = []
    if msg.get("meter") == {"per": "unit:word"}:
        replies.append({"type": "meter", "id": job, "quantity": words})
    replies.append({"type": "event", "id": job, "event": {"event": "counted", "words": words}})
    replies.append({"type": "piece", "id": job, "text": json.dumps({"words": words}, separators=(",", ":"))})
    replies.append({"type": "done", "id": job})
    return replies


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, messages):
        body = "".join(json.dumps(m) + "\n" for m in messages).encode()
        self.send_response(status)
        self.send_header("content-type", "application/x-ndjson")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(200, [DESCRIBE]) if self.path == "/describe" else self.reply(404, [])

    def do_POST(self):
        msg = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        kind = self.path.lstrip("/")
        if kind not in ("validate", "run") or msg.get("type") != kind:
            return self.reply(404, [])
        self.reply(200, answer(msg))

    def log_message(self, *args):
        pass


if len(sys.argv) == 3 and sys.argv[1] == "--http":
    server = ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), Handler)
    print("listening on http://127.0.0.1:%d" % server.server_address[1], file=sys.stderr, flush=True)
    server.serve_forever()

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("type") == "describe":
        send(DESCRIBE)
    elif msg.get("type") in ("validate", "run"):
        for reply in answer(msg):
            send(reply)
    # cancel: every run here finishes at once, so there is nothing to stop.
