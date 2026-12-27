/**
 * team-studio · WebGL 1 封装
 *
 * 着色器程序、FBO 目标、网格 / 原始缓冲与 Canvas 纹理上传。所有函数显式接收
 * `gl` 上下文（不依赖模块级单例），以便同一页面内多个工作室实例互不干扰。
 */

import type { GlMesh, Mat3, Mat4, MeshData, RenderTarget, Vec2, Vec3 } from './types.js';

function must<T>(value: T | null, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}

function glErrorMessage(stage: string, name: string, log: string): string {
  return `[${stage}] ${name} failed:\n${log || '(no info log)'}`;
}

export class StudioShader {
  readonly name: string;
  private readonly gl: WebGLRenderingContext;
  private readonly program: WebGLProgram;
  private readonly locCache = new Map<string, WebGLUniformLocation | null>();

  constructor(gl: WebGLRenderingContext, name: string, vsSource: string, fsSource: string) {
    this.name = name;
    this.gl = gl;
    const vs = this.compile(gl.VERTEX_SHADER, vsSource, `${name}.vert`);
    const fs = this.compile(gl.FRAGMENT_SHADER, fsSource, `${name}.frag`);
    const program = must(gl.createProgram(), `[link] ${name}: createProgram failed`);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    // Deterministic attribute slots across every program.
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.bindAttribLocation(program, 0, 'aPos');
    gl.bindAttribLocation(program, 1, 'aNormal');
    gl.bindAttribLocation(program, 2, 'aUv');
    gl.bindAttribLocation(program, 3, 'aData');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? '';
      gl.deleteProgram(program);
      throw new Error(glErrorMessage('link', name, log));
    }
    this.program = program;
  }

  private compile(type: number, source: string, label: string): WebGLShader {
    const gl = this.gl;
    const sh = must(gl.createShader(type), `[compile] ${label}: createShader failed`);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) ?? '';
      gl.deleteShader(sh);
      const numbered = source
        .split('\n')
        .map((line, i) => `${String(i + 1).padStart(3, ' ')}| ${line}`)
        .join('\n');
      console.error(glErrorMessage('compile', label, log) + '\n' + numbered);
      throw new Error(glErrorMessage('compile', label, log));
    }
    return sh;
  }

  use(): this {
    this.gl.useProgram(this.program);
    return this;
  }

  dispose(): void {
    this.gl.deleteProgram(this.program);
  }

  loc(n: string): WebGLUniformLocation | null {
    if (!this.locCache.has(n)) {
      this.locCache.set(n, this.gl.getUniformLocation(this.program, n));
    }
    return this.locCache.get(n) ?? null;
  }

  m4(n: string, m: Mat4): this {
    this.gl.uniformMatrix4fv(this.loc(n), false, m);
    return this;
  }

  m3(n: string, m: Mat3): this {
    this.gl.uniformMatrix3fv(this.loc(n), false, m);
    return this;
  }

  v3(n: string, v: Vec3): this {
    this.gl.uniform3f(this.loc(n), v[0], v[1], v[2]);
    return this;
  }

  v2(n: string, v: Vec2): this {
    this.gl.uniform2f(this.loc(n), v[0], v[1]);
    return this;
  }

  f(n: string, v: number): this {
    this.gl.uniform1f(this.loc(n), v);
    return this;
  }

  i(n: string, v: number): this {
    this.gl.uniform1i(this.loc(n), v);
    return this;
  }

  tex(n: string, unit: number, texture: WebGLTexture): this {
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
    this.gl.bindTexture(this.gl.TEXTURE_2D, texture);
    this.gl.uniform1i(this.loc(n), unit);
    return this;
  }
}

export function destroyTarget(gl: WebGLRenderingContext, target: RenderTarget | null): void {
  if (!target) return;
  if (target.fbo) gl.deleteFramebuffer(target.fbo);
  if (target.tex) gl.deleteTexture(target.tex);
  if (target.rb) gl.deleteRenderbuffer(target.rb);
}

export function createTarget(
  gl: WebGLRenderingContext,
  w: number,
  h: number,
  opts: { type?: number; filter?: number; depth?: boolean } = {},
): RenderTarget | null {
  const type = opts.type ?? gl.UNSIGNED_BYTE;
  const filter = opts.filter ?? gl.LINEAR;
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, type, null);

  const fbo = gl.createFramebuffer();
  if (!fbo) {
    gl.deleteTexture(tex);
    return null;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

  let rb: WebGLRenderbuffer | null = null;
  if (opts.depth) {
    rb = gl.createRenderbuffer();
    if (rb) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
  }

  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    if (rb) gl.deleteRenderbuffer(rb);
    return null;
  }
  return { fbo, tex, rb, w, h, type };
}

export function uploadMeshData(gl: WebGLRenderingContext, data: MeshData): GlMesh {
  const pos = must(gl.createBuffer(), 'createBuffer(pos) failed');
  gl.bindBuffer(gl.ARRAY_BUFFER, pos);
  gl.bufferData(gl.ARRAY_BUFFER, data.positions, gl.STATIC_DRAW);

  let nor: WebGLBuffer | null = null;
  if (data.normals) {
    nor = gl.createBuffer();
    if (nor) {
      gl.bindBuffer(gl.ARRAY_BUFFER, nor);
      gl.bufferData(gl.ARRAY_BUFFER, data.normals, gl.STATIC_DRAW);
    }
  }
  let uv: WebGLBuffer | null = null;
  if (data.uvs) {
    uv = gl.createBuffer();
    if (uv) {
      gl.bindBuffer(gl.ARRAY_BUFFER, uv);
      gl.bufferData(gl.ARRAY_BUFFER, data.uvs, gl.STATIC_DRAW);
    }
  }
  let idx: WebGLBuffer | null = null;
  let count = data.vertexCount;
  if (data.indices) {
    idx = gl.createBuffer();
    if (idx) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idx);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.indices, gl.STATIC_DRAW);
      count = data.indices.length;
    }
  }
  return { pos, nor, uv, idx, count, triangles: data.triangleCount || 0 };
}

export function uploadRawBuffer(gl: WebGLRenderingContext, array: Float32Array): WebGLBuffer {
  const buf = must(gl.createBuffer(), 'createBuffer(raw) failed');
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, array, gl.STATIC_DRAW);
  return buf;
}

export function uploadCanvasTexture(
  gl: WebGLRenderingContext,
  source: HTMLCanvasElement,
): WebGLTexture {
  const tex = must(gl.createTexture(), 'createTexture(canvas) failed');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  return tex;
}
