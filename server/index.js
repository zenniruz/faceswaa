import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { hasFfmpeg, transcodeStatus, transcodeToMp4 } from './transcode.js';

fs.mkdirSync(config.workDir, { recursive: true });

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.workDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.webm';
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: {
    fileSize: config.maxUploadBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ok = /^video\/(webm|mp4|ogg|quicktime)$/.test(file.mimetype) ||
      /\.(webm|mp4|mov|ogv)$/i.test(file.originalname || '');
    if (ok) return cb(null, true);
    const err = new Error('Only video recordings (WebM / MP4 / MOV) can be converted.');
    err.status = 400;
    cb(err, false);
  },
});

function cleanup(...paths) {
  for (const p of paths) {
    if (!p) continue;
    try { fs.unlinkSync(p); } catch { /* ignore */ }
  }
}

app.get('/api/health', async (_req, res) => {
  const m = process.memoryUsage();
  res.json({
    ok: true,
    service: 'faceswaa',
    uptimeSeconds: Math.round(process.uptime()),
    memory: { rssMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576) },
    ffmpeg: await hasFfmpeg(),
    ...transcodeStatus(),
  });
});

app.get('/api/transcode/status', (_req, res) => res.json(transcodeStatus()));

app.post('/api/transcode', upload.single('video'), async (req, res) => {
  const input = req.file?.path;
  if (!input) return res.status(400).json({ error: 'No recording received.' });
  const output = `${input}.mp4`;
  try {
    await transcodeToMp4(input, output);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', 'attachment; filename="faceswaa-export.mp4"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(output, (err) => {
      if (err && !res.headersSent) res.status(500).json({ error: 'Could not send the exported video.' });
      cleanup(input, output);
    });
  } catch (err) {
    cleanup(input, output);
    res.status(err.status || 500).json({ error: err.message || 'Export failed.' });
  }
});

// Vendored MediaPipe WASM assets are large and immutable: cache aggressively.
app.use('/vendor', express.static(path.join(config.publicDir, 'vendor'), {
  maxAge: '30d',
  immutable: true,
}));
// App files revalidate on every load, so a redeploy takes effect immediately.
app.use(express.static(config.publicDir, { maxAge: 0, index: 'index.html' }));

app.get('*', (_req, res) => res.sendFile(path.join(config.publicDir, 'index.html')));

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `Recording is larger than ${Math.round(config.maxUploadBytes / 1048576)} MB.`
      : err.message;
    return res.status(400).json({ error: message });
  }
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Unexpected server error.' });
});

const server = app.listen(config.port, config.host, () => {
  console.log(`faceswaa listening on http://${config.host}:${config.port}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
