"""
A local OpenAI-style embeddings endpoint, for the semantic cache and for src/bin/cache-eval.ts.

    python3 -m venv .venv && .venv/bin/pip install fastembed==0.9.1
    .venv/bin/python bench/eval/embed_server.py --port 9100 [--model BAAI/bge-small-en-v1.5]

POST /v1/embeddings with {"model": "...", "input": "text" | ["text", ...]} returns
{"data": [{"embedding": [...], "index": 0}], "model": "..."}. The model runs on the CPU, with no network
access after the first download, and costs nothing per request.
"""

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fastembed import TextEmbedding

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=9100)
parser.add_argument("--model", default="BAAI/bge-small-en-v1.5")
args = parser.parse_args()
model = TextEmbedding(args.model)
MAX_BODY = 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/healthz":
            self._send(200, {"status": "ok", "model": args.model})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/v1/embeddings":
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("content-length") or 0)
            if length <= 0:
                raise ValueError("content-length must be a positive integer")
        except ValueError as error:
            self._send(400, {"error": str(error)})
            return
        if length > MAX_BODY:
            self._send(413, {"error": "request too large"})
            return
        try:
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict) or "input" not in request:
                raise ValueError("request must be a JSON object with an input field")
            raw_input = request["input"]
            if isinstance(raw_input, str):
                texts = [raw_input]
            elif isinstance(raw_input, list):
                texts = raw_input
            else:
                raise ValueError("input must be a string or a non-empty list of strings")
            if not texts or not all(isinstance(t, str) for t in texts):
                raise ValueError("input must be a string or a non-empty list of strings")
        except (ValueError, KeyError, TypeError) as error:
            self._send(400, {"error": str(error)})
            return
        vectors = list(model.embed(texts))
        self._send(
            200,
            {
                "object": "list",
                "model": args.model,
                "data": [
                    {"object": "embedding", "index": i, "embedding": [float(x) for x in v]}
                    for i, v in enumerate(vectors)
                ],
            },
        )

    def log_message(self, *_):
        pass


print(f"embeddings for {args.model} on http://127.0.0.1:{args.port}", flush=True)
ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
