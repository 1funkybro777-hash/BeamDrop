'use strict';

const path = require('node:path');

const MIME_BY_EXT = {
  // Web & text
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',

  // Videos
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.ogv': 'video/ogg',

  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',

  // Images
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',

  // Documents & Archives
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.exe': 'application/octet-stream',
  '.dmg': 'application/octet-stream',
  '.iso': 'application/octet-stream',
  '.epub': 'application/epub+zip',
};

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.wmv', '.flv', '.3gp', '.mts', '.ogv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg', '.ico', '.heic', '.heif', '.tif', '.tiff']);
const DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.log', '.json', '.xml', '.yaml', '.yml', '.epub', '.rtf', '.odt', '.ods', '.odp']);
const PREVIEWABLE_TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.log', '.json', '.xml', '.yaml', '.yml', '.ini', '.py', '.js', '.mjs', '.css', '.html', '.htm', '.java', '.kt', '.c', '.cpp', '.h', '.rs', '.go', '.sh', '.sql', '.srt', '.vtt']);

function getMimeType(filename, fallbackType) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.ts') {
    // Disambiguate TypeScript vs MPEG-TS when caller provides a hint
    if (fallbackType && fallbackType.startsWith('video/')) return fallbackType;
    return 'text/plain; charset=utf-8';
  }
  return MIME_BY_EXT[ext] || fallbackType || 'application/octet-stream';
}

function getCategory(filename, mimeType) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (VIDEO_EXTS.has(ext) || mime.startsWith('video/')) return 'video';
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';
  if (AUDIO_EXTS.has(ext) || mime.startsWith('audio/')) return 'audio';
  if (DOC_EXTS.has(ext) || mime === 'application/pdf' || mime.startsWith('text/')) return 'document';
  return 'other';
}

function isInlinePreviewable(filename, mimeType) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (['.mp4', '.m4v', '.webm', '.mov', '.ogv'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus'].includes(ext)) return 'audio';
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.ico', '.tif', '.tiff'].includes(ext)) return 'image';
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (PREVIEWABLE_TEXT_EXTS.has(ext)) return 'text';
  // Allow generic HTML5 video/audio/image attempts for other formats
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return null;
}

module.exports = {
  getMimeType,
  getCategory,
  isInlinePreviewable,
};
