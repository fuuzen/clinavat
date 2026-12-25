import path from 'node:path';
import type { AgentEngine } from '../agent/engines.js';

export type ClientMediaKind = 'image' | 'audio';

export interface DetectedClientMedia {
  kind: ClientMediaKind;
  mimeType: string;
}

export const MAX_CLIENT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CLIENT_AUDIO_BYTES = 15 * 1024 * 1024;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.mpga', '.m4a', '.ogg', '.oga', '.opus', '.webm', '.flac']);
export const CODEX_AUDIO_MIME_TYPES = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
]);

export function formatMediaBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function mediaKindHintFromPath(filePath: string): ClientMediaKind | null {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return null;
}

export function maxBytesForMediaKind(kind: ClientMediaKind): number {
  return kind === 'audio' ? MAX_CLIENT_AUDIO_BYTES : MAX_CLIENT_IMAGE_BYTES;
}

function isPng(data: Buffer): boolean {
  return data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a;
}

function isJpeg(data: Buffer): boolean {
  return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

function isGif(data: Buffer): boolean {
  if (data.length < 6) return false;
  const header = data.toString('latin1', 0, 6);
  return header === 'GIF87a' || header === 'GIF89a';
}

function isWebp(data: Buffer): boolean {
  return data.length >= 12
    && data.toString('latin1', 0, 4) === 'RIFF'
    && data.toString('latin1', 8, 12) === 'WEBP';
}

function isWav(data: Buffer): boolean {
  return data.length >= 12
    && data.toString('latin1', 0, 4) === 'RIFF'
    && data.toString('latin1', 8, 12) === 'WAVE';
}

function isOgg(data: Buffer): boolean {
  return data.length >= 4 && data.toString('latin1', 0, 4) === 'OggS';
}

function isFlac(data: Buffer): boolean {
  return data.length >= 4 && data.toString('latin1', 0, 4) === 'fLaC';
}

function isMp3(data: Buffer): boolean {
  if (data.length >= 3 && data.toString('latin1', 0, 3) === 'ID3') return true;
  if (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) {
    // Reject reserved MPEG version (01) and reserved layer (00) bits to avoid false positives on random binary blobs.
    const versionBits = (data[1]! >> 3) & 0x03;
    const layerBits = (data[1]! >> 1) & 0x03;
    return versionBits !== 1 && layerBits !== 0;
  }
  return false;
}

function isIsoBmff(data: Buffer): boolean {
  return data.length >= 12 && data.toString('latin1', 4, 8) === 'ftyp';
}

function isEbml(data: Buffer): boolean {
  return data.length >= 4
    && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3;
}

/**
 * Verifies supported image/audio payloads using container magic bytes (with extension disambiguation
 * for ambiguous containers like ISO BMFF `.m4a`, EBML `.webm`, and raw MPEG frame sync `.mp3`).
 */
export function detectClientMedia(data: Buffer, filePath: string): DetectedClientMedia | null {
  if (isPng(data)) return { kind: 'image', mimeType: 'image/png' };
  if (isJpeg(data)) return { kind: 'image', mimeType: 'image/jpeg' };
  if (isGif(data)) return { kind: 'image', mimeType: 'image/gif' };
  if (isWebp(data)) return { kind: 'image', mimeType: 'image/webp' };
  if (isWav(data)) return { kind: 'audio', mimeType: 'audio/wav' };
  if (isOgg(data)) return { kind: 'audio', mimeType: 'audio/ogg' };
  if (isFlac(data)) return { kind: 'audio', mimeType: 'audio/flac' };

  const ext = path.extname(filePath).toLowerCase();
  if ((ext === '.mp3' || ext === '.mpga') && isMp3(data)) {
    return { kind: 'audio', mimeType: 'audio/mpeg' };
  }
  if (data.length >= 3 && data.toString('latin1', 0, 3) === 'ID3') {
    return { kind: 'audio', mimeType: 'audio/mpeg' };
  }
  if (ext === '.m4a' && isIsoBmff(data)) {
    return { kind: 'audio', mimeType: 'audio/mp4' };
  }
  if (ext === '.webm' && isEbml(data)) {
    return { kind: 'audio', mimeType: 'audio/webm' };
  }
  return null;
}

/** Returns an actionable incompatibility message when the active CLI cannot consume this media block. */
export function unsupportedMediaReason(engine: AgentEngine, media: DetectedClientMedia, relPath: string, size: number): string | null {
  if (media.kind === 'image') return null;
  const desc = `${relPath}（${media.mimeType}，${formatMediaBytes(size)}）`;
  if (engine === 'codex') {
    if (CODEX_AUDIO_MIME_TYPES.has(media.mimeType)) return null;
    return `Codex 暂不支持直接听取 ${media.mimeType} 音频文件 ${desc}（仅支持 wav、mp3、m4a、webm、ogg）。可先通过 client_exec_command 使用 ffmpeg 转为 wav 或 mp3 后再读取。`;
  }
  if (engine === 'antigravity') return null;
  if (engine === 'claude') {
    return `Claude 暂不支持在工具结果中直接听取音频文件 ${desc}；如需分析内容，可通过 client_exec_command 调用本地转写或音频分析工具。`;
  }
  return `Pi 引擎暂不支持在工具结果中直接听取音频文件 ${desc}；如需分析内容，可通过 client_exec_command 调用本地转写或音频分析工具。`;
}
