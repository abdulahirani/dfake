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
- `ADS_ENABLED`: Controls LevelPlay ads in the ScanDeepFake Android app via `GET /api/ads-config` (`"1"` or `"true"` = ads on, anything else / unset = ads off, default). This is separate from `config.json`'s `settings.adsEnabled`, which controls AdSense on the website.

## App ads config (Android app, v1.3.0)

`GET /api/ads-config` returns `{"adsEnabled": false, "provider": "levelplay", "banner": true, "mrec": true, "interstitial": true, "rewarded": true}`. The app fetches this on launch and shows **no ad slot at all** unless `adsEnabled` is `true` **and** a real LevelPlay App Key is set in the app — the fetch failing also means ads off (fail-closed).

**To turn ads on later (Gund, no APK rebuild needed):** Hugging Face Space → Settings → Variables → add `ADS_ENABLED` = `1` → restart the Space (Settings → "Restart Space" / factory reboot). The app will pick the new value up on its next launch. Turning ads off is the same step with `ADS_ENABLED` = `0` (or delete the variable). Note: v1.3.0 already ships with the real LevelPlay App Key (`2a6390aed`) + 4 ad-unit IDs, so flipping this flag is the only step needed — but verify fill with the LevelPlay test suite on a real device first (mediation needs a demand network enabled in the dashboard).

## Known Limitations

- Heavily compressed social screenshots, filters, or unsupported browser video codecs (e.g., certain `.avi` streams) reduce accuracy or prevent frame extraction.
- Audio voice cloning and temporal lip-sync audio alignment are not evaluated by this image-classification model.

---
© 2026 ScanDeepFake.
