import { FaceTracker } from './tracker.js';
import { FaceRenderer } from './renderer.js';
import { buildWarpMesh } from './mesh-builder.js';
import {
  clamp, faceMetrics, expandPolygon, skinColorGain,
} from './geometry.js';
import { FACE_OVAL, LEFT_EYE, RIGHT_EYE, LIPS_OUTER } from './mesh-data.js';

const LEFT_EYE_RING = [33, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7];
const RIGHT_EYE_RING = [362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382];

export const DEFAULT_PARAMS = {
  hairCoverage: 0.75,
  feather: 0.55,
  smoothing: 0.55,
  relight: 0.55,
  colorMatch: 0.5,
  detail: 0.06,
  opacity: 1,
  blurRadius: 0.022,
  mirror: true,
  blinkSync: 0.85,
  mouthSync: 0.75,
  showGuide: false,
};

/**
 * Frame-by-frame compositor: avatar look + driver motion -> outputCanvas.
 * All tracking and rendering happens in the browser; no frames leave the device
 * unless the user explicitly records or exports.
 */
export class FacePipeline {
  constructor({ outputCanvas, width = 640, height = 480 }) {
    this.output = outputCanvas;
    this.output.width = width;
    this.output.height = height;
    this.width = width;
    this.height = height;
    this.params = { ...DEFAULT_PARAMS };

    this.renderer = new FaceRenderer(makeCanvas(width, height));
    this.outCtx = this.output.getContext('2d');

    this.srcScratch = makeCanvas(width, height);
    this.dstScratch = makeCanvas(width, height);
    this.srcSample = makeCanvas(128, 128);
    this.dstSample = makeCanvas(128, 128);
    this.patchCanvas = makeCanvas(width, height);

    this.driverTracker = new FaceTracker({ smoothing: this.params.smoothing, mirror: this.params.mirror });
    this.sourceTracker = null;
    this.sourceLandmarks = null;
    this.driverLandmarks = null;
    this.source = null;       // HTMLImageElement | HTMLVideoElement
    this.driver = null;       // HTMLVideoElement | HTMLCanvasElement
    this.colorGain = [1, 1, 1];

    this.running = false;
    this.raf = 0;
    this.lastDetect = 0;
    this.lastSourceDetect = 0;
    this.lastColor = 0;
    this.lastTick = performance.now();
    this.fps = 0;
    this.frames = 0;
    this.fpsAt = performance.now();
    this.onStatus = () => {};
    this.status = 'idle';
    this.detectInterval = isMobile() ? 85 : 45;
  }

  async init({ onStep = () => {} } = {}) {
    await this.driverTracker.init({ refine: false, onStep });
    this.setStatus('ready');
    return this;
  }

  setStatus(status, detail = '') {
    this.status = status;
    this.onStatus(status, detail);
  }

  setParams(patch) {
    Object.assign(this.params, patch);
    this.driverTracker.setSmoothing(this.params.smoothing);
    this.driverTracker.setMirror(this.params.mirror);
    if (this.sourceTracker) this.sourceTracker.setMirror(false);
  }

  async setSource(element, { isVideo = false } = {}) {
    this.source = element;
    this.sourceLandmarks = null;
    if (this.sourceTracker) {
      await this.sourceTracker.close();
      this.sourceTracker = null;
    }
    if (!element) return;
    this.sourceTracker = new FaceTracker({ smoothing: this.params.smoothing, mirror: false });
    await this.sourceTracker.init({ refine: false });
    if (!isVideo) {
      this.sourceLandmarks = await this.sourceTracker.detect(element);
      if (!this.sourceLandmarks) this.setStatus('source-no-face', 'No face found in the avatar image.');
    }
  }

  setDriver(element) {
    this.driver = element;
    this.driverLandmarks = null;
    this.driverTracker.smoother.reset();
  }

  resize(width, height) {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.output.width = width;
    this.output.height = height;
    this.renderer.resize(width, height);
    for (const c of [this.srcScratch, this.dstScratch, this.patchCanvas]) {
      c.width = width; c.height = height;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTick = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      this.tick(now).catch((err) => this.setStatus('error', err.message));
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  async close() {
    this.stop();
    await this.driverTracker.close();
    if (this.sourceTracker) await this.sourceTracker.close();
  }

  async tick(now) {
    const dt = Math.min(Math.max((now - this.lastTick) / 1000, 0.008), 0.25);
    this.lastTick = now;
    this.frames++;
    if (now - this.fpsAt >= 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsAt));
      this.frames = 0;
      this.fpsAt = now;
    }

    const driver = this.driver;
    if (!driver || !isReady(driver)) {
      this.outCtx.fillStyle = '#0d1017';
      this.outCtx.fillRect(0, 0, this.width, this.height);
      return;
    }

    const W = this.width, H = this.height;
    const dctx = this.dstScratch.getContext('2d');
    dctx.save();
    if (this.params.mirror) {
      dctx.translate(W, 0);
      dctx.scale(-1, 1);
    }
    dctx.drawImage(driver, 0, 0, W, H);
    dctx.restore();

    // Show the plain camera while the face model is loading (or if it failed).
    if (!this.driverTracker.ready) {
      this.outCtx.drawImage(this.dstScratch, 0, 0);
      return;
    }

    // Throttle ML inference; smoothing keeps the warp fluid between detections.
    if (now - this.lastDetect >= this.detectInterval) {
      this.lastDetect = now;
      this.driverLandmarks = await this.driverTracker.detect(driver);
    }
    if (this.source && this.sourceTracker && isReady(this.source)) {
      const sctx = this.srcScratch.getContext('2d');
      sctx.drawImage(this.source, 0, 0, W, H);
      const interval = this.source.tagName === 'VIDEO' ? 120 : Infinity;
      if (now - this.lastSourceDetect >= interval) {
        this.lastSourceDetect = now;
        const lm = await this.sourceTracker.detect(this.source);
        if (lm) this.sourceLandmarks = lm;
      }
    }

    const s = this.sourceLandmarks;
    const d = this.driverLandmarks;
    if (!s || !d) {
      this.outCtx.drawImage(this.dstScratch, 0, 0);
      if (!this.source) this.setStatus('waiting-source');
      else if (!d) this.setStatus('waiting-face', 'Center your face in the camera.');
      else this.setStatus('waiting-source-face', 'No face found in the avatar.');
      return;
    }

    if (now - this.lastColor >= 220) {
      this.lastColor = now;
      this.srcSample.getContext('2d').drawImage(this.srcScratch, 0, 0, 128, 128);
      this.dstSample.getContext('2d').drawImage(this.dstScratch, 0, 0, 128, 128);
      const target = skinColorGain(s, d, this.srcSample, this.dstSample);
      this.colorGain = this.colorGain.map((v, i) => v * 0.6 + target[i] * 0.4);
    }

    const params = { ...this.params, colorGain: this.colorGain };
    const mesh = buildWarpMesh(s, d, this.params);
    this.renderer.render({
      sourceFrame: this.srcScratch,
      driverFrame: this.dstScratch,
      mesh,
      params,
    });
    this.outCtx.drawImage(this.renderer.canvas, 0, 0);

    this.applyBlinkAndMouth(s, d, params);
    if (this.params.showGuide) this.drawGuide(d);
    this.setStatus('live');
  }

  applyBlinkAndMouth(sourceLm, driverLm, params) {
    const sm = faceMetrics(sourceLm);
    const dm = faceMetrics(driverLm);
    const polygons = [];
    let strength = 0;

    const blinkRatio = dm.ear / Math.max(sm.ear, 0.06);
    if (blinkRatio < 0.68 && params.blinkSync > 0) {
      const a = clamp((0.68 - blinkRatio) / 0.48, 0, 1) * params.blinkSync;
      if (a > 0.02) {
        strength = Math.max(strength, a);
        polygons.push(expandPolygon(LEFT_EYE_RING.map((i) => driverLm[i]), 1.25));
        polygons.push(expandPolygon(RIGHT_EYE_RING.map((i) => driverLm[i]), 1.25));
      }
    }

    const mouthDelta = dm.mouthOpen - sm.mouthOpen;
    if (mouthDelta > 0.06 && params.mouthSync > 0) {
      const a = clamp(mouthDelta / 0.24, 0, 0.9) * params.mouthSync;
      if (a > 0.02) {
        strength = Math.max(strength, a);
        polygons.push(expandPolygon(LIPS_OUTER.map((i) => driverLm[i]), 1.08));
      }
    }

    if (!polygons.length) return;
    const pctx = this.patchCanvas.getContext('2d');
    const W = this.width, H = this.height;
    pctx.clearRect(0, 0, W, H);
    pctx.drawImage(this.dstScratch, 0, 0);
    pctx.save();
    pctx.globalCompositeOperation = 'destination-in';
    pctx.filter = `blur(${Math.max(2, Math.round(W * 0.008))}px)`;
    pctx.fillStyle = '#fff';
    for (const poly of polygons) {
      pctx.beginPath();
      poly.forEach((p, i) => (i ? pctx.lineTo(p.x * W, p.y * H) : pctx.moveTo(p.x * W, p.y * H)));
      pctx.closePath();
      pctx.fill();
    }
    pctx.restore();
    this.outCtx.save();
    this.outCtx.globalAlpha = strength;
    this.outCtx.drawImage(this.patchCanvas, 0, 0);
    this.outCtx.restore();
  }

  drawGuide(landmarks) {
    const ctx = this.outCtx;
    const W = this.width, H = this.height;
    ctx.save();
    ctx.strokeStyle = 'rgba(53, 226, 191, 0.85)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    FACE_OVAL.forEach((idx, i) => {
      const p = landmarks[idx];
      if (!p) return;
      if (i === 0) ctx.moveTo(p.x * W, p.y * H);
      else ctx.lineTo(p.x * W, p.y * H);
    });
    ctx.closePath();
    ctx.stroke();
    ctx.fillStyle = 'rgba(255, 214, 102, 0.9)';
    for (const idx of [...LEFT_EYE, ...RIGHT_EYE]) {
      const p = landmarks[idx];
      if (p) ctx.fillRect(p.x * W - 1, p.y * H - 1, 2, 2);
    }
    ctx.restore();
  }
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function isReady(el) {
  if (el.tagName === 'VIDEO') return el.readyState >= 2 && el.videoWidth > 0;
  if (el.tagName === 'IMAGE') return el.complete && el.naturalWidth > 0;
  return true;
}

export function isMobile() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '') ||
    (navigator.maxTouchPoints > 1 && window.innerWidth < 900);
}

export function recommendedResolution() {
  return isMobile() ? { width: 480, height: 640 } : { width: 640, height: 480 };
}
