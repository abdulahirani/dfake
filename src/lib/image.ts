const FALLBACK_IMAGE = '/assets/covers/forensic-default.svg';

const LOCAL_COVER_MAP: Record<string, string> = {
  'photo-1526374965328-7f61d4dc18c5': '/assets/covers/video-clues.svg',
  'photo-1550751827-4bd374c3f58b': '/assets/covers/face-swap.svg',
  'photo-1563986768609-322da13575f3': '/assets/covers/security-privacy.svg',
  'photo-1677442136019-21780ecad995': '/assets/covers/forensic-default.svg',
  'photo-1510511459019-5dda7724fd87': '/assets/covers/video-clues.svg',
  'photo-1589254065878-42c9da997008': '/assets/covers/audio-voice.svg',
  'photo-1614064641938-3bbee52942c7': '/assets/covers/security-privacy.svg',
  'photo-1558494949-ef010cbdcc31': '/assets/covers/exif-metadata.svg',
  'photo-1618005182384-a83a8bd57fbe': '/assets/covers/forensic-default.svg',
};

export function extractDriveFileId(url: string): string | null {
  if (!url) return null;
  const patterns = [
    /\/file\/d\/([a-zA-Z0-9_-]+)/,
    /[?&]id=([a-zA-Z0-9_-]+)/,
    /\/open\?id=([a-zA-Z0-9_-]+)/,
    /lh3\.googleusercontent\.com\/d\/([a-zA-Z0-9_-]+)/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match && match[1]) {
      return match[1];
    }
  }
  return null;
}

export function getFallbackCoverImage(): string {
  return FALLBACK_IMAGE;
}

/**
 * Resolves article cover URLs reliably:
 * - Maps legacy Unsplash starter URLs to bundled local SVG covers so cards never break
 * - Converts Google Drive links -> `https://lh3.googleusercontent.com/d/<ID>=w<width>-rw`
 */
export function optimizeImageUrl(
  rawUrl?: string | null,
  width: number = 640
): string {
  const url = (rawUrl || '').trim();
  if (!url) return FALLBACK_IMAGE;

  if (url.includes('images.unsplash.com')) {
    for (const [key, localPath] of Object.entries(LOCAL_COVER_MAP)) {
      if (url.includes(key)) {
        return localPath;
      }
    }
    return FALLBACK_IMAGE;
  }

  const driveId = extractDriveFileId(url);
  if (driveId) {
    return `https://lh3.googleusercontent.com/d/${driveId}=w${width}-rw`;
  }

  return url;
}

export function buildWebpSrcSet(rawUrl?: string | null): string | undefined {
  const url = (rawUrl || '').trim();
  if (!url || url.includes('images.unsplash.com')) return undefined;

  if (extractDriveFileId(url)) {
    return [400, 640, 960]
      .map((w) => `${optimizeImageUrl(url, w)} ${w}w`)
      .join(', ');
  }

  return undefined;
}
