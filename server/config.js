import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  root,
  publicDir: path.join(root, 'public'),
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 80) * 1024 * 1024,
  workDir: process.env.WORK_DIR || path.join(os.tmpdir(), 'faceswaa-work'),
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  transcodeTimeoutMs: Number(process.env.TRANSCODE_TIMEOUT_MS || 180000),
  // Keep CPU and memory usage predictable on a small (8 GB) single-purpose box.
  ffmpegThreads: Number(process.env.FFMPEG_THREADS || 2),
};
