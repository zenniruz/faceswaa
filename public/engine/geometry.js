import { FACE_OVAL } from './mesh-data.js';

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a, b, t) => a + (b - a) * t;

/** Low-latency One-Euro style smoothing for a stream of 2D landmark arrays. */
export class LandmarkSmoother {
  constructor({ minCutoff = 1.2, beta = 0.035, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.state = new Map();
  }

  reset() {
    this.state.clear();
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * Math.max(cutoff, 0.001));
    return 1 / (1 + tau / Math.max(dt, 0.001));
  }

  smooth(landmarks, dt = 1 / 30) {
    if (!landmarks) return null;
    const out = new Array(landmarks.length);
    for (let i = 0; i < landmarks.length; i++) {
      const p = landmarks[i];
      const prev = this.state.get(i);
      if (!prev) {
        this.state.set(i, { x: p.x, y: p.y, dx: 0, dy: 0 });
        out[i] = { x: p.x, y: p.y, z: p.z || 0 };
        continue;
      }
      const rawDx = (p.x - prev.x) / dt;
      const rawDy = (p.y - prev.y) / dt;
      const aD = LandmarkSmoother.alpha(this.dCutoff, dt);
      const dx = prev.dx + aD * (rawDx - prev.dx);
      const dy = prev.dy + aD * (rawDy - prev.dy);
      const speed = Math.hypot(dx, dy);
      const a = LandmarkSmoother.alpha(this.minCutoff + this.beta * speed, dt);
      const x = prev.x + a * (p.x - prev.x);
      const y = prev.y + a * (p.y - prev.y);
      this.state.set(i, { x, y, dx, dy });
      out[i] = { x, y, z: p.z || 0 };
    }
    return out;
  }
}

const avg = (pts, indices, key = 'x') =>
  indices.reduce((sum, i) => sum + (pts[i]?.[key] || 0), 0) / indices.length;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Face geometry derived from 468 MediaPipe FaceMesh landmarks. */
export function faceMetrics(landmarks) {
  const leftEye = { x: avg(landmarks, [33, 133]), y: avg(landmarks, [33, 133], 'y') };
  const rightEye = { x: avg(landmarks, [362, 263]), y: avg(landmarks, [362, 263], 'y') };
  const eyeLineY = (leftEye.y + rightEye.y) / 2;
  const forehead = landmarks[10];
  const chin = landmarks[152];
  const faceHeight = Math.max(dist(forehead, chin), 0.01);
  const leftCheek = landmarks[234];
  const rightCheek = landmarks[454];
  const faceWidth = Math.max(dist(leftCheek, rightCheek), 0.01);
  const center = { x: (leftCheek.x + rightCheek.x) / 2, y: (forehead.y + chin.y) / 2 };

  const eyeOpen = (outer, inner, top, bottom) =>
    dist(landmarks[top], landmarks[bottom]) / Math.max(dist(landmarks[outer], landmarks[inner]), 0.001);
  const leftEAR = eyeOpen(33, 133, 159, 145);
  const rightEAR = eyeOpen(263, 362, 386, 374);
  const mouthOpen =
    dist(landmarks[13], landmarks[14]) / Math.max(dist(landmarks[61], landmarks[291]), 0.001);

  return {
    leftEye, rightEye, eyeLineY, faceHeight, faceWidth, center,
    leftEAR, rightEAR, ear: (leftEAR + rightEAR) / 2, mouthOpen,
  };
}

/**
 * Builds two concentric rings around the face oval: `mid` (fully opaque hair
 * edge) and `outer` (alpha 0). Expanding the upper half more than the lower
 * half brings the source avatar's hair along with the head motion.
 */
export function hairRings(landmarks, { hairCoverage = 0.75, feather = 0.55 } = {}) {
  const m = faceMetrics(landmarks);
  const oval = FACE_OVAL.map((i) => landmarks[i]);
  const mid = [];
  const outer = [];
  for (let i = 0; i < oval.length; i++) {
    const p = oval[i];
    const dx = p.x - m.center.x;
    const dy = p.y - m.center.y;
    const above = clamp((m.eyeLineY - p.y) / m.faceHeight, -0.5, 1.0);
    const horiz = clamp(Math.abs(dx) / (m.faceWidth / 2), 0, 1.4);
    const hairBoost = Math.max(0, above) * hairCoverage;
    const outerScale = 1 + 0.08 + 0.05 * horiz + 0.48 * hairBoost + (above < 0 ? -0.02 : 0);
    const midScale = 1 + (outerScale - 1) * (1 - 0.55 * feather);
    const liftY = -0.06 * hairBoost;
    outer.push({
      x: p.x + dx * (outerScale - 1),
      y: p.y + dy * (outerScale - 1) + liftY,
    });
    mid.push({
      x: p.x + dx * (midScale - 1),
      y: p.y + dy * (midScale - 1) + liftY * 0.3,
    });
  }
  return { oval, mid, outer, metrics: m };
}

/** Enlarges a landmark polygon about its centroid, for eye/lip patches. */
export function expandPolygon(points, factor = 1.4) {
  const cx = points.reduce((s, p) => s + p.x, 0) / points.length;
  const cy = points.reduce((s, p) => s + p.y, 0) / points.length;
  return points.map((p) => ({
    x: cx + (p.x - cx) * factor,
    y: cy + (p.y - cy) * factor,
  }));
}

export function mirrorLandmarks(landmarks) {
  return landmarks.map((p) => ({ x: 1 - p.x, y: p.y, z: p.z || 0 }));
}

/**
 * Skin-colour gain (driver / source) sampled from cheek patches on small
 * downscaled canvases (one getImageData per frame, no full-res readback).
 */
export function skinColorGain(sourceLandmarks, driverLandmarks, sourceCanvas, driverCanvas) {
  const cheeks = [116, 117, 118, 119, 345, 346, 347, 348];
  const sampleMean = (landmarks, canvas) => {
    const { width, height } = canvas;
    if (!width || !height) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    let data;
    try { data = ctx.getImageData(0, 0, width, height).data; } catch { return null; }
    const sums = [0, 0, 0];
    let count = 0;
    for (const idx of cheeks) {
      const p = landmarks[idx];
      if (!p) continue;
      const x = clamp(Math.round(p.x * width), 0, width - 1);
      const y = clamp(Math.round(p.y * height), 0, height - 1);
      const off = (y * width + x) * 4;
      sums[0] += data[off]; sums[1] += data[off + 1]; sums[2] += data[off + 2];
      count++;
    }
    return count ? sums.map((s) => s / count / 255) : null;
  };
  const a = sampleMean(sourceLandmarks, sourceCanvas);
  const b = sampleMean(driverLandmarks, driverCanvas);
  if (!a || !b) return [1, 1, 1];
  return [0, 1, 2].map((c) => clamp((b[c] + 0.05) / (a[c] + 0.05), 0.72, 1.38));
}
