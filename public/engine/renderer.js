import { triangleAffine } from './mesh-builder.js';

const BG_VS = `#version 300 es
in vec2 aPos;
out vec2 vUV;
void main() {
  vUV = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const BG_FS = `#version 300 es
precision mediump float;
uniform sampler2D uTarget;
in vec2 vUV;
out vec4 outColor;
void main() { outColor = vec4(texture(uTarget, vUV).rgb, 1.0); }`;

const WARP_VS = `#version 300 es
in vec2 aDst;
in vec2 aSrc;
in float aMask;
out vec2 vDst;
out vec2 vSrc;
out float vMask;
void main() {
  vDst = aDst;
  vSrc = aSrc;
  vMask = aMask;
  gl_Position = vec4(aDst.x * 2.0 - 1.0, 1.0 - aDst.y * 2.0, 0.0, 1.0);
}`;

const WARP_FS = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform sampler2D uTarget;
uniform vec3 uColorGain;
uniform float uRelight;
uniform float uColorMatch;
uniform float uDetail;
uniform float uOpacity;
uniform float uBlurRadius;
in vec2 vDst;
in vec2 vSrc;
in float vMask;
out vec4 outColor;

void main() {
  vec3 S = texture(uSource, vSrc).rgb;
  vec3 D = texture(uTarget, vDst).rgb;
  const vec3 LUMA = vec3(0.299, 0.587, 0.114);
  float Ld = dot(D, LUMA);
  // Local average luminance of the driver -> relighting without a separate blur pass.
  float Lm = 0.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.78539816;
    vec2 off = vec2(cos(a), sin(a)) * uBlurRadius;
    Lm += dot(texture(uTarget, clamp(vDst + off, vec2(0.001), vec2(0.999))).rgb, LUMA);
  }
  Lm *= 0.125;
  float gain = clamp((Ld + 0.09) / (Lm + 0.09), 0.68, 1.42);
  S *= mix(1.0, gain, uRelight);
  S *= mix(vec3(1.0), uColorGain, uColorMatch);
  S += (Ld - Lm) * uDetail;
  float alpha = smoothstep(0.0, 1.0, vMask) * uOpacity;
  outColor = vec4(clamp(mix(D, S, alpha), 0.0, 1.0), 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  const v = compile(gl, gl.VERTEX_SHADER, vs);
  const f = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`Program link failed: ${gl.getProgramInfoLog(p)}`);
  }
  return p;
}

function makeTexture(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

/**
 * GPU triangle-mesh face/hair warp with feathered compositing, local relighting
 * and skin-tone matching. Falls back to Canvas2D when WebGL2 is unavailable.
 */
export class FaceRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = null;
    this.ctx = null;
    this.mode = 'canvas2d';
    let gotGL = false;
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        preserveDrawingBuffer: true, powerPreference: 'high-performance',
      });
      if (gl) {
        gotGL = true;
        this.gl = gl;
        this.mode = 'webgl2';
        this.initGL();
      }
    } catch {
      this.gl = null;
    }
    if (!this.gl) {
      this.mode = 'canvas2d';
      if (gotGL) {
        // A canvas that already holds a WebGL context cannot give out a 2D context,
        // so the fallback draws to a fresh canvas. The pipeline reads renderer.canvas.
        this.canvas = document.createElement('canvas');
        this.canvas.width = canvas.width;
        this.canvas.height = canvas.height;
      }
      this.ctx = this.canvas.getContext('2d');
      this.warpCanvas = document.createElement('canvas');
      this.warpCtx = this.warpCanvas.getContext('2d');
      this.maskCanvas = document.createElement('canvas');
      this.maskCtx = this.maskCanvas.getContext('2d');
    }
  }

  initGL() {
    const gl = this.gl;
    this.bgProgram = program(gl, BG_VS, BG_FS);
    this.warpProgram = program(gl, WARP_VS, WARP_FS);
    this.srcTex = makeTexture(gl);
    this.dstTex = makeTexture(gl);

    this.bgVao = gl.createVertexArray();
    gl.bindVertexArray(this.bgVao);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const bgPos = gl.getAttribLocation(this.bgProgram, 'aPos');
    gl.enableVertexAttribArray(bgPos);
    gl.vertexAttribPointer(bgPos, 2, gl.FLOAT, false, 0, 0);

    this.warpVao = gl.createVertexArray();
    gl.bindVertexArray(this.warpVao);
    this.meshBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuffer);
    const stride = 5 * 4;
    const aDst = gl.getAttribLocation(this.warpProgram, 'aDst');
    const aSrc = gl.getAttribLocation(this.warpProgram, 'aSrc');
    const aMask = gl.getAttribLocation(this.warpProgram, 'aMask');
    gl.enableVertexAttribArray(aDst);
    gl.vertexAttribPointer(aDst, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(aSrc);
    gl.vertexAttribPointer(aSrc, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(aMask);
    gl.vertexAttribPointer(aMask, 1, gl.FLOAT, false, stride, 16);
    gl.bindVertexArray(null);

    this.u = {
      bgTarget: gl.getUniformLocation(this.bgProgram, 'uTarget'),
      source: gl.getUniformLocation(this.warpProgram, 'uSource'),
      target: gl.getUniformLocation(this.warpProgram, 'uTarget'),
      colorGain: gl.getUniformLocation(this.warpProgram, 'uColorGain'),
      relight: gl.getUniformLocation(this.warpProgram, 'uRelight'),
      colorMatch: gl.getUniformLocation(this.warpProgram, 'uColorMatch'),
      detail: gl.getUniformLocation(this.warpProgram, 'uDetail'),
      opacity: gl.getUniformLocation(this.warpProgram, 'uOpacity'),
      blurRadius: gl.getUniformLocation(this.warpProgram, 'uBlurRadius'),
    };
  }

  resize(width, height) {
    if (this.canvas.width === width && this.canvas.height === height) return;
    this.canvas.width = width;
    this.canvas.height = height;
    if (this.warpCanvas) {
      this.warpCanvas.width = width;
      this.warpCanvas.height = height;
      this.maskCanvas.width = width;
      this.maskCanvas.height = height;
    }
  }

  upload(frame, tex) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
  }

  render({ sourceFrame, driverFrame, mesh, params }) {
    if (this.gl) this.renderGL({ sourceFrame, driverFrame, mesh, params });
    else this.render2D({ sourceFrame, driverFrame, mesh, params });
  }

  renderGL({ sourceFrame, driverFrame, mesh, params }) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.upload(driverFrame, this.dstTex);
    this.upload(sourceFrame, this.srcTex);

    gl.useProgram(this.bgProgram);
    gl.uniform1i(this.u.bgTarget, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.dstTex);
    gl.bindVertexArray(this.bgVao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.useProgram(this.warpProgram);
    gl.uniform1i(this.u.source, 0);
    gl.uniform1i(this.u.target, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.dstTex);

    const gain = params.colorGain || [1, 1, 1];
    gl.uniform3f(this.u.colorGain, gain[0], gain[1], gain[2]);
    gl.uniform1f(this.u.relight, params.relight ?? 0.55);
    gl.uniform1f(this.u.colorMatch, params.colorMatch ?? 0.5);
    gl.uniform1f(this.u.detail, params.detail ?? 0.06);
    gl.uniform1f(this.u.opacity, params.opacity ?? 1);
    gl.uniform1f(this.u.blurRadius, params.blurRadius ?? 0.022);

    gl.bindVertexArray(this.warpVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.vertexCount);
    gl.bindVertexArray(null);
  }

  render2D({ sourceFrame, driverFrame, mesh, params }) {
    const { width: W, height: H } = this.canvas;
    const ctx = this.ctx;
    const wctx = this.warpCtx;
    const mctx = this.maskCtx;
    const v = mesh.vertices;
    const sw = sourceFrame.width || W;
    const sh = sourceFrame.height || H;

    ctx.drawImage(driverFrame, 0, 0, W, H);
    wctx.clearRect(0, 0, W, H);

    for (let i = 0; i < v.length; i += 15) {
      const s1 = { x: v[i + 3] * sw, y: v[i + 4] * sh };
      const d1 = { x: v[i] * W, y: v[i + 1] * H };
      const s2 = { x: v[i + 8] * sw, y: v[i + 9] * sh };
      const d2 = { x: v[i + 5] * W, y: v[i + 6] * H };
      const s3 = { x: v[i + 13] * sw, y: v[i + 14] * sh };
      const d3 = { x: v[i + 10] * W, y: v[i + 11] * H };
      const t = triangleAffine(s1, s2, s3, d1, d2, d3);
      if (!t) continue;
      wctx.save();
      wctx.beginPath();
      wctx.moveTo(d1.x, d1.y); wctx.lineTo(d2.x, d2.y); wctx.lineTo(d3.x, d3.y);
      wctx.closePath();
      wctx.clip();
      wctx.setTransform(t[0], t[1], t[2], t[3], t[4], t[5]);
      wctx.drawImage(sourceFrame, 0, 0);
      wctx.restore();
    }

    // Feathered outer-hair alpha mask.
    mctx.clearRect(0, 0, W, H);
    mctx.save();
    mctx.filter = `blur(${Math.max(2, Math.round((params.feather ?? 0.55) * W * 0.025))}px)`;
    mctx.fillStyle = '#fff';
    mctx.beginPath();
    const ring = mesh.outerRing;
    ring.forEach((p, idx) => {
      if (idx === 0) mctx.moveTo(p.x * W, p.y * H);
      else mctx.lineTo(p.x * W, p.y * H);
    });
    mctx.closePath();
    mctx.fill();
    mctx.restore();

    wctx.save();
    wctx.globalCompositeOperation = 'destination-in';
    wctx.drawImage(this.maskCanvas, 0, 0);
    wctx.restore();

    ctx.save();
    ctx.globalAlpha = params.opacity ?? 1;
    ctx.drawImage(this.warpCanvas, 0, 0);
    ctx.restore();
  }
}
