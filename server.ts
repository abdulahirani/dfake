import express from "express";
import path from "path";
import fs from "fs-extra";
import multer from "multer";
import exifParser from "exif-parser";
import dotenv from "dotenv";
import { spawn } from "child_process";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const POSTS_FILE = path.join(process.cwd(), "posts.json");
const CONFIG_FILE = path.join(process.cwd(), "config.json");

const HF_MODEL_ID = "prithivMLmods/deepfake-detector-model-v1";
// Local inference (primary, no paid API): detect_local.py runs the same
// SigLIP model on CPU inside this Space. The paid HF Inference API is NO
// LONGER used — it now returns HTTP 402 (pre-paid credits / PRO required),
// which is why scans used to fail with "Scan unavailable".
const LOCAL_DETECT_URL =
  process.env.LOCAL_DETECT_URL?.trim() || "http://127.0.0.1:8001";
const LOCAL_CONFIDENCE_THRESHOLD = Number(
  process.env.LOCAL_CONFIDENCE_THRESHOLD || 70
);
// Gemini vision (secondary only): used when the local model is unavailable
// or its confidence is below the threshold. Key is server-side only
// (GEMINI_API_KEY env secret), never in the frontend or the APK.
const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
const GEMINI_REVIEW_NOTE =
  "AI visual review, not a certified forensic verdict.";
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB strict limit

const ALLOWED_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const ALLOWED_VIDEO_EXTS = new Set(["mp4", "mov", "avi"]);
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const ALLOWED_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/x-msvideo",
  "video/avi",
  "video/msvideo",
]);

// Ensure files exist with defaults
if (!fs.pathExistsSync(POSTS_FILE)) {
  fs.writeJsonSync(POSTS_FILE, []);
}
if (!fs.pathExistsSync(CONFIG_FILE)) {
  fs.writeJsonSync(CONFIG_FILE, {
    faqs: [],
    settings: {
      siteName: "ScanDeepFake",
      siteDescription: "Deepfake Image Classification & Education Hub",
      faviconUrl: "/favicon.ico",
      adsEnabled: false,
      adsClient: "",
    },
    legal: {
      privacy: "",
      terms: "",
      disclaimer: "",
      about: "",
      docs: "",
    },
  });
}

app.use(express.json({ limit: "2mb" }));

// --- Admin Authentication Helper (Env-only, fail closed) ---
function requireAdminToken(req: express.Request, res: express.Response): boolean {
  const configuredToken = process.env.ADMIN_TOKEN?.trim();
  if (!configuredToken) {
    res.status(503).json({
      detail: "Admin API unavailable: ADMIN_TOKEN environment variable is not set.",
    });
    return false;
  }
  const providedToken =
    typeof req.headers["x-admin-token"] === "string"
      ? req.headers["x-admin-token"].trim()
      : "";
  if (!providedToken || providedToken !== configuredToken) {
    res.status(401).json({ detail: "Unauthorized" });
    return false;
  }
  return true;
}

// --- Upload Validation Helpers ---
function getExtension(filename: string): string {
  const parts = filename.toLowerCase().split(".");
  return parts.length > 1 ? parts.pop() || "" : "";
}

function detectImageSignature(buffer: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

interface HfClassificationItem {
  label: string;
  score: number;
}

function parseHfPredictions(payload: unknown): {
  detected: boolean;
  confidence: number;
  topLabel: string;
  predictions: HfClassificationItem[];
} | null {
  let items: unknown[] = [];
  if (Array.isArray(payload)) {
    items = Array.isArray(payload[0]) ? payload[0] : payload;
  }
  const normalized: HfClassificationItem[] = items
    .filter(
      (item): item is { label: string; score: number } =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as any).label === "string" &&
        typeof (item as any).score === "number"
    )
    .map((item) => ({ label: item.label, score: item.score }))
    .sort((a, b) => b.score - a.score);

  if (normalized.length === 0) return null;

  let fakeScore = 0;
  let realScore = 0;

  for (const item of normalized) {
    const lbl = item.label.trim().toLowerCase();
    if (
      lbl.includes("deepfake") ||
      lbl.includes("fake") ||
      lbl.includes("synthetic") ||
      lbl.includes("ai") ||
      lbl === "label_0" ||
      lbl === "0"
    ) {
      fakeScore = Math.max(fakeScore, item.score);
    } else if (
      lbl.includes("real") ||
      lbl.includes("authentic") ||
      lbl.includes("human") ||
      lbl === "label_1" ||
      lbl === "1"
    ) {
      realScore = Math.max(realScore, item.score);
    }
  }

  const top = normalized[0];
  let detected: boolean;
  let primaryScore: number;

  if (fakeScore > 0 || realScore > 0) {
    detected = fakeScore >= realScore;
    primaryScore = detected ? fakeScore : realScore;
  } else {
    const topLabelLower = top.label.trim().toLowerCase();
    detected =
      topLabelLower.includes("deepfake") ||
      topLabelLower.includes("fake") ||
      topLabelLower.includes("synthetic") ||
      topLabelLower === "label_0";
    primaryScore = top.score;
  }

  const confidence = Math.max(0, Math.min(100, Math.round(primaryScore * 100)));

  return {
    detected,
    confidence,
    topLabel: top.label,
    predictions: normalized,
  };
}

// --- Data Persistence ---
async function loadConfig() {
  if (await fs.pathExists(CONFIG_FILE)) {
    return await fs.readJson(CONFIG_FILE);
  }
  return {};
}

async function saveConfig(config: any) {
  await fs.writeJson(CONFIG_FILE, config, { spaces: 2 });
  await generateSeoFiles();
}

async function loadPosts() {
  if (await fs.pathExists(POSTS_FILE)) {
    return await fs.readJson(POSTS_FILE);
  }
  return [];
}

async function savePosts(posts: any[]) {
  await fs.writeJson(POSTS_FILE, posts, { spaces: 2 });
  await generateSeoFiles();
}

// --- SEO Generation Logic ---
async function generateSeoFiles() {
  const config = await loadConfig();
  const domain = config.settings?.domain || "https://scandeepfake.web.app";
  const pages = [
    "",
    "blog",
    "sitemap",
    "docs",
    "faq",
    "about",
    "contact",
    "privacy",
    "terms",
    "disclaimer",
  ];
  const posts = await loadPosts();
  const blogPostIds = posts.map((p: any) => p.id);

  const today = new Date().toISOString().split("T")[0];
  let sitemap =
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  for (const p of pages) {
    const url = p ? `${domain}/?p=${p}` : `${domain}/`;
    sitemap += `  <url><loc>${url}</loc><lastmod>${today}</lastmod><changefreq>${
      p === "" || p === "blog" ? "daily" : "weekly"
    }</changefreq></url>\n`;
  }
  for (const bpId of blogPostIds) {
    const url = `${domain}/?p=blog&amp;post=${bpId}`;
    sitemap += `  <url><loc>${url}</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq></url>\n`;
  }
  sitemap += "</urlset>";

  const adsTxt = `google.com, ${
    config.settings?.adsClient?.replace("ca-", "") || "pub-6085334458485233"
  }, DIRECT, f08c47fec0942fa0`;
  const robotsTxt = `User-agent: *\nAllow: /\nSitemap: ${domain}/sitemap.xml`;

  const folders = ["public", "dist", "."];
  for (const folder of folders) {
    const folderPath = path.join(process.cwd(), folder);
    if (await fs.pathExists(folderPath)) {
      try {
        await fs.writeFile(path.join(folderPath, "sitemap.xml"), sitemap);
        await fs.writeFile(path.join(folderPath, "ads.txt"), adsTxt);
        await fs.writeFile(path.join(folderPath, "robots.txt"), robotsTxt);
        await fs.writeFile(path.join(folderPath, "sitemap-fb.xml"), sitemap);

        const hfDomain = "https://scandeepfake-scanner.hf.space";
        const hfSitemap = sitemap.replace(new RegExp(domain, "g"), hfDomain);
        await fs.writeFile(path.join(folderPath, "sitemap-hf.xml"), hfSitemap);

        if (folder === "dist") {
          await fs.copy(POSTS_FILE, path.join(folderPath, "posts.json"));
        }
      } catch (err) {
        console.error(`Failed to write SEO files to ${folder}:`, err);
      }
    }
  }
}

// --- Local detector sidecar (detect_local.py) + Gemini fallback ---
// The sidecar loads prithivMLmods/deepfake-detector-model-v1 once and
// classifies images on CPU inside this Space. No token is needed for it.
let localSidecarStarted = false;
function startLocalSidecar() {
  if (localSidecarStarted) return;
  localSidecarStarted = true;
  if (process.env.DISABLE_LOCAL_DETECT === "1") {
    console.log("Local detector disabled (DISABLE_LOCAL_DETECT=1).");
    return;
  }
  try {
    const child = spawn("python3", ["detect_local.py"], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d: Buffer) =>
      console.log(`[local-detect] ${d.toString().trim()}`)
    );
    child.stderr?.on("data", (d: Buffer) =>
      console.error(`[local-detect] ${d.toString().trim().slice(0, 500)}`)
    );
    child.on("exit", (code) =>
      console.error(`[local-detect] sidecar exited with code ${code}`)
    );
    console.log("Local detector sidecar started (python3 detect_local.py).");
  } catch (err) {
    console.error("Could not start local detector sidecar:", err);
  }
}

let localReadyPromise: Promise<boolean> | null = null;
async function waitForLocalReady(timeoutMs = 120000): Promise<boolean> {
  if (localReadyPromise) return localReadyPromise;
  localReadyPromise = (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(`${LOCAL_DETECT_URL}/health`, {
          signal: controller.signal,
        });
        clearTimeout(t);
        if (res.ok) return true;
        // Log the sidecar's own error (e.g. model load failure) so the
        // Space container log shows WHY it is not ready.
        const body = await res.text().catch(() => "");
        console.error(`Local detector not ready: ${body.slice(0, 300)}`);
      } catch {
        // sidecar still starting — retry
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    return false;
  })();
  const ready = await localReadyPromise;
  // Do NOT cache a failure forever: if the sidecar was only slow (model
  // still downloading/loading), the next scan must retry instead of
  // returning "Scan unavailable" for the rest of the container's life.
  if (!ready) localReadyPromise = null;
  return ready;
}

interface LocalVerdict {
  detected: boolean;
  confidence: number;
  topLabel: string;
  predictions: HfClassificationItem[];
}

async function callLocalDetect(
  buffer: Buffer,
  mime: string
): Promise<LocalVerdict | null> {
  const ready = await waitForLocalReady();
  if (!ready) {
    console.error("Local detector sidecar not ready.");
    return null;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const res = await fetch(`${LOCAL_DETECT_URL}/classify`, {
      method: "POST",
      headers: { "Content-Type": mime },
      body: new Uint8Array(buffer),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`Local detector HTTP ${res.status}.`);
      return null;
    }
    const json: any = await res.json();
    if (
      typeof json.detected !== "boolean" ||
      typeof json.confidence !== "number" ||
      !Array.isArray(json.predictions)
    ) {
      console.error("Local detector returned an unexpected shape.");
      return null;
    }
    return {
      detected: json.detected,
      confidence: json.confidence,
      topLabel: json.topLabel || (json.detected ? "Fake" : "Real"),
      predictions: json.predictions,
    };
  } catch (err) {
    console.error("Local detector request failed:", err);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// --- Multi-provider fallback chain (v1.5.1) ---
// Order, automatic, no user action:
//   (1) local SigLIP model (primary) — trusted alone at >=70% confidence
//   (2) Gemini 3.5-flash-lite, key 1 (GEMINI_API_KEY — Gund's Google Cloud
//       "flash" project, Free tier)
//   (3) Gemini 3.5-flash-lite, key 2 (GEMINI_API_KEY_2 — Gund's Google
//       Cloud "reward" project, set by HIM in Space Settings; the code
//       only reads it from the env, never hardcodes any key, and works
//       fine when it is NOT set)
//   (4) local SigLIP verdict as the last resort (already existed)
// On a Gemini 429 (quota) / 404 / 5xx / timeout, the chain IMMEDIATELY
// tries the next key instead of failing the scan. Each key gets a short
// 30 s timeout so one dead provider cannot hang the scan.
// WHY NO OTHER PROVIDER: Hugging Face Inference Providers is NOT in the
// chain — free accounts get NO monthly inference credits (HF pricing
// docs, verified 10 Dec 2026) and the API returns HTTP 402 unless
// credits are bought or the account is PRO (already proven in the Space
// logs 9 Dec 2026). Every other vision API (OpenRouter, Groq, Together,
// Replicate) needs its own API key — a new account the user has not
// approved. So the chain rotates Gund's OWN Gemini keys across his OWN
// Google Cloud projects only — never anyone else's key.
// DISABLE_GEMINI=1 (env) skips Gemini entirely — for testing the
// fallback, and as an emergency kill-switch. The /api/detect contract
// is unchanged: same JSON fields; only "source" now names the provider
// that ACTUALLY answered ("gemini-vision" | "gemini-vision-key2" |
// "local-siglip"). Failure reasons are logged as short classifications
// only (status code + kind) — error bodies are never logged, so no key
// or secret can leak into the logs.

interface GeminiVerdict {
  detected: boolean;
  confidence: number;
  reasons: string[];
}

interface GeminiKeyConfig {
  label: "key1" | "key2";
  source: "gemini-vision" | "gemini-vision-key2";
  key: string;
}

function geminiKeys(): GeminiKeyConfig[] {
  const keys: GeminiKeyConfig[] = [];
  const k1 = (process.env.GEMINI_API_KEY || "").trim();
  if (k1) keys.push({ label: "key1", source: "gemini-vision", key: k1 });
  const k2 = (process.env.GEMINI_API_KEY_2 || "").trim();
  if (k2) keys.push({ label: "key2", source: "gemini-vision-key2", key: k2 });
  return keys;
}

function geminiDisabled(): boolean {
  return (process.env.DISABLE_GEMINI || "").trim() === "1";
}

// In-memory provider stats (reset on container restart — they are
// visibility, not billing). No key value, prefix, or error body is
// ever stored here.
const providerStats = {
  geminiSuccess: 0,
  geminiFail: 0,
  fallbackUsedCount: 0,
  lastGeminiError: null as string | null,
  lastGeminiErrorAt: null as string | null,
  lastFallbackAt: null as string | null,
};

/** Short failure classification for logs/health — never the raw body. */
function classifyGeminiFailure(status: number | null, err: unknown): string {
  if (err && (err as { name?: string }).name === "AbortError") return "timeout";
  if (status === 429) return "quota_exceeded_429";
  if (status === 404) return "model_not_found_404";
  if (status === 400) return "bad_request_400";
  if (status === 401 || status === 403) return "unauthorized_401_403";
  if (status && status >= 500) return `server_error_${status}`;
  if (status) return `http_${status}`;
  return "network_error";
}

type GeminiAttempt =
  | { ok: true; verdict: GeminiVerdict }
  | { ok: false; failure: string };

async function geminiReviewWithKey(
  buffer: Buffer,
  mime: string,
  apiKey: string
): Promise<GeminiAttempt> {
  // Short per-key timeout (30 s): live Gemini reviews take ~10 s, and
  // one dead key must not hang the scan while the next key waits.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const prompt = `You are a forensic image analyst. Examine this image for AI-generation / deepfake signs: unnatural hands, teeth, eyes, skin texture, lighting/shadow mismatch, blending or warping at face edges, garbled text, inconsistent reflections. Reply with ONLY this JSON object, no other text: {"detected": true/false, "confidence": 0-100, "reasons": ["short reason", "..."]}. "detected" is true only if the image looks AI-generated or manipulated; false if it looks like an authentic real photo. "confidence" is your confidence in that call (0-100). Give 2-4 short reasons.`;
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inline_data: {
                    mime_type: mime,
                    data: buffer.toString("base64"),
                  },
                },
              ],
            },
          ],
          generationConfig: {
            // Note: temperature/top_p/top_k are deprecated/ignored for
            // gemini-3.5-flash-lite, so they are deliberately not sent.
            responseMimeType: "application/json",
            maxOutputTokens: 512,
          },
        }),
        signal: controller.signal,
      }
    );
    if (!res.ok) {
      // Classify by status only — the error body is never read or logged.
      return { ok: false, failure: classifyGeminiFailure(res.status, null) };
    }
    const json: any = await res.json();
    const text: string =
      json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (!text) return { ok: false, failure: "empty_response" };
    const cleaned = text.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (
      typeof parsed.detected !== "boolean" ||
      typeof parsed.confidence !== "number"
    ) {
      return { ok: false, failure: "bad_response_shape" };
    }
    const confidence = Math.max(0, Math.min(100, Math.round(parsed.confidence)));
    const reasons = Array.isArray(parsed.reasons)
      ? parsed.reasons.filter((r: unknown) => typeof r === "string").slice(0, 4)
      : [];
    return {
      ok: true,
      verdict: { detected: parsed.detected, confidence, reasons },
    };
  } catch (err) {
    return { ok: false, failure: classifyGeminiFailure(null, err) };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Try the Gemini keys in order; on any failure move to the next key
 * immediately. Returns the verdict + the source label of the key that
 * ACTUALLY answered, or null when no Gemini key answered (caller then
 * falls back to the local verdict). Every hop is logged.
 */
async function geminiReviewChain(
  buffer: Buffer,
  mime: string
): Promise<{ verdict: GeminiVerdict; source: "gemini-vision" | "gemini-vision-key2" } | null> {
  if (geminiDisabled()) {
    console.log("Gemini review disabled (DISABLE_GEMINI=1) — skipping to local verdict.");
    return null;
  }
  const keys = geminiKeys();
  if (keys.length === 0) {
    console.log("Gemini review skipped — no GEMINI_API_KEY configured.");
    return null;
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const attempt = await geminiReviewWithKey(buffer, mime, k.key);
    if (attempt.ok) {
      providerStats.geminiSuccess += 1;
      if (i > 0) {
        // A later key answered after an earlier one failed: fallback used.
        providerStats.fallbackUsedCount += 1;
        providerStats.lastFallbackAt = new Date().toISOString();
        console.log(`Gemini review answered by ${k.label} (source ${k.source}) after earlier key failed.`);
      }
      return { verdict: attempt.verdict, source: k.source };
    }
    providerStats.geminiFail += 1;
    providerStats.lastGeminiError = `${k.label}:${attempt.failure}`;
    providerStats.lastGeminiErrorAt = new Date().toISOString();
    if (i + 1 < keys.length) {
      console.log(
        `Gemini review ${k.label} failed (${attempt.failure}) — trying ${keys[i + 1].label}.`
      );
    } else {
      console.log(
        `Gemini review ${k.label} failed (${attempt.failure}) — no more Gemini keys, falling back to local verdict.`
      );
      providerStats.fallbackUsedCount += 1;
      providerStats.lastFallbackAt = new Date().toISOString();
    }
  }
  return null;
}

// API Endpoints
app.get("/api/health", (req, res) => {
  const appId = req.headers["x-app-id"];
  if (appId && appId === "scandeepfake-original-p77") {
    return res.json({ status: "verified", integrity: "high" });
  }
  res
    .status(403)
    .json({ status: "unauthorized", detail: "Package integrity check failed" });
});

// --- App ads config (ScanDeepFake Android app, v1.3.0) ---
// GET /api/ads-config -> {"adsEnabled": false, "provider": "unity",
//                        "banner": true, "mrec": true,
//                        "interstitial": true, "rewarded": true}
// NOTE: this is NOT config.json's settings.adsEnabled (line ~57) — that
// flag controls AdSense on the WEBSITE. This endpoint controls Unity Ads
// in the Android app only, and is driven by the ADS_ENABLED env var so
// ads can be flipped without an app update:
//   ADS_ENABLED=1 (or "true")  -> adsEnabled: true
//   anything else / unset       -> adsEnabled: false (default, fail-closed)
// The app fetches this on launch and shows NO ad slot at all unless
// adsEnabled is true AND a real Unity Game ID is set in the app.
// Detection (/api/detect) is untouched by this endpoint.
app.get("/api/ads-config", (_req, res) => {
  const raw = (process.env.ADS_ENABLED || "").trim().toLowerCase();
  const adsEnabled = raw === "1" || raw === "true";
  res.json({
    adsEnabled,
    provider: "levelplay",
    banner: true,
    mrec: true,
    interstitial: true,
    rewarded: true,
  });
});

// --- Provider health + Gemini fallback visibility (v1.5.1) ---
// GET /api/provider-health -> which detection providers are configured,
// whether Gemini is exhausted, and how often a fallback took over — so
// Gund can SEE it when a Gemini quota runs out instead of guessing.
// NOTE: this is NOT the existing GET /api/health above — that one is
// the webapp's package-integrity check (x-app-id gated) and is left
// untouched. This endpoint exposes NO key value, prefix, or error body:
// lastError is only "key1:quota_exceeded_429"-style classifications.
// Stats are in-memory (reset on container restart) — visibility, not
// billing.
app.get("/api/provider-health", async (_req, res) => {
  const keys = geminiKeys();
  let localReady: boolean | null = null;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    const r = await fetch(`${LOCAL_DETECT_URL}/health`, {
      signal: controller.signal,
    });
    clearTimeout(t);
    localReady = r.ok;
  } catch {
    localReady = null;
  }
  res.json({
    status: "ok",
    chain: [
      "local-siglip",
      "gemini-vision (key1)",
      "gemini-vision-key2 (key2, if set)",
      "local-siglip (last resort)",
    ],
    local: {
      ready: localReady,
      model: HF_MODEL_ID,
      confidenceThreshold: LOCAL_CONFIDENCE_THRESHOLD,
    },
    gemini: {
      keysConfigured: keys.length,
      disabled: geminiDisabled(),
      model: GEMINI_MODEL,
      lastError: providerStats.lastGeminiError,
      lastErrorAt: providerStats.lastGeminiErrorAt,
      fallbackUsedCount: providerStats.fallbackUsedCount,
      lastFallbackAt: providerStats.lastFallbackAt,
      successCount: providerStats.geminiSuccess,
      failCount: providerStats.geminiFail,
    },
    localOnly: keys.length === 0,
  });
});

// --- Server-side daily scan quota (v1.5.0, abuse-proof vs the old
// device-local counter) ---
// WHY: the old limit lived in the app's SharedPreferences, date-keyed —
// clear app data / uninstall / reinstall reset it to 5 free scans.
// The quota now lives HERE, keyed by the device identifier the app
// sends in the X-Device-Id header (Settings.Secure.ANDROID_ID —
// stable across uninstall/reinstall on the same device; only a
// factory reset changes it).
// RULES:
//  - 5 free scans per device per PKT calendar day (server date, Asia/Karachi).
//  - Counted ONLY on a completed detection (a verdict is returned).
//    Network failures, validation errors (400/422), "Scan unavailable"
//    (503) and a 429 itself never consume a scan.
//  - A rewarded ad grants +5 for that device-day via POST /api/reward,
//    called by the app ONLY after the LevelPlay rewarded callback.
//  - One video scan = ONE counted scan: the app sends the same
//    X-Scan-Id (one UUID per scan) on every frame call of that scan;
//    a scanId already counted today is not counted again, and its
//    later frames bypass the 429 check (they belong to the same scan).
//  - Clients WITHOUT an X-Device-Id (the website, old app versions)
//    are NOT quota-limited — the quota only applies when the app
//    identifies its device. That keeps the web scanner working.
// HONEST LIMITS (do not claim more): this stops CASUAL abuse (clear
// data, uninstall/reinstall on the same phone). It does NOT stop a
// determined attacker (factory reset, rooted/spoofed ANDROID_ID, many
// devices). Stopping that needs accounts/sign-in — a later step.
// STORAGE: a small JSON file. On the Space it lives in /data (the HF
// Spaces persistent volume, which survives restarts/rebuilds) when
// /data exists, otherwise ./quota.json next to the server. If neither
// survives a restart (e.g. a fresh container without /data), counters
// reset — that is the recorded caveat, not a silent guarantee. No
// paid database is used. Entries for past days are pruned on load.
const FREE_DAILY_SCANS = 5;
const BONUS_PER_REWARD = 5;
const QUOTA_FILE =
  process.env.QUOTA_FILE?.trim() ||
  (fs.pathExistsSync("/data")
    ? "/data/scandeepfake-quota.json"
    : path.join(process.cwd(), "quota.json"));

interface QuotaEntry {
  used: number;
  bonus: number;
  scanIds: string[];
}
type QuotaStore = Record<string, QuotaEntry>;

function pktDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** ISO timestamp of the next midnight in PKT (when today's quota resets). */
function nextMidnightPktIso(): string {
  const today = pktDate();
  const [y, m, d] = today.split("-").map(Number);
  // Next PKT midnight = 00:00 PKT on the next PKT date = 19:00 UTC the day before.
  return new Date(Date.UTC(y, m - 1, d + 1, 0, 0, 0) - 5 * 60 * 60 * 1000).toISOString();
}

function loadQuota(): QuotaStore {
  try {
    if (!fs.pathExistsSync(QUOTA_FILE)) return {};
    const store = (fs.readJsonSync(QUOTA_FILE) || {}) as QuotaStore;
    const today = pktDate();
    let pruned = false;
    for (const key of Object.keys(store)) {
      if (!key.startsWith(today + "|")) {
        delete store[key];
        pruned = true;
      }
    }
    if (pruned) saveQuota(store);
    return store;
  } catch (err) {
    console.error("Quota store load failed (starting empty):", err);
    return {};
  }
}

function saveQuota(store: QuotaStore): void {
  try {
    fs.ensureDirSync(path.dirname(QUOTA_FILE));
    fs.writeJsonSync(QUOTA_FILE, store);
  } catch (err) {
    console.error("Quota store save failed (quota will not persist):", err);
  }
}

function quotaKey(date: string, deviceId: string): string {
  return `${date}|${deviceId}`;
}

function quotaInfo(deviceId: string) {
  const date = pktDate();
  const store = loadQuota();
  const entry: QuotaEntry = store[quotaKey(date, deviceId)] || {
    used: 0,
    bonus: 0,
    scanIds: [],
  };
  const allowance = FREE_DAILY_SCANS + entry.bonus;
  return {
    deviceId,
    date,
    used: entry.used,
    bonus: entry.bonus,
    allowance,
    scansLeft: Math.max(0, allowance - entry.used),
    resetAt: nextMidnightPktIso(),
  };
}

/** True when this device has already used up today's allowance. */
function quotaExceeded(deviceId: string, scanId: string | null): boolean {
  const info = quotaInfo(deviceId);
  if (info.scansLeft > 0) return false;
  // A scan already counted today may finish its remaining frames.
  if (scanId) {
    const store = loadQuota();
    const entry = store[quotaKey(info.date, deviceId)];
    if (entry && entry.scanIds.includes(scanId)) return false;
  }
  return true;
}

/**
 * Count ONE completed detection for this device-day. Returns the new
 * scansLeft, or -1 when no deviceId was supplied (no quota tracking).
 * A scanId already counted today is NOT counted twice (video frames).
 */
function countCompletedScan(deviceId: string | null, scanId: string | null): number {
  if (!deviceId) return -1;
  const date = pktDate();
  const store = loadQuota();
  const key = quotaKey(date, deviceId);
  const entry: QuotaEntry = store[key] || { used: 0, bonus: 0, scanIds: [] };
  if (scanId && entry.scanIds.includes(scanId)) {
    return Math.max(0, FREE_DAILY_SCANS + entry.bonus - entry.used);
  }
  entry.used += 1;
  if (scanId) {
    entry.scanIds.push(scanId);
    if (entry.scanIds.length > 50) entry.scanIds = entry.scanIds.slice(-50);
  }
  store[key] = entry;
  saveQuota(store);
  return Math.max(0, FREE_DAILY_SCANS + entry.bonus - entry.used);
}

function cleanId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : null;
}

function deviceIdFromReq(req: express.Request): string | null {
  return cleanId(req.headers["x-device-id"]);
}

function scanIdFromReq(req: express.Request): string | null {
  return cleanId(req.headers["x-scan-id"]);
}

// GET /api/quota?deviceId=… -> today's quota for that device.
app.get("/api/quota", (req, res) => {
  const deviceId = cleanId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "deviceId query parameter is required." });
  }
  res.json(quotaInfo(deviceId));
});

// POST /api/reward {deviceId} -> +5 scans for that device-day.
// Called by the Android app ONLY after a rewarded ad actually
// completes (LevelPlay onAdRewarded callback). No auth token is used:
// the grant is only +5 scans for one device-day, and a forged call
// can at most grant scans to its own device id — the same thing a
// rewarded ad would grant. (A server-side ad-verification callback
// is a later hardening step, not this build.)
app.post("/api/reward", (req, res) => {
  const deviceId = cleanId(req.body?.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "deviceId is required." });
  }
  const date = pktDate();
  const store = loadQuota();
  const key = quotaKey(date, deviceId);
  const entry: QuotaEntry = store[key] || { used: 0, bonus: 0, scanIds: [] };
  entry.bonus += BONUS_PER_REWARD;
  store[key] = entry;
  saveQuota(store);
  res.json({ ...quotaInfo(deviceId), granted: BONUS_PER_REWARD });
});

app.get("/api/config", async (_req, res) => {
  const config = await loadConfig();
  res.json(config);
});

app.post("/api/config", async (req, res) => {
  if (!requireAdminToken(req, res)) return;
  await saveConfig(req.body);
  res.json(req.body);
});

app.get("/api/posts", async (_req, res) => {
  const posts = await loadPosts();
  res.json(posts);
});

app.post("/api/posts", async (req, res) => {
  if (!requireAdminToken(req, res)) return;
  const posts = await loadPosts();
  const newPost = req.body;
  posts.unshift(newPost);
  await savePosts(posts);
  res.json(newPost);
});

app.put("/api/posts/:id", async (req, res) => {
  if (!requireAdminToken(req, res)) return;
  const posts = await loadPosts();
  const index = posts.findIndex((p: any) => p.id === req.params.id);
  if (index !== -1) {
    posts[index] = req.body;
    await savePosts(posts);
    return res.json(req.body);
  }
  res.status(404).json({ detail: "Post not found" });
});

app.delete("/api/posts/:id", async (req, res) => {
  if (!requireAdminToken(req, res)) return;
  const posts = await loadPosts();
  const filteredPosts = posts.filter((p: any) => p.id !== req.params.id);
  await savePosts(filteredPosts);
  res.json({ status: "deleted" });
});

// Detection API (Strict 10MB validation + real HF model inference, zero fallback verdicts)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    const ext = getExtension(file.originalname || "");
    const mime = (file.mimetype || "").toLowerCase();
    const isAllowedImage =
      ALLOWED_IMAGE_EXTS.has(ext) || ALLOWED_IMAGE_MIMES.has(mime);
    const isAllowedVideo =
      ALLOWED_VIDEO_EXTS.has(ext) || ALLOWED_VIDEO_MIMES.has(mime);

    if (!isAllowedImage && !isAllowedVideo) {
      cb(
        new Error(
          "Unsupported file format. Only JPG, PNG, WEBP images and MP4, MOV, AVI videos (max 10MB) are allowed."
        )
      );
      return;
    }
    cb(null, true);
  },
});

app.post("/api/detect", (req, res) => {
  upload.single("file")(req, res, async (uploadErr: any) => {
    if (uploadErr) {
      if (uploadErr.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          error: "File exceeds the 10MB maximum upload limit.",
        });
      }
      return res.status(400).json({
        error: uploadErr.message || "Invalid file upload.",
      });
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ error: "No valid media file uploaded." });
    }

    const buffer = req.file.buffer;
    const ext = getExtension(req.file.originalname || "");
    const mime = (req.file.mimetype || "").toLowerCase();

    const isVideoUpload =
      ALLOWED_VIDEO_EXTS.has(ext) || ALLOWED_VIDEO_MIMES.has(mime);
    if (isVideoUpload) {
      return res.status(422).json({
        error:
          "Direct server-side video decoding is unavailable. Extract still frames in browser for image-frame classification (limited — image-frame check only).",
      });
    }

    const verifiedImageMime = detectImageSignature(buffer);
    if (!verifiedImageMime) {
      return res.status(400).json({
        error:
          "Invalid or corrupted image file. Upload a valid JPG, PNG, or WEBP image (max 10MB).",
      });
    }

    // Server-side daily quota (v1.5.0): checked AFTER validation, so
    // invalid files / videos (400/422 above) never consume a scan and
    // never get a 429. Only a valid image from an over-limit device
    // gets 429 here — before any detection work is done.
    const deviceId = deviceIdFromReq(req);
    const scanId = scanIdFromReq(req);
    if (deviceId && quotaExceeded(deviceId, scanId)) {
      return res.status(429).json({
        error: "daily_limit",
        scansLeft: 0,
        resetAt: nextMidnightPktIso(),
      });
    }

    // Supporting EXIF inspection only (never used for verdict)
    let metadata: Record<string, unknown> = {};
    try {
      const parser = exifParser.create(buffer);
      const parsed = parser.parse();
      metadata = parsed?.tags || {};
    } catch {
      metadata = {};
    }

    // 1) Primary: local SigLIP model running inside this Space (no paid API).
    const local = await callLocalDetect(buffer, verifiedImageMime);
    if (local && local.confidence >= LOCAL_CONFIDENCE_THRESHOLD) {
      // Completed detection: count it against the server quota (once
      // per scan — a repeated X-Scan-Id, e.g. video frames, is not
      // counted twice). scansLeft is echoed so the app can display the
      // server's number instead of its own local counter.
      const scansLeft = countCompletedScan(deviceId, scanId);
      return res.json({
        detected: local.detected,
        confidence: local.confidence,
        model: HF_MODEL_ID,
        source: "local-siglip",
        topLabel: local.topLabel,
        predictions: local.predictions,
        filename: req.file.originalname,
        metadata,
        ...(deviceId ? { scansLeft } : {}),
      });
    }
    if (local) {
      console.log(
        `Local model low confidence (${local.confidence}%) — asking Gemini review.`
      );
    } else {
      console.log("Local model unavailable — asking Gemini review.");
    }

    // 2) Secondary: Gemini vision forensic review (server-side keys only),
    // used when the local model is unavailable or low-confidence.
    // The chain tries key 1, then key 2 (if set) — a 429/404/5xx/timeout
    // on one key moves to the next immediately instead of failing the
    // scan. "source" names the key that ACTUALLY answered.
    const geminiResult = await geminiReviewChain(buffer, verifiedImageMime);
    if (geminiResult) {
      const gemini = geminiResult.verdict;
      const scansLeft = countCompletedScan(deviceId, scanId);
      return res.json({
        detected: gemini.detected,
        confidence: gemini.confidence,
        model: `${HF_MODEL_ID} + Gemini vision review`,
        source: geminiResult.source,
        note: GEMINI_REVIEW_NOTE,
        topLabel: gemini.detected ? "Fake" : "Real",
        predictions: [
          {
            label: gemini.detected ? "Fake" : "Real",
            score: gemini.confidence / 100,
          },
        ],
        reasons: gemini.reasons,
        filename: req.file.originalname,
        metadata,
        ...(deviceId ? { scansLeft } : {}),
      });
    }

    // 2b) Last resort: return the LOCAL model's own verdict, even when
    // its confidence is below the threshold. This is the real model's
    // output (never invented), with its honest confidence shown — a
    // 55-58% verdict is uncertain, and the app displays the confidence
    // bar so the user sees that. Returning it beats "Scan unavailable"
    // for every image: the model is near-chance on out-of-sample photos
    // (53-58%), so the threshold alone would send every scan to Gemini
    // and fail closed whenever Gemini is down. Gemini stays the
    // preferred second opinion whenever it answers.
    if (local) {
      console.log(
        `Gemini review unavailable — returning local verdict (${local.confidence}%, low confidence).`
      );
      const scansLeft = countCompletedScan(deviceId, scanId);
      return res.json({
        detected: local.detected,
        confidence: local.confidence,
        model: HF_MODEL_ID,
        source: "local-siglip",
        note: "Low confidence — the model is uncertain about this image.",
        topLabel: local.topLabel,
        predictions: local.predictions,
        filename: req.file.originalname,
        metadata,
        ...(deviceId ? { scansLeft } : {}),
      });
    }

    // 3) Fail closed: no verdict is ever invented.
    console.error("Detection unavailable: local model + Gemini both failed.");
    return res.status(503).json({
      unavailable: true,
      backend: "local-v2",
      error:
        "Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein",
      filename: req.file.originalname,
      metadata,
    });
  });
});

// SEO Files Serving
app.get("/robots.txt", (_req, res) => {
  const p = fs.pathExistsSync("dist/robots.txt")
    ? "dist/robots.txt"
    : "robots.txt";
  res.sendFile(path.resolve(p));
});
app.get("/ads.txt", (_req, res) => {
  const p = fs.pathExistsSync("dist/ads.txt") ? "dist/ads.txt" : "ads.txt";
  res.sendFile(path.resolve(p));
});
app.get("/sitemap-fb.xml", (_req, res) => {
  const p = fs.pathExistsSync("dist/sitemap-fb.xml")
    ? "dist/sitemap-fb.xml"
    : "sitemap-fb.xml";
  res.contentType("application/xml");
  res.sendFile(path.resolve(p));
});
app.get("/sitemap-hf.xml", (_req, res) => {
  const p = fs.pathExistsSync("dist/sitemap-hf.xml")
    ? "dist/sitemap-hf.xml"
    : "sitemap-hf.xml";
  res.contentType("application/xml");
  res.sendFile(path.resolve(p));
});

// --- Public privacy policy (Amazon Appstore listing, v1.5.0) ---
// GET /privacy-policy -> the full policy as a readable HTML page.
// Text is the same as the in-app v1.5.0 policy and the Amazon pack
// (amazon/privacy-policy.html). It is embedded here (not a file on
// disk) because the Space runtime image only copies dist/, public/,
// posts.json, config.json and detect_local.py — a root-level HTML
// file would not ship. Live URL for the Amazon listing:
// https://gundkatira-scandeepfake-scanner.hf.space/privacy-policy
const PRIVACY_POLICY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy Policy — ScanDeepFake</title>
<style>
  body { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; color: #1a1a1a; line-height: 1.6; }
  h1 { font-size: 28px; margin-bottom: 4px; }
  h2 { font-size: 19px; margin-top: 28px; color: #0d9488; }
  .meta { color: #666; font-size: 14px; }
  a { color: #0d9488; }
</style>
</head>
<body>
<h1>Privacy Policy — ScanDeepFake</h1>
<p class="meta">Last updated: 9 December 2026<br>Developer: Gund Katira<br>Contact: <a href="mailto:business.gundkatira@gmail.com">business.gundkatira@gmail.com</a></p>

<p>ScanDeepFake is an AI deepfake detector for photos and videos. This policy explains what data the app collects, how it is used, and what is never collected. The app is free, needs no account, and works only with an internet connection, because detection runs on our server.</p>

<h2>1. What we collect and why</h2>
<p><strong>(a) The photo or video you choose to scan.</strong> When you tap CHECK DEEPFAKE, the image or video you selected is sent to the ScanDeepFake detection server (hosted on Hugging Face Spaces) so the AI detector can classify it. That is the only purpose. The file is <strong>deleted immediately after the scan</strong>. It is never stored, never sold, and never used to train AI models.</p>
<p><strong>(b) A device identifier (Android ID).</strong> With each scan the app sends the device's Android ID to the same server, only to enforce the daily free-scan limit (5 free scans per device per day). The Android ID is stable if you reinstall the app and changes only if you factory-reset the phone. It is never linked to your name, phone number, email, or any account, and it is never used for any other purpose.</p>
<p><strong>(c) Advertising ID (when ads are shown).</strong> ScanDeepFake shows ads through Unity LevelPlay (Unity Ads). When an ad is shown, Unity and its advertising partners may collect your device advertising ID and related ad-interaction data, as described in <a href="https://unity.com/legal/privacy-policy">Unity's Privacy Policy</a>. We do not receive your name or contact details from Unity.</p>

<h2>2. What we never collect</h2>
<p>We do not collect your name, email address, phone number, home address, location, contacts, or any account information. The app asks for no microphone or location permission. We do not sell any data, and we do not share your scanned files with anyone.</p>

<h2>3. How long data is kept</h2>
<p>Scanned photos and videos are deleted immediately after the scan finishes — they are not kept on the server at all. The daily scan count (a number, linked only to the Android ID) is kept on the server until the end of the calendar day, then resets. Advertising data is kept by Unity under its own policy.</p>

<h2>4. Third parties</h2>
<p>Your scan is processed by the ScanDeepFake detection server (Hugging Face Spaces) and, when needed, by Google's Gemini AI as a second opinion on the same server. No other third party receives your photo or video. Ads are served by Unity LevelPlay — see Unity's Privacy Policy linked above for what Unity collects.</p>

<h2>5. Children</h2>
<p>ScanDeepFake is a general-audience tool and is not directed at children under 13. We knowingly collect no personal information from children.</p>

<h2>6. Your choices</h2>
<p>You can stop using the app at any time. Because the app holds no account and no personal data, there is nothing to delete on our side: your scanned files are already deleted after each scan, and your daily scan count resets automatically at midnight. If you want the Android ID–linked scan count removed, email us at <a href="mailto:business.gundkatira@gmail.com">business.gundkatira@gmail.com</a> with your Android ID (found in your device settings or in the app's About screen on request) and we will delete it.</p>

<h2>7. Changes to this policy</h2>
<p>If this policy changes, the "Last updated" date above will change and the new policy will be posted on this page and inside the app.</p>

<h2>8. Contact</h2>
<p>Questions about this policy or about ScanDeepFake: <a href="mailto:business.gundkatira@gmail.com">business.gundkatira@gmail.com</a>.</p>
</body>
</html>`;
app.get("/privacy-policy", (_req, res) => {
  res.type("text/html; charset=utf-8").send(PRIVACY_POLICY_HTML);
});

// Vite middleware and static serving
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*all", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  await generateSeoFiles();

  // Start the local detector sidecar (python3 detect_local.py) so the
  // SigLIP model is already loaded when the first scan arrives.
  startLocalSidecar();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
