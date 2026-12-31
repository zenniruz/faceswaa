import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { config } from './config.js';

let activeJobs = 0;

export function transcodeStatus() {
  return {
    activeJobs,
    maxConcurrent: 1,
  };
}

export function hasFfmpeg() {
  return new Promise((resolve) => {
    const proc = spawn(config.ffmpegPath, ['-version'], { stdio: 'ignore' });
    proc.on('error', () => resolve(false));
    proc.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * Converts a recorded WebM (VP8/VP9 + Opus) into a widely accepted MP4
 * (H.264 + AAC) so creators can upload straight to TikTok / Reels / YouTube.
 * Streams to disk; never holds an entire video in RAM.
 */
export function transcodeToMp4(inputPath, outputPath) {
  if (activeJobs >= 1) {
    const err = new Error('Another export is already running. Try again in a moment.');
    err.status = 429;
    return Promise.reject(err);
  }
  activeJobs += 1;

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(config.ffmpegThreads),
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    '-c:a', 'aac', '-b:a', '128k',
    '-max_muxing_queue_size', '1024',
    outputPath,
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
    }, config.transcodeTimeoutMs);

    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeJobs -= 1;
      reject(Object.assign(new Error('Video converter is not installed on this server.'), { status: 503, cause: err }));
    });
    proc.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeJobs -= 1;
      if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
        resolve(outputPath);
      } else {
        const err = new Error(
          signal === 'SIGKILL'
            ? 'Export timed out. Try a shorter clip.'
            : `Could not convert this recording. ${stderr.trim()}`.trim()
        );
        err.status = 400;
        reject(err);
      }
    });
  });
}
