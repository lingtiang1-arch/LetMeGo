"""mock_api.py — 假 DeepSeek 服务，用于端到端验证流式聊天
支持 /chat/completions，SSE 流式 + 非流式
"""
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPLY = "（歪头）你说的话我听见了，嗯……让我想想。"
REPLY_LONG = "（歪头）你说的话我听见了，嗯……让我想想。\n\n其实吧，我觉得这事儿没那么复杂。"


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print("[mock]", fmt % args, flush=True)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(n).decode("utf-8", "replace")
        try:
            body = json.loads(raw) if raw else {}
        except Exception:
            body = {}

        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) < 12:
            self._json(401, {"error": {"message": "invalid api key"}})
            return

        msgs = body.get("messages", [])
        is_summary = bool(msgs) and "记忆整理" in str(msgs[0].get("content", ""))

        print("[mock] model=%s stream=%s msgs=%d summary=%s"
              % (body.get("model"), body.get("stream"), len(msgs), is_summary), flush=True)

        if body.get("stream"):
            self._stream(msgs, is_summary)
        else:
            text = "- 他在深夜来找我聊天\n- 他喜欢被叫「老板」\n- 约定明天继续" if is_summary else REPLY
            self._json(200, {
                "id": "mock-1", "object": "chat.completion", "model": body.get("model", "mock"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": text},
                             "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            })

    def _stream(self, msgs, is_summary):
        text = REPLY_LONG if not is_summary else "- 他喜欢深夜聊天"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def send(raw):
            data = raw.encode("utf-8")
            self.wfile.write(("%X\r\n" % len(data)).encode())
            self.wfile.write(data)
            self.wfile.write(b"\r\n")
            self.wfile.flush()

        # 按字符切片推送，模拟真实网络分包（含多字节中文边界）
        for ch in text:
            payload = {"id": "mock", "object": "chat.completion.chunk",
                       "choices": [{"index": 0, "delta": {"content": ch}, "finish_reason": None}]}
            send("data: " + json.dumps(payload, ensure_ascii=False) + "\n\n")
            time.sleep(0.012)

        send('data: {"id":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
        send("data: [DONE]\n\n")
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

    def _json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    srv = ThreadingHTTPServer(("0.0.0.0", port), H)
    print("mock listening on 0.0.0.0:%d" % port, flush=True)
    srv.serve_forever()
