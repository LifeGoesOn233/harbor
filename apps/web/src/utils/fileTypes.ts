const MARKDOWN_EXT_RE = /\.(?:md|mdx|markdown)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const SVG_EXT_RE = /\.svg$/i;
const JSON_EXT_RE = /\.(?:json|jsonc)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|ogv|mov|mkv)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|oga|flac|m4a|aac)$/i;
const CSV_EXT_RE = /\.(?:csv|tsv)$/i;

export function isMarkdownPath(relPath: string): boolean {
  return MARKDOWN_EXT_RE.test(relPath.trim());
}

export function isImagePath(relPath: string): boolean {
  return IMAGE_EXT_RE.test(relPath.trim());
}

export function isSvgPath(relPath: string): boolean {
  return SVG_EXT_RE.test(relPath.trim());
}

export function isJsonPath(relPath: string): boolean {
  return JSON_EXT_RE.test(relPath.trim());
}

export function isPdfPath(relPath: string): boolean {
  return PDF_EXT_RE.test(relPath.trim());
}

export function isVideoPath(relPath: string): boolean {
  return VIDEO_EXT_RE.test(relPath.trim());
}

export function isAudioPath(relPath: string): boolean {
  return AUDIO_EXT_RE.test(relPath.trim());
}

export function isCsvPath(relPath: string): boolean {
  return CSV_EXT_RE.test(relPath.trim());
}
