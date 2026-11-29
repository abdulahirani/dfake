import json
import os
import sys
import urllib.error
import urllib.request
from PIL import Image

# Use relative platform paths for static assets
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ASSETS_DIR = os.path.join(BASE_DIR, "assets")

HF_MODEL_ID = "prithivMLmods/deepfake-detector-model-v1"
HF_INFERENCE_URL = os.environ.get(
    "HF_INFERENCE_URL",
    f"https://router.huggingface.co/hf-inference/models/{HF_MODEL_ID}",
)
MAX_UPLOAD_BYTES = 10 * 1024 * 1024
ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def _parse_hf_predictions(payload):
    if isinstance(payload, list) and payload and isinstance(payload[0], list):
        items = payload[0]
    elif isinstance(payload, list):
        items = payload
    else:
        return None

    normalized = [
        {"label": str(item["label"]), "score": float(item["score"])}
        for item in items
        if isinstance(item, dict) and "label" in item and "score" in item
    ]
    if not normalized:
        return None

    normalized.sort(key=lambda x: x["score"], reverse=True)
    fake_score = 0.0
    real_score = 0.0

    for item in normalized:
        lbl = item["label"].strip().lower()
        if any(k in lbl for k in ("deepfake", "fake", "synthetic", "ai")) or lbl in (
            "label_0",
            "0",
        ):
            fake_score = max(fake_score, item["score"])
        elif any(k in lbl for k in ("real", "authentic", "human")) or lbl in (
            "label_1",
            "1",
        ):
            real_score = max(real_score, item["score"])

    top = normalized[0]
    if fake_score > 0 or real_score > 0:
        detected = fake_score >= real_score
        primary_score = fake_score if detected else real_score
    else:
        lbl = top["label"].strip().lower()
        detected = any(k in lbl for k in ("deepfake", "fake", "synthetic")) or lbl == "label_0"
        primary_score = top["score"]

    confidence = max(0, min(100, round(primary_score * 100)))
    return {
        "detected": detected,
        "confidence": confidence,
        "topLabel": top["label"],
        "predictions": normalized,
    }


def process_forensic_image(file_path):
    """
    Validates uploaded image (JPG/PNG/WEBP, max 10MB) and sends bytes server-side
    to prithivMLmods/deepfake-detector-model-v1 via Hugging Face Inference API.
    Never returns synthetic fallback verdicts on error.
    """
    if not file_path or not os.path.exists(file_path):
        return {"error": "No valid image file uploaded."}

    filename = os.path.basename(file_path)
    ext = os.path.splitext(filename)[1].lower()
    if ext not in ALLOWED_EXTENSIONS:
        return {
            "error": "Unsupported format. Only JPG, PNG, and WEBP images (max 10MB) are supported."
        }

    file_size = os.path.getsize(file_path)
    if file_size <= 0 or file_size > MAX_UPLOAD_BYTES:
        return {"error": "File exceeds the 10MB maximum upload limit or is empty."}

    try:
        with Image.open(file_path) as img:
            width, height = img.size
            img.verify()
    except Exception as exc:
        print(f"Invalid image file {file_path}: {exc}", file=sys.stderr)
        return {"error": "Invalid or corrupted image file."}

    hf_token = (
        os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_API_KEY") or ""
    ).strip()
    if not hf_token:
        print("Scan unavailable: HF_TOKEN environment variable is missing.", file=sys.stderr)
        return {"error": "Scan unavailable — please try again"}

    content_type = "image/jpeg"
    if ext == ".png":
        content_type = "image/png"
    elif ext == ".webp":
        content_type = "image/webp"

    try:
        with open(file_path, "rb") as fh:
            image_bytes = fh.read()

        req = urllib.request.Request(
            HF_INFERENCE_URL,
            data=image_bytes,
            method="POST",
            headers={
                "Authorization": f"Bearer {hf_token}",
                "Content-Type": content_type,
                "x-wait-for-model": "true",
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            if resp.status < 200 or resp.status >= 300:
                return {"error": "Scan unavailable — please try again"}
            payload = json.loads(resp.read().decode("utf-8"))

        verdict = _parse_hf_predictions(payload)
        if not verdict:
            return {"error": "Scan unavailable — please try again"}

        return {
            "detected": verdict["detected"],
            "confidence": verdict["confidence"],
            "model": HF_MODEL_ID,
            "topLabel": verdict["topLabel"],
            "predictions": verdict["predictions"],
            "filename": filename,
            "resolution": f"{width}x{height}",
        }
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ValueError) as exc:
        print(f"Hugging Face API error: {exc}", file=sys.stderr)
        return {"error": "Scan unavailable — please try again"}


# Gradio Interface Setup (Only runs if gradio library is available)
try:
    import gradio as gr

    def gradio_interface(file):
        if file is None:
            return {"error": "Please upload a JPG, PNG, or WEBP image (max 10MB)."}
        return process_forensic_image(file.name)

    custom_css = """
    body, .gradio-container { background-color: #030712 !important; color: #ffffff !important; font-family: 'Inter', sans-serif !important; }
    h1 { font-style: italic !important; font-weight: 900 !important; text-transform: uppercase !important; margin-bottom: 0px !important; }
    .primary-btn { background-color: #00F3FF !important; color: #030712 !important; font-weight: 900 !important; text-transform: uppercase !important; }
    """

    with gr.Blocks(title="ScanDeepFake Image Classifier", css=custom_css) as demo:
        gr.Markdown("# ScanDeepFake Image Classifier")
        gr.Markdown("### Powered by prithivMLmods/deepfake-detector-model-v1 (Hugging Face Inference API)")
        gr.Markdown(
            "Supports JPG, PNG, and WEBP images up to 10MB. No files are stored permanently."
        )

        with gr.Row():
            with gr.Column():
                input_image = gr.Image(
                    type="filepath",
                    label="Upload JPG, PNG, or WEBP Photo (Max 10MB)",
                )
                btn = gr.Button(
                    "Execute Scan", variant="primary", elem_classes=["primary-btn"]
                )
            with gr.Column():
                output_json = gr.JSON(label="Classification Report")

        btn.click(fn=gradio_interface, inputs=input_image, outputs=output_json)

        gr.Markdown("© 2026 ScanDeepFake. Automated scores are probabilistic indicators only.")

    if __name__ == "__main__":
        demo.launch(server_name="0.0.0.0", server_port=7860)
except ImportError:
    if __name__ == "__main__":
        if len(sys.argv) > 1:
            result = process_forensic_image(sys.argv[1])
            print(json.dumps(result, indent=2))
        else:
            print("Usage: python app.py <path_to_image>")
