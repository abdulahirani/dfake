import express from "express";
import path from "path";
import fs from "fs-extra";
import multer from "multer";
import exifParser from "exif-parser";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const POSTS_FILE = path.join(process.cwd(), "posts.json");
const CONFIG_FILE = path.join(process.cwd(), "config.json");

const HF_MODEL_ID = "prithivMLmods/deepfake-detector-model-v1";
const HF_INFERENCE_URL =
  process.env.HF_INFERENCE_URL?.trim() ||
  `https://router.huggingface.co/hf-inference/models/${HF_MODEL_ID}`;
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

    // Supporting EXIF inspection only (never used for verdict)
    let metadata: Record<string, unknown> = {};
    try {
      const parser = exifParser.create(buffer);
      const parsed = parser.parse();
      metadata = parsed?.tags || {};
    } catch {
      metadata = {};
    }

    const hfToken = (
      process.env.HF_TOKEN ||
      process.env.HUGGINGFACE_API_KEY ||
      ""
    ).trim();

    if (!hfToken) {
      console.error("Detection unavailable: HF_TOKEN environment variable is missing.");
      return res.status(503).json({
        unavailable: true,
        error:
          "Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein",
        filename: req.file.originalname,
        metadata,
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const hfResponse = await fetch(HF_INFERENCE_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hfToken}`,
          "Content-Type": verifiedImageMime,
          "x-wait-for-model": "true",
        },
        body: new Uint8Array(buffer),
        signal: controller.signal,
      });

      if (!hfResponse.ok) {
        const errBody = await hfResponse.text().catch(() => "");
        console.error(
          `Hugging Face Inference API error (${hfResponse.status}): ${errBody.slice(0, 300)}`
        );
        return res.status(503).json({
          unavailable: true,
          error:
            "Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein",
          filename: req.file.originalname,
          metadata,
        });
      }

      const hfJson = await hfResponse.json();
      const verdict = parseHfPredictions(hfJson);

      if (!verdict) {
        console.error("Unexpected Hugging Face response shape:", hfJson);
        return res.status(503).json({
          unavailable: true,
          error:
            "Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein",
          filename: req.file.originalname,
          metadata,
        });
      }

      return res.json({
        detected: verdict.detected,
        confidence: verdict.confidence,
        model: HF_MODEL_ID,
        topLabel: verdict.topLabel,
        predictions: verdict.predictions,
        filename: req.file.originalname,
        metadata,
      });
    } catch (error) {
      console.error("Hugging Face inference request failed:", error);
      return res.status(503).json({
        unavailable: true,
        error:
          "Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein",
        filename: req.file.originalname,
        metadata,
      });
    } finally {
      clearTimeout(timeout);
    }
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

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
