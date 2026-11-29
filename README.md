---
title: ScanDeepFake Scanner
emoji: 🛡️
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# ScanDeepFake: Media Verification & Education Platform

ScanDeepFake evaluates uploaded images using the **Hugging Face `prithivMLmods/deepfake-detector-model-v1`** image-classification model via server-side inference, alongside supporting EXIF/C2PA and compression metadata checks.

## How Detection Actually Works

- **Image Classification (`prithivMLmods/deepfake-detector-model-v1`):** Validated JPG, PNG, and WEBP images (max 10 MB) are classified server-side through the Hugging Face Inference API (`HF_TOKEN` required in server environment).
- **Video Frame Sampling (Limited):** Validated MP4, MOV, and AVI videos (max 10 MB) extract up to 4 evenly spaced still frames in the browser via `<canvas>` and pass each frame to the image classifier. Video results are explicitly labeled **`limited — image-frame check only`** (no audio or temporal motion forensics).
- **Supporting Evidence Only (Non-Verdict):** Browser binary header checks and server `exif-parser` tags are displayed strictly as supporting context—never as the verdict.
- **No Made-Up Fallbacks:** If the inference backend is unreachable, unconfigured, or errors out, the scanner reports **`Scan unavailable — please try again`** and never fabricates a score.

## Environment Variables (Server-Side Only)

Define in your server environment / `.env` (never committed):

- `HF_TOKEN`: Hugging Face Inference API token used by `server.ts` and `app.py` to query `prithivMLmods/deepfake-detector-model-v1`.
- `ADMIN_TOKEN`: Required secret token for admin write routes (`/api/config`, `/api/posts`). No default fallback token exists.

## Known Limitations

- Heavily compressed social screenshots, filters, or unsupported browser video codecs (e.g., certain `.avi` streams) reduce accuracy or prevent frame extraction.
- Audio voice cloning and temporal lip-sync audio alignment are not evaluated by this image-classification model.

---
© 2026 ScanDeepFake.
