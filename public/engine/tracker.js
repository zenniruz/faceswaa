import { LandmarkSmoother, mirrorLandmarks } from './geometry.js';

let scriptPromise = null;
let initQueue = Promise.resolve(); // MediaPipe instances must not start at the same time

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out ${what}. Reload the page; if it repeats, the device may not support the face model.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function loadFaceMeshScript() {
  if (window.FaceMesh) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/face_mesh/face_mesh.js';
    script.async = true;
    script.onload = () => (window.FaceMesh ? resolve() : reject(new Error('FaceMesh failed to initialise')));
    script.onerror = () => reject(new Error('Could not load the local face-tracking runtime'));
    document.head.appendChild(script);
  });
  return scriptPromise;
}

/**
 * Thin async wrapper around a single MediaPipe FaceMesh WASM instance.
 * One instance per video stream (avatar + driver), so detections never collide.
 */
export class FaceTracker {
  constructor({ smoothing = 0.55, mirror = false } = {}) {
    this.mesh = null;
    this.ready = false;
    this.busy = false;
    this.pending = null;
    this.latest = null;
    this.smoother = new LandmarkSmoother();
    this.setSmoothing(smoothing);
    this.mirror = mirror;
    this.lastTime = performance.now();
    this.missingFrames = 0;
  }

  setSmoothing(value) {
    const s = Math.max(0, Math.min(1, value));
    // Higher smoothing => lower cutoff (more inertial filtering).
    this.smoother.minCutoff = 5.0 - 4.2 * s;
    this.smoother.beta = 0.08 - 0.065 * s;
  }

  setMirror(enabled) {
    this.mirror = Boolean(enabled);
  }

  init(options) {
    const run = initQueue.then(() => this.load(options));
    initQueue = run.catch(() => {});
    return run;
  }

  async load({ refine = false, maxFaces = 1, onStep = () => {} } = {}) {
    onStep('loading face tracker script');
    await withTimeout(loadFaceMeshScript(), 60000, 'loading the face tracker script');
    onStep('starting face model (this can take a moment)');
    this.mesh = new window.FaceMesh({
      locateFile: (file) => `/vendor/face_mesh/${file}`,
    });
    this.mesh.setOptions({
      maxNumFaces: maxFaces,
      refineLandmarks: refine,
      minDetectionConfidence: 0.45,
      minTrackingConfidence: 0.45,
      selfieMode: false,
    });
    this.mesh.onResults((results) => {
      const raw = results.multiFaceLandmarks?.[0] || null;
      this.latest = raw;
      if (this.pending) {
        const resolve = this.pending;
        this.pending = null;
        resolve(raw);
      }
    });
    await withTimeout(this.mesh.initialize(), 120000, 'starting the face model');
    this.ready = true;
    onStep('face model ready');
    return this;
  }

  async detect(image) {
    if (!this.ready) return null;
    if (!image || (image.readyState !== undefined && image.readyState < 2)) return null;
    if (this.busy) return this.smoothed();
    this.busy = true;
    try {
      const raw = await new Promise((resolve) => {
        this.pending = resolve;
        // Never leave the tracker stuck if a frame finishes without a result.
        const done = () => {
          if (this.pending !== resolve) return;
          this.pending = null;
          resolve(null);
        };
        this.mesh.send({ image }).then(done, done);
      });
      const now = performance.now();
      const dt = Math.min(Math.max((now - this.lastTime) / 1000, 0.008), 0.25);
      this.lastTime = now;
      if (raw) {
        this.missingFrames = 0;
        const oriented = this.mirror ? mirrorLandmarks(raw) : raw;
        this.smoother.smooth(oriented, dt);
      } else {
        this.missingFrames++;
        if (this.missingFrames > 8) this.smoother.reset();
      }
      return this.smoothed();
    } finally {
      this.busy = false;
    }
  }

  smoothed() {
    if (!this.smoother.state.size) return null;
    const out = new Array(this.smoother.state.size);
    for (const [i, s] of this.smoother.state) out[i] = { x: s.x, y: s.y, z: 0 };
    return out;
  }

  close() {
    if (this.pending) { this.pending(null); this.pending = null; }
    return this.mesh?.close?.() ?? Promise.resolve();
  }
}
