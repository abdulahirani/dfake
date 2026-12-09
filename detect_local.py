"""
ScanDeepFake — local detector sidecar (no paid API).

Runs prithivMLmods/deepfake-detector-model-v1 (SigLIP image classifier)
entirely inside the Hugging Face Space on CPU, so /api/detect no longer
depends on the paid Hugging Face Inference API (which now returns
HTTP 402 "Purchase pre-paid credits / subscribe to PRO").

- Loads the model ONCE at startup from the local HF cache (baked into
  the Docker image at build time by `snapshot_download`; no token needed
  — the model repo is public).
- Stdlib-only HTTP server: GET /health, POST /classify (raw image bytes
  in the request body, Content-Type image/*). Response:
  {"fake": 0.58, "real": 0.42, "detected": true, "confidence": 58,
   "topLabel": "Fake", "predictions": [{"label": "Fake", "score": 0.58},
   {"label": "Real", "score": 0.42}], "model": "...", "source": "local-siglip"}
- Never invents a verdict: any load/inference error -> HTTP 503
  {"unavailable": true}. No HF_TOKEN / GEMINI key is read here.
- Port: LOCAL_DETECT_PORT (default 8001), bind 127.0.0.1 only.
"""
import io
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_ID = os.environ.get(
    "HF_MODEL_ID", "prithivMLmods/deepfake-detector-model-v1"
)
PORT = int(os.environ.get("LOCAL_DETECT_PORT", "8001"))
MAX_BYTES = 10 * 1024 * 1024

_model = None
_processor = None
_load_error = None
_lock = threading.Lock()


def _load():
    global _model, _processor, _load_error
    try:
        import torch
        from transformers import AutoImageProcessor, SiglipForImageClassification

        torch.set_num_threads(int(os.environ.get("TORCH_THREADS", "2")))
        _processor = AutoImageProcessor.from_pretrained(MODEL_ID)
        _model = SiglipForImageClassification.from_pretrained(MODEL_ID)
        _model.eval()
        print(f"[local-detect] model loaded: {MODEL_ID}", flush=True)
    except Exception as exc:  # noqa: BLE001 - fail-closed, error is surfaced via /health
        _load_error = str(exc)
        print(f"[local-detect] FAILED to load model: {exc}", flush=True)


def _classify(image_bytes):
    import torch
    from PIL import Image

    with _lock:
        img = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        inputs = _processor(images=img, return_tensors="pt")
        with torch.no_grad():
            out = _model(**inputs)
        probs = torch.softmax(out.logits, dim=-1)[0]
        labels = _model.config.id2label
        fake = float(probs[0])
        real = float(probs[1])
        detected = fake >= real
        confidence = int(round((fake if detected else real) * 100))
        predictions = [
            {"label": labels[0], "score": fake},
            {"label": labels[1], "score": real},
        ]
        predictions.sort(key=lambda p: p["score"], reverse=True)
        return {
            "fake": fake,
            "real": real,
            "detected": detected,
            "confidence": confidence,
            "topLabel": predictions[0]["label"],
            "predictions": predictions,
            "model": MODEL_ID,
            "source": "local-siglip",
        }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep logs quiet
        pass

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            if _model is not None:
                self._send_json(200, {"ready": True, "model": MODEL_ID})
            else:
                self._send_json(503, {"ready": False, "error": _load_error or "loading"})
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/classify":
            self._send_json(404, {"error": "not found"})
            return
        if _model is None:
            self._send_json(503, {"unavailable": True, "error": _load_error or "model loading"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            self._send_json(400, {"error": "invalid upload size"})
            return
        try:
            body = self.rfile.read(length)
            result = _classify(body)
            self._send_json(200, result)
        except Exception as exc:  # noqa: BLE001 - fail closed
            print(f"[local-detect] inference error: {exc}", flush=True)
            self._send_json(503, {"unavailable": True, "error": "inference failed"})


if __name__ == "__main__":
    _load()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[local-detect] listening on 127.0.0.1:{PORT}", flush=True)
    server.serve_forever()
