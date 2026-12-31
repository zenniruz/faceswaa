import { FacePipeline, DEFAULT_PARAMS, recommendedResolution } from './engine/pipeline.js';

const $ = (id) => document.getElementById(id);
const app = document.querySelector('.app');
const statusBadge = $('engine-status');
const stage = $('stage');

let pipeline = null; // created in main() so a failure cannot stop the buttons from working

function showError(message) {
  let bar = document.getElementById('error-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'error-bar';
    bar.setAttribute('role', 'alert');
    bar.style.cssText = 'position:fixed;left:8px;right:8px;top:8px;z-index:9999;background:#7f1d1d;color:#fff;padding:12px 14px;border-radius:10px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4)';
    bar.addEventListener('click', () => bar.remove());
    document.body.appendChild(bar);
  }
  bar.textContent = `${message} (tap to dismiss)`;
}
window.addEventListener('error', (e) => showError(`Something went wrong: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => showError(`Something went wrong: ${e.reason?.message || e.reason}`));

const state = {
  avatarUrl: null,
  motionUrl: null,
  cameraStream: null,
  cameraVideo: null,
  facing: 'user',
  recorder: null,
  recordedChunks: [],
  recordedBlob: null,
  recordedExt: 'webm',
  recordStarted: 0,
  recordTimer: null,
  motionMode: 'live',
  renderedStatus: '',
  pipelineDetail: '',
};

function toast(message, ms = 3600) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function setInline(el, text, kind = '') {
  el.textContent = text;
  el.className = `inline-status ${kind}`;
}

function setTab(tab) {
  app.dataset.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
}

function pickMimeType() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  return candidates.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ---------- Sources ----------

async function loadAvatar(fileOrUrl, { isDemo = false, label = '' } = {}) {
  const url = typeof fileOrUrl === 'string' ? fileOrUrl : URL.createObjectURL(fileOrUrl);
  const isVideo = typeof fileOrUrl !== 'string' && fileOrUrl.type.startsWith('video/');
  const el = isVideo ? $('avatar-video') : $('avatar-preview');
  $('avatar-preview').classList.toggle('hidden', isVideo);
  $('avatar-video').classList.toggle('hidden', !isVideo);
  $('avatar-preview-wrap').classList.remove('hidden');
  $('avatar-empty').classList.add('hidden');
  $('avatar-tag').textContent = isVideo ? 'VIDEO' : 'IMAGE';
  $('btn-clear-avatar').classList.remove('hidden');

  try {
    await new Promise((resolve, reject) => {
      // Images fire `load`; videos fire `loadedmetadata`. Listen for both.
      el.onload = resolve;
      el.onloadedmetadata = resolve;
      el.onerror = () => reject(new Error('Could not read this file.'));
      el.src = url;
      if (isVideo) el.load();
    });
    if (isVideo) await el.play();
  } catch (err) {
    if (typeof fileOrUrl !== 'string') URL.revokeObjectURL(url);
    setInline($('avatar-status'), err.message, 'err');
    toast(err.message);
    return;
  }

  if (state.avatarUrl && state.avatarUrl.startsWith('blob:')) URL.revokeObjectURL(state.avatarUrl);
  state.avatarUrl = url;
  $('avatar-meta').textContent = label || (isDemo ? 'Demo portrait · replace with your own' : (fileOrUrl.name || 'Avatar'));
  setInline($('avatar-status'), 'Aligning face…', '');
  await pipeline.setSource(el, { isVideo });
  const ok = Boolean(pipeline.sourceLandmarks);
  setInline($('avatar-status'), ok ? '✓ Face & hair detected' : '⚠ No face detected — try a clearer frontal shot', ok ? 'ok' : 'warn');
}

function clearAvatar() {
  if (state.avatarUrl?.startsWith('blob:')) URL.revokeObjectURL(state.avatarUrl);
  state.avatarUrl = null;
  pipeline.source = null;
  pipeline.sourceLandmarks = null;
  $('avatar-preview-wrap').classList.add('hidden');
  $('avatar-empty').classList.remove('hidden');
  $('avatar-preview').removeAttribute('src');
  $('avatar-video').removeAttribute('src');
  $('avatar-meta').textContent = '';
  $('btn-clear-avatar').classList.add('hidden');
  setInline($('avatar-status'), '');
}

async function handleAvatarFile(file) {
  if (!file) return;
  if (!/^(image|video)\//.test(file.type)) return toast('Please choose an image or video file.');
  if (file.size > 80 * 1024 * 1024) return toast('Avatar file must be under 80 MB.');
  await loadAvatar(file, { label: `${file.name} · ${(file.size / 1048576).toFixed(1)} MB` });
}

const HTTP_MESSAGE = 'Camera is blocked because this page is not secure. Open the https:// address printed by the installer (not http:// or a bare IP address).';

function cameraErrorMessage(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera permission was refused. Tap the lock icon next to the address, allow Camera, then reload.';
    case 'NotFoundError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is busy. Close other apps or tabs using it, then try again.';
    default:
      return `Camera error: ${err?.message || err}`;
  }
}

/** Keeps the camera's own shape (no stretching), longest side 640px. */
function fitStage(video) {
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const scale = 640 / Math.max(vw, vh);
  pipeline?.resize(Math.round(vw * scale / 2) * 2, Math.round(vh * scale / 2) * 2);
  return { vw, vh };
}

let cameraStarting = false;

async function startCamera() {
  if (cameraStarting) return;
  cameraStarting = true;
  try {
    await openCamera();
  } catch (err) {
    stopCamera();
    const msg = cameraErrorMessage(err);
    setInline($('camera-status'), msg, 'err');
    showError(msg);
  } finally {
    cameraStarting = false;
  }
}

async function openCamera() {
  if (!window.isSecureContext) throw new Error(HTTP_MESSAGE);
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser cannot use the camera. Open the page in Chrome or Safari, not inside WhatsApp, Instagram or TikTok.');
  }
  stopMotionVideo();
  // Release the current camera first: many phones cannot open two at once.
  state.cameraStream?.getTracks().forEach((t) => t.stop());
  state.cameraStream = null;

  const constraints = {
    video: { facingMode: state.facing, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: true,
  };
  setInline($('camera-status'), 'Requesting camera access…');
  try {
    state.cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch {
    state.cameraStream = await navigator.mediaDevices.getUserMedia({ ...constraints, audio: false });
    toast('Microphone unavailable. Video will record without sound.');
  }
  if (!state.cameraVideo) {
    const v = document.createElement('video');
    v.autoplay = true; v.muted = true; v.playsInline = true;
    v.setAttribute('playsinline', '');
    // iPhone Safari may not deliver frames from a video that is not on the page.
    v.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none';
    document.body.appendChild(v);
    state.cameraVideo = v;
  }
  state.cameraVideo.srcObject = state.cameraStream;
  await state.cameraVideo.play();
  const { vw, vh } = fitStage(state.cameraVideo);
  pipeline?.setDriver(state.cameraVideo);
  // Rear camera is not mirrored by default.
  if (state.facing === 'environment') setMirror(false);
  setInline($('camera-status'), `✓ Camera live (${vw}×${vh}) · ${state.cameraStream.getAudioTracks().length ? 'mic on' : 'no mic'}`, 'ok');
  $('btn-start').textContent = 'Camera on';
  $('btn-camera').classList.remove('hidden');
  $('stage-placeholder').classList.add('hidden');
  if (window.innerWidth < 760) setTab('stage');
}

function stopCamera() {
  state.cameraStream?.getTracks().forEach((t) => t.stop());
  state.cameraStream = null;
  if (state.cameraVideo) state.cameraVideo.srcObject = null;
  $('btn-camera').classList.add('hidden');
  $('btn-start').textContent = 'Enable camera';
  setInline($('camera-status'), 'Camera off.');
}

function stopMotionVideo() {
  const v = $('motion-player');
  v.pause();
  v.removeAttribute('src');
  v.load();
  if (state.motionUrl?.startsWith('blob:')) URL.revokeObjectURL(state.motionUrl);
  state.motionUrl = null;
  $('video-preview-wrap').classList.add('hidden');
  $('video-empty').classList.remove('hidden');
  $('btn-clear-motion').classList.add('hidden');
  $('motion-video-meta').textContent = '';
}

async function handleMotionVideo(file) {
  if (!file) return;
  if (!file.type.startsWith('video/')) return toast('Please choose a video file.');
  if (file.size > 80 * 1024 * 1024) return toast('Motion video must be under 80 MB.');
  stopCamera();
  const url = URL.createObjectURL(file);
  const v = $('motion-player');
  await new Promise((resolve, reject) => {
    v.onloadedmetadata = resolve;
    v.onerror = () => reject(new Error('Could not read this video.'));
    v.src = url;
    v.load();
  });
  state.motionUrl = url;
  $('video-preview-wrap').classList.remove('hidden');
  $('video-empty').classList.add('hidden');
  $('btn-clear-motion').classList.remove('hidden');
  $('motion-video-meta').textContent = `${file.name} · ${(file.size / 1048576).toFixed(1)} MB`;
  fitStage(v);
  pipeline.setDriver(v);
  await v.play();
  $('stage-placeholder').classList.add('hidden');
  toast('Avatar is now performing on your uploaded video.');
  if (window.innerWidth < 760) setTab('stage');
}

function setMotionMode(mode) {
  state.motionMode = mode;
  document.querySelectorAll('[data-motion]').forEach((b) => b.classList.toggle('active', b.dataset.motion === mode));
  $('motion-live-panel').classList.toggle('hidden', mode !== 'live');
  $('motion-video-panel').classList.toggle('hidden', mode !== 'video');
  if (mode === 'live') stopMotionVideo();
  else stopCamera();
}

// ---------- Recording ----------

function toggleRecord() {
  if (state.recorder?.state === 'recording') return stopRecord();
  if (pipeline.status !== 'live') return toast('Wait until the avatar blend is live before recording.');

  const videoStream = pipeline.output.captureStream(30);
  const combined = new MediaStream(videoStream.getVideoTracks());
  if (state.motionMode === 'live' && state.cameraStream) {
    for (const track of state.cameraStream.getAudioTracks()) combined.addTrack(track);
  }
  const mimeType = pickMimeType();
  try {
    state.recorder = new MediaRecorder(combined, mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined);
  } catch (err) {
    return toast(`Recording unsupported on this browser: ${err.message}`);
  }
  state.recordedExt = mimeType.includes('mp4') ? 'mp4' : 'webm';
  state.recordedChunks = [];
  state.recorder.ondataavailable = (e) => { if (e.data.size) state.recordedChunks.push(e.data); };
  state.recorder.onstop = () => {
    state.recordedBlob = new Blob(state.recordedChunks, { type: mimeType || 'video/webm' });
    $('btn-record').classList.remove('recording');
    $('rec-label').textContent = 'Record video';
    $('btn-download').disabled = false;
    $('btn-mp4').disabled = state.recordedExt !== 'webm';
    setInline($('download-status'), `${(state.recordedBlob.size / 1048576).toFixed(1)} MB ready`, 'ok');
    document.querySelector('.record-bar').classList.add('has-recording');
    if (state.recordTimer) clearInterval(state.recordTimer);
  };
  state.recorder.start(250);
  state.recordStarted = Date.now();
  $('btn-record').classList.add('recording');
  $('rec-label').textContent = 'Stop recording';
  $('btn-download').disabled = true;
  $('btn-mp4').disabled = true;
  setInline($('download-status'), 'Recording…');
  state.recordTimer = setInterval(() => {
    const s = Math.floor((Date.now() - state.recordStarted) / 1000);
    $('rec-time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    if (s >= 180) { toast('Reached the 3-minute safety limit — stopping.'); stopRecord(); }
  }, 500);
}

function stopRecord() {
  if (state.recorder?.state === 'recording') state.recorder.stop();
}

async function exportMp4() {
  if (!state.recordedBlob) return;
  $('btn-mp4').disabled = true;
  setInline($('download-status'), 'Converting to MP4 on server…');
  try {
    const form = new FormData();
    form.append('video', state.recordedBlob, `capture.${state.recordedExt}`);
    const res = await fetch('/api/transcode', { method: 'POST', body: form });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Server returned ${res.status}`);
    }
    const blob = await res.blob();
    downloadBlob(blob, `faceswaa-${stamp()}.mp4`);
    setInline($('download-status'), 'MP4 downloaded', 'ok');
  } catch (err) {
    setInline($('download-status'), err.message, 'err');
    toast(`MP4 export failed: ${err.message}`);
  } finally {
    $('btn-mp4').disabled = false;
  }
}

// ---------- Controls ----------

function setMirror(enabled) {
  $('mirror').checked = enabled;
  pipeline?.setParams({ mirror: enabled });
  saveSettings();
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('faceswaa-settings') || '{}');
    for (const key of Object.keys(DEFAULT_PARAMS)) {
      const input = $(key);
      if (!input) continue;
      const val = saved[key] ?? DEFAULT_PARAMS[key];
      if (input.type === 'checkbox') input.checked = Boolean(val);
      else input.value = val;
      applyControl(key, val, false);
    }
  } catch { /* first run */ }
}

function saveSettings() {
  const data = {};
  for (const key of Object.keys(DEFAULT_PARAMS)) {
    const input = $(key);
    if (input) data[key] = input.type === 'checkbox' ? input.checked : Number(input.value);
  }
  try { localStorage.setItem('faceswaa-settings', JSON.stringify(data)); } catch { /* ignore */ }
}

function applyControl(key, value, persist = true) {
  const out = $(`out-${key}`);
  if (out) out.textContent = `${Math.round(Number(value) * 100)}%`;
  pipeline?.setParams({ [key]: value });
  if (persist) saveSettings();
}

function wireDropzone(zone, input, handler) {
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { handler(input.files?.[0]); input.value = ''; });
  for (const ev of ['dragenter', 'dragover']) {
    zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('dragover'); });
  }
  zone.addEventListener('drop', (e) => handler(e.dataTransfer?.files?.[0]));
}

function wireEvents() {
  wireDropzone($('avatar-drop'), $('avatar-input'), handleAvatarFile);
  wireDropzone($('video-drop'), $('video-input'), handleMotionVideo);
  $('btn-demo').addEventListener('click', () => loadAvatar('/assets/demo-avatar.jpg', { isDemo: true }));
  $('btn-clear-avatar').addEventListener('click', clearAvatar);
  $('btn-clear-motion').addEventListener('click', () => { stopMotionVideo(); pipeline.setDriver(null); });

  document.querySelectorAll('[data-motion]').forEach((b) => b.addEventListener('click', () => setMotionMode(b.dataset.motion)));
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('btn-start').addEventListener('click', () => {
    if (state.cameraStream) stopCamera();
    else startCamera();
  });
  $('btn-camera').addEventListener('click', () => {
    state.facing = state.facing === 'user' ? 'environment' : 'user';
    startCamera();
  });

  for (const key of Object.keys(DEFAULT_PARAMS)) {
    const el = $(key);
    if (!el) continue;
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () =>
      applyControl(key, el.type === 'checkbox' ? el.checked : Number(el.value)));
  }
  $('btn-reset').addEventListener('click', () => {
    for (const [key, val] of Object.entries(DEFAULT_PARAMS)) {
      const el = $(key);
      if (!el) continue;
      if (el.type === 'checkbox') el.checked = val;
      else el.value = val;
      applyControl(key, val, false);
    }
    saveSettings();
    toast('Reset to recommended blend settings.');
  });

  $('btn-record').addEventListener('click', toggleRecord);
  $('btn-download').addEventListener('click', () => {
    if (state.recordedBlob) downloadBlob(state.recordedBlob, `faceswaa-${stamp()}.${state.recordedExt}`);
  });
  $('btn-mp4').addEventListener('click', exportMp4);

  $('btn-snapshot').addEventListener('click', () => {
    stage.toBlob((blob) => {
      if (blob) downloadBlob(blob, `faceswaa-frame-${stamp()}.png`);
    }, 'image/png');
  });
  $('btn-fullscreen').addEventListener('click', () => {
    const frame = $('stage-frame');
    if (document.fullscreenElement) document.exitFullscreen();
    else frame.requestFullscreen?.().catch(() => toast('Fullscreen is not available here.'));
  });

  window.addEventListener('beforeunload', () => {
    stopCamera();
    stopMotionVideo();
    if (state.avatarUrl?.startsWith('blob:')) URL.revokeObjectURL(state.avatarUrl);
  });
}

function updateStatusUI() {
  const s = pipeline.status;
  if (s !== state.renderedStatus) {
    state.renderedStatus = s;
    const labels = {
      idle: 'Engine idle',
      ready: 'Engine ready',
      live: '● Live blend',
      'waiting-source': 'Upload an avatar',
      'waiting-face': 'Center your face in frame',
      'waiting-source-face': 'No face in avatar',
      'source-no-face': 'No face in avatar',
      error: 'Engine error',
    };
    statusBadge.textContent = labels[s] || s;
    statusBadge.classList.toggle('live', s === 'live');
    statusBadge.classList.toggle('warn', s.startsWith('waiting') || s === 'source-no-face');
    const stageLabels = {
      live: 'Blend live · record when ready',
      'waiting-face': 'Center your face in the frame…',
      'waiting-source': 'Choose an avatar look to begin',
      'waiting-source-face': 'Try a sharper, frontal avatar photo/video',
      'source-no-face': 'No face found in the avatar — try another',
    };
    setInline($('stage-status'), stageLabels[s] || 'Waiting for sources…', s === 'live' ? 'ok' : '');
  }
  $('fps').textContent = `${pipeline.fps || '--'} fps`;
  // While recording, the button is the Stop button, so it must stay enabled.
  $('btn-record').disabled = state.recorder?.state !== 'recording' && s !== 'live';
}

async function main() {
  document.body.dataset.app = '1';  // tells the page-level watchdog the script ran
  setTab('avatar');
  wireEvents();      // buttons work even if the face engine fails to start
  loadSettings();
  if (!window.isSecureContext) {
    setInline($('camera-status'), HTTP_MESSAGE, 'err');
    showError(HTTP_MESSAGE);
  }
  try {
    pipeline = new FacePipeline({ outputCanvas: stage, ...recommendedResolution() });
    $('renderer-mode').textContent = `Engine: ${pipeline.renderer.mode === 'webgl2' ? 'WebGL2' : 'Canvas2D'}`;
    pipeline.start(); // camera preview works even before the face engine is ready
    await pipeline.init({ onStep: (step) => { statusBadge.textContent = `Engine: ${step}…`; } });
    document.body.dataset.ready = '1';
    statusBadge.textContent = 'Engine ready';
    pipeline.onStatus = (status, detail) => {
      state.pipelineDetail = detail;
    };
    setInterval(updateStatusUI, 400);
    if (!state.avatarUrl) {
      await loadAvatar('/assets/demo-avatar.jpg', { isDemo: true });
      toast('Demo portrait loaded. Upload your own avatar or hit Enable camera.');
    }
  } catch (err) {
    statusBadge.textContent = 'Engine failed';
    statusBadge.classList.add('warn');
    showError(`Face engine could not start: ${err.message}. Try a newer browser, or the Safari/Chrome app on this phone.`);
    console.error(err);
  }
}

main();
