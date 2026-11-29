/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { DETECTION_ENDPOINT } from './config';

export const HF_MODEL_NAME = 'prithivMLmods/deepfake-detector-model-v1';
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MODEL_UNAVAILABLE_MESSAGE =
  'Model temporarily unavailable — verdict nahi diya ja sakta, thori der baad dobara try karein';

export const ALLOWED_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);
export const ALLOWED_VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'avi']);
export const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
export const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/avi',
  'video/msvideo',
]);

export interface FileValidationResult {
  valid: boolean;
  kind?: 'image' | 'video';
  error?: string;
}

export function validateMediaFile(
  file: File,
  expectedKind?: 'image' | 'video' | null
): FileValidationResult {
  if (!file || file.size === 0) {
    return { valid: false, error: 'Selected file is empty.' };
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    return {
      valid: false,
      error: `File exceeds the 10MB limit (${(file.size / (1024 * 1024)).toFixed(1)} MB).`,
    };
  }

  const ext = file.name.includes('.')
    ? file.name.split('.').pop()?.toLowerCase() || ''
    : '';
  const mime = (file.type || '').toLowerCase();

  const isImage =
    ALLOWED_IMAGE_EXTENSIONS.has(ext) ||
    (mime !== '' && ALLOWED_IMAGE_MIMES.has(mime));
  const isVideo =
    ALLOWED_VIDEO_EXTENSIONS.has(ext) ||
    (mime !== '' && ALLOWED_VIDEO_MIMES.has(mime));

  if (!isImage && !isVideo) {
    return {
      valid: false,
      error:
        'Unsupported format. Allowed: JPG, PNG, WEBP images and MP4, MOV, AVI videos (max 10MB).',
    };
  }

  if (ext && mime) {
    if (ALLOWED_IMAGE_EXTENSIONS.has(ext) && mime.startsWith('video/')) {
      return {
        valid: false,
        error: 'File extension does not match video content type.',
      };
    }
    if (ALLOWED_VIDEO_EXTENSIONS.has(ext) && mime.startsWith('image/')) {
      return {
        valid: false,
        error: 'File extension does not match image content type.',
      };
    }
  }

  const detectedKind: 'image' | 'video' = isVideo ? 'video' : 'image';

  if (expectedKind === 'image' && detectedKind !== 'image') {
    return {
      valid: false,
      error: 'Please upload a JPG, PNG, or WEBP image (max 10MB).',
    };
  }
  if (expectedKind === 'video' && detectedKind !== 'video') {
    return {
      valid: false,
      error: 'Please upload an MP4, MOV, or AVI video (max 10MB).',
    };
  }

  return { valid: true, kind: detectedKind };
}

export interface TechnicalInspection {
  format: string;
  extension: string;
  fileSizeFormatted: string;
  resolution: string;
  aspectRatio: string;
  durationSeconds?: number;
  bitsPerPixel?: string;
  compressionAssessment: string;
  metadataStatus: string;
  c2paStatus: string;
  metadataDetails: string[];
  inspectionSource: string;
  modelName: string;
  videoFrameLimited?: boolean;
  framesAnalyzed?: number;
  explanations: string[];
}

export interface ForensicMetric {
  value: string;
  status: string;
  isError: boolean;
}

export interface ForensicResult {
  status: 'ok' | 'unavailable';
  detected?: boolean;
  confidence?: number;
  unavailableMessage?: string;
  modelName: string;
  topLabel?: string;
  videoFrameLimited?: boolean;
  framesAnalyzed?: number;
  metrics?: {
    faces: ForensicMetric;
    pixels: ForensicMetric;
    shadows: ForensicMetric;
    patterns: ForensicMetric;
  };
  technical: TechnicalInspection;
  metadata?: Record<string, unknown>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function computeGcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

async function readDimensions(
  file: File,
  kind: 'image' | 'video'
): Promise<{ width: number; height: number; duration?: number } | null> {
  if (typeof window === 'undefined') return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    if (kind === 'image') {
      return await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          resolve({ width: img.naturalWidth, height: img.naturalHeight });
        };
        img.onerror = () => resolve(null);
        img.src = objectUrl;
      });
    }
    return await new Promise((resolve) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      const timer = window.setTimeout(() => resolve(null), 6000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve({
          width: video.videoWidth,
          height: video.videoHeight,
          duration: Number.isFinite(video.duration) ? video.duration : undefined,
        });
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        resolve(null);
      };
      video.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function inspectClientBinaryHeaders(file: File): Promise<{
  hasExifMarker: boolean;
  hasXmpOrC2pa: boolean;
  hasC2paMarker: boolean;
  hasIccProfile: boolean;
  detectedSoftwareHints: string[];
}> {
  const hints: string[] = [];
  let hasExifMarker = false;
  let hasXmpOrC2pa = false;
  let hasC2paMarker = false;
  let hasIccProfile = false;

  try {
    const slice = file.slice(0, Math.min(file.size, 131072));
    const buffer = await slice.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let headerText = '';
    const limit = Math.min(bytes.length, 65536);
    for (let i = 0; i < limit; i++) {
      const code = bytes[i];
      headerText += code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
    }

    if (headerText.includes('Exif')) {
      hasExifMarker = true;
    }
    if (headerText.includes('c2pa') || headerText.includes('JUMBF')) {
      hasC2paMarker = true;
      hasXmpOrC2pa = true;
    }
    if (headerText.includes('http://ns.adobe.com/xap/')) {
      hasXmpOrC2pa = true;
    }
    if (headerText.includes('ICC_PROFILE')) {
      hasIccProfile = true;
    }

    const softwareSignatures = [
      'Adobe Photoshop',
      'Lightroom',
      'GIMP',
      'Lavf',
      'FFmpeg',
      'HandBrake',
      'Midjourney',
      'Stable Diffusion',
      'ComfyUI',
      'AUTOMATIC1111',
      'Google',
      'Apple',
      'Samsung',
      'Canon',
      'Sony',
      'Nikon',
    ];
    for (const sig of softwareSignatures) {
      if (headerText.includes(sig) && !hints.includes(sig)) {
        hints.push(sig);
      }
    }
  } catch {
    // Ignore read errors on restricted streams
  }

  return {
    hasExifMarker,
    hasXmpOrC2pa,
    hasC2paMarker,
    hasIccProfile,
    detectedSoftwareHints: hints,
  };
}

async function extractVideoFrames(file: File, maxFrames = 4): Promise<File[]> {
  if (typeof window === 'undefined') return [];
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(
        () => reject(new Error('Video load timed out')),
        10000
      );
      video.onloadeddata = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('Browser could not decode this video format'));
      };
      video.src = objectUrl;
    });

    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) {
      return [];
    }

    const scale = Math.min(1, 1024 / Math.max(width, height));
    const targetW = Math.max(64, Math.round(width * scale));
    const targetH = Math.max(64, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    const duration =
      Number.isFinite(video.duration) && video.duration > 0.2
        ? video.duration
        : 0;
    const fractions =
      duration > 0 ? [0.15, 0.4, 0.65, 0.85].slice(0, maxFrames) : [0];

    const frames: File[] = [];
    for (let i = 0; i < fractions.length; i++) {
      const targetTime =
        duration > 0 ? Math.min(duration - 0.05, duration * fractions[i]) : 0;
      if (targetTime > 0) {
        await new Promise<void>((resolve) => {
          const seekTimeout = window.setTimeout(() => resolve(), 3000);
          video.onseeked = () => {
            window.clearTimeout(seekTimeout);
            resolve();
          };
          video.currentTime = targetTime;
        });
      }

      ctx.drawImage(video, 0, 0, targetW, targetH);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
      );
      if (blob && blob.size > 0) {
        frames.push(
          new File([blob], `frame-${i + 1}.jpg`, { type: 'image/jpeg' })
        );
      }
    }

    return frames;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

interface ServerDetectionResponse {
  detected?: boolean;
  confidence?: number;
  unavailable?: boolean;
  model?: string;
  topLabel?: string;
  predictions?: Array<{ label: string; score: number }>;
  metadata?: Record<string, unknown>;
  error?: string;
}

type ServerCallOutcome =
  | { kind: 'ok'; data: Required<Pick<ServerDetectionResponse, 'detected' | 'confidence'>> & ServerDetectionResponse }
  | { kind: 'unavailable'; metadata?: Record<string, unknown>; reason?: string };

async function classifyImageViaServer(imageFile: File): Promise<ServerCallOutcome> {
  const formData = new FormData();
  formData.append('file', imageFile);

  let response: Response;
  try {
    response = await fetch(DETECTION_ENDPOINT, {
      method: 'POST',
      body: formData,
    });
  } catch {
    return { kind: 'unavailable', reason: MODEL_UNAVAILABLE_MESSAGE };
  }

  let data: ServerDetectionResponse | null = null;
  try {
    data = (await response.json()) as ServerDetectionResponse;
  } catch {
    return { kind: 'unavailable', reason: MODEL_UNAVAILABLE_MESSAGE };
  }

  // Only treat 400 validation errors as hard rejection
  if (response.status === 400 && data?.error) {
    throw new Error(data.error);
  }

  if (
    !response.ok ||
    !data ||
    data.unavailable ||
    typeof data.detected !== 'boolean' ||
    typeof data.confidence !== 'number'
  ) {
    return {
      kind: 'unavailable',
      metadata:
        data?.metadata && typeof data.metadata === 'object'
          ? data.metadata
          : undefined,
      reason: MODEL_UNAVAILABLE_MESSAGE,
    };
  }

  return {
    kind: 'ok',
    data: {
      ...data,
      detected: data.detected,
      confidence: data.confidence,
    },
  };
}

function buildExplanations({
  status,
  detected,
  confidence,
  isImage,
  videoFrameLimited,
  framesAnalyzed,
  hasAnyExif,
  hasXmpOrC2pa,
  compressionNote,
  resolution,
  hints,
}: {
  status: 'ok' | 'unavailable';
  detected?: boolean;
  confidence?: number;
  isImage: boolean;
  videoFrameLimited: boolean;
  framesAnalyzed?: number;
  hasAnyExif: boolean;
  hasXmpOrC2pa: boolean;
  compressionNote: string;
  resolution: string;
  hints: string[];
}): string[] {
  const notes: string[] = [];

  if (status === 'unavailable') {
    notes.push(
      'Model classification unavailable — no AI/deepfake or authenticity verdict is reported.'
    );
  } else if (videoFrameLimited) {
    notes.push(
      `Primary verdict from ${HF_MODEL_NAME} across ${framesAnalyzed || 1} sampled video frame(s): ${
        detected ? 'Synthetic / Deepfake signals flagged' : 'Classified as Authentic'
      } (${confidence}% confidence). Video scope is limited — image-frame check only (no audio or temporal motion analysis).`
    );
  } else {
    notes.push(
      `Primary verdict from ${HF_MODEL_NAME}: ${
        detected ? 'Synthetic / Deepfake' : 'Authentic / Real'
      } at ${confidence}% model confidence.`
    );
  }

  if (hasAnyExif) {
    notes.push(
      `File inspection only (NOT a verdict): EXIF/container metadata tags found${
        hints.length ? ` (${hints.join(', ')})` : ''
      }.`
    );
  } else {
    notes.push(
      'File inspection only (NOT a verdict): No camera EXIF metadata found in file headers (commonly stripped by social apps, screenshots, or exporters).'
    );
  }

  if (hasXmpOrC2pa) {
    notes.push(
      'File inspection only (NOT a verdict): XMP or Content Credentials (C2PA) header marker found.'
    );
  }

  notes.push(
    `File inspection only (NOT a verdict): ${isImage ? 'Image' : 'Video'} dimensions (${resolution}), compression estimate (${compressionNote}).`
  );

  return notes;
}

// Real Server-Side Model Classification + Genuine Non-Verdict File Inspection Fallback
export const runForensicAnalysis = async (
  file: File
): Promise<ForensicResult> => {
  const validation = validateMediaFile(file);
  if (!validation.valid || !validation.kind) {
    throw new Error(validation.error || 'Unsupported file or size limit exceeded.');
  }

  const isImage = validation.kind === 'image';

  const [dims, binaryHeaders] = await Promise.all([
    readDimensions(file, validation.kind),
    inspectClientBinaryHeaders(file),
  ]);

  const ext = file.name.includes('.')
    ? file.name.split('.').pop()?.toUpperCase() || 'UNKNOWN'
    : 'UNKNOWN';
  const format = (file.type || `application/${ext.toLowerCase()}`).toUpperCase();
  const resolution =
    dims && dims.width > 0 && dims.height > 0
      ? `${dims.width} × ${dims.height} px`
      : 'Unreadable in browser';

  let aspectRatio = 'Unavailable';
  if (dims && dims.width > 0 && dims.height > 0) {
    const divisor = computeGcd(dims.width, dims.height);
    const rw = Math.round(dims.width / divisor);
    const rh = Math.round(dims.height / divisor);
    aspectRatio =
      rw <= 32 && rh <= 32
        ? `${rw}:${rh}`
        : `${(dims.width / dims.height).toFixed(2)}:1`;
  }

  let bitsPerPixel: string | undefined;
  let compressionAssessment = 'Not measured (dimensions unavailable)';

  if (isImage && dims && dims.width > 0 && dims.height > 0) {
    const bpp = (file.size * 8) / (dims.width * dims.height);
    bitsPerPixel = `${bpp.toFixed(2)} bpp`;
    if (bpp < 0.75) {
      compressionAssessment = 'Heavy Compression (< 0.75 bpp)';
    } else if (bpp < 2.2) {
      compressionAssessment = 'Standard Lossy Compression';
    } else {
      compressionAssessment = 'Low Compression / High Bitrate';
    }
  } else if (!isImage && dims?.duration && dims.duration > 0) {
    const kbps = (file.size * 8) / 1000 / dims.duration;
    bitsPerPixel = `${Math.round(kbps)} kbps`;
    compressionAssessment =
      kbps < 800
        ? 'Low Bitrate / Heavy Compression'
        : kbps < 3500
          ? 'Standard Video Bitrate'
          : 'High Bitrate Video Stream';
  }

  let status: 'ok' | 'unavailable' = 'ok';
  let detected: boolean | undefined;
  let confidence: number | undefined;
  let unavailableMessage: string | undefined;
  let topLabel: string | undefined;
  let serverMeta: Record<string, unknown> = {};
  let videoFrameLimited = false;
  let framesAnalyzed: number | undefined;
  let flaggedFramesCount = 0;

  if (isImage) {
    const outcome = await classifyImageViaServer(file);
    if (outcome.metadata) {
      serverMeta = outcome.metadata;
    }
    if (outcome.kind === 'unavailable') {
      status = 'unavailable';
      unavailableMessage = outcome.reason || MODEL_UNAVAILABLE_MESSAGE;
    } else {
      detected = outcome.data.detected;
      confidence = Number(outcome.data.confidence);
      topLabel = outcome.data.topLabel;
      serverMeta =
        outcome.data.metadata && typeof outcome.data.metadata === 'object'
          ? outcome.data.metadata
          : {};
    }
  } else {
    videoFrameLimited = true;
    let frames: File[] = [];
    try {
      frames = await extractVideoFrames(file, 4);
    } catch {
      frames = [];
    }

    if (frames.length === 0) {
      status = 'unavailable';
      unavailableMessage = MODEL_UNAVAILABLE_MESSAGE;
    } else {
      const frameResults: Array<
        Required<Pick<ServerDetectionResponse, 'detected' | 'confidence'>> &
          ServerDetectionResponse
      > = [];
      for (const frame of frames) {
        const outcome = await classifyImageViaServer(frame);
        if (outcome.kind === 'unavailable') {
          status = 'unavailable';
          unavailableMessage = outcome.reason || MODEL_UNAVAILABLE_MESSAGE;
          break;
        }
        frameResults.push(outcome.data);
      }

      if (status === 'ok' && frameResults.length > 0) {
        framesAnalyzed = frameResults.length;
        let fakeScoreSum = 0;
        for (const fr of frameResults) {
          if (fr.detected) flaggedFramesCount += 1;
          const pFake = fr.detected ? fr.confidence : 100 - fr.confidence;
          fakeScoreSum += pFake;
        }

        const meanFakeProb = Math.round(fakeScoreSum / frameResults.length);
        detected =
          flaggedFramesCount > 0 &&
          (meanFakeProb >= 50 ||
            flaggedFramesCount >= Math.ceil(frameResults.length / 2));
        confidence = detected
          ? Math.max(meanFakeProb, 50)
          : Math.max(100 - meanFakeProb, 50);
        topLabel = detected
          ? 'Deepfake (Sampled Frames)'
          : 'Realism (Sampled Frames)';
      }
    }
  }

  const serverMetaKeys = Object.keys(serverMeta);
  const metadataDetails: string[] = [];

  if (serverMeta.Make || serverMeta.Model) {
    metadataDetails.push(
      `Camera Tag (Inspection Only): ${[serverMeta.Make, serverMeta.Model]
        .filter(Boolean)
        .join(' ')}`
    );
  }
  if (serverMeta.Software) {
    metadataDetails.push(
      `Software Tag (Inspection Only): ${String(serverMeta.Software)}`
    );
  }
  if (binaryHeaders.hasIccProfile) {
    metadataDetails.push('ICC Color Profile marker present (Inspection Only)');
  }
  if (binaryHeaders.hasC2paMarker) {
    metadataDetails.push('C2PA / JUMBF header marker found (Inspection Only)');
  } else if (binaryHeaders.hasXmpOrC2pa) {
    metadataDetails.push('XMP packet header marker found (Inspection Only)');
  }
  if (binaryHeaders.detectedSoftwareHints.length > 0) {
    metadataDetails.push(
      `Header Software Strings (Inspection Only): ${binaryHeaders.detectedSoftwareHints.join(', ')}`
    );
  }

  const hasAnyExif = binaryHeaders.hasExifMarker || serverMetaKeys.length > 0;
  const metadataStatus = hasAnyExif
    ? `Present (${serverMetaKeys.length > 0 ? `${serverMetaKeys.length} EXIF tags` : 'EXIF Header Found'})`
    : 'Stripped / Not Present';
  const c2paStatus = binaryHeaders.hasC2paMarker
    ? 'Present (C2PA / JUMBF Marker)'
    : binaryHeaders.hasXmpOrC2pa
      ? 'XMP Header Found (No C2PA)'
      : 'Not Present / Stripped';

  const metrics: ForensicResult['metrics'] | undefined =
    status === 'ok' && typeof detected === 'boolean' && typeof confidence === 'number'
      ? {
          faces: {
            value: detected
              ? `${topLabel || 'Deepfake'} (${confidence}%)`
              : `${topLabel || 'Realism'} (${confidence}%)`,
            status: detected ? 'Flagged by Model' : 'Authentic Class',
            isError: detected,
          },
          pixels: {
            value: compressionAssessment,
            status: bitsPerPixel ? `${bitsPerPixel} (Non-Verdict)` : 'Inspection Only',
            isError: false,
          },
          shadows: {
            value: metadataStatus,
            status: 'Inspection Only',
            isError: false,
          },
          patterns: {
            value: videoFrameLimited
              ? `${flaggedFramesCount}/${framesAnalyzed || 1} Frame(s) Flagged`
              : 'Full Image Inference',
            status: videoFrameLimited
              ? 'Limited — image-frame check only'
              : HF_MODEL_NAME,
            isError: videoFrameLimited ? detected : false,
          },
        }
      : undefined;

  const explanations = buildExplanations({
    status,
    detected,
    confidence,
    isImage,
    videoFrameLimited,
    framesAnalyzed,
    hasAnyExif,
    hasXmpOrC2pa: binaryHeaders.hasXmpOrC2pa,
    compressionNote: compressionAssessment,
    resolution,
    hints: binaryHeaders.detectedSoftwareHints,
  });

  return {
    status,
    detected,
    confidence,
    unavailableMessage,
    modelName: HF_MODEL_NAME,
    topLabel,
    videoFrameLimited,
    framesAnalyzed,
    metrics,
    metadata: serverMeta,
    technical: {
      format,
      extension: ext,
      fileSizeFormatted: formatBytes(file.size),
      resolution,
      aspectRatio,
      durationSeconds: dims?.duration,
      bitsPerPixel,
      compressionAssessment,
      metadataStatus,
      c2paStatus,
      metadataDetails,
      inspectionSource:
        status === 'unavailable'
          ? 'File Inspection Only — Not a Verdict'
          : videoFrameLimited
            ? `${HF_MODEL_NAME} (Limited — image-frame check only)`
            : `${HF_MODEL_NAME} (Server Inference)`,
      modelName: HF_MODEL_NAME,
      videoFrameLimited,
      framesAnalyzed,
      explanations,
    },
  };
};
