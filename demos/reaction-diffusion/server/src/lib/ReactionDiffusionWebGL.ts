// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Node.js WebGL Implementation for Gray-Scott Reaction-Diffusion
 *
 * This is a headless GPU-accelerated simulation that runs on the server.
 * Uses the 'gl' package for WebGL 1.0 support without a display.
 */

import gl from 'gl';

export interface SimulationConfig {
  width: number;
  height: number;
  feed: number;
  kill: number;
  diffA: number;
  diffB: number;
  dt: number;
  swirlSpeed?: number;
  gpuNoiseStrength?: number;
}

export interface CellData {
  id: number;
  A: number;
  B: number;
  r: number;
  g: number;
  b: number;
}

export class ReactionDiffusionWebGL {
  private gl: WebGLRenderingContext;
  private width: number;
  private height: number;

  // Simulation parameters
  private feed: number;
  private kill: number;
  private diffA: number;
  private diffB: number;
  private dt: number;
  private swirlSpeed: number;
  private gpuNoiseStrength: number;
  private rotation: number;

  // WebGL resources
  private stateProgram: WebGLProgram;      // Updates A and B
  private colorProgram: WebGLProgram;      // Updates color
  private brushProgram: WebGLProgram;      // Draws brush strokes
  private fadeProgram: WebGLProgram | null = null;  // Gradual fade effect
  private quadBuffer: WebGLBuffer;

  // Cached uniform locations for brush program (performance)
  private brushUniforms: {
    brushCenter: WebGLUniformLocation | null;
    brushRadius: WebGLUniformLocation | null;
    resolution: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    time: WebGLUniformLocation | null;
    target: WebGLUniformLocation | null;
    brushShape: WebGLUniformLocation | null;
    flowRate: WebGLUniformLocation | null;
  };

  // Framebuffers and textures (ping-pong)
  private fbState: [WebGLFramebuffer, WebGLFramebuffer]; // For A and B (RG channels)
  private fbColor: [WebGLFramebuffer, WebGLFramebuffer]; // For RGB color (ping-pong)

  private texState: [WebGLTexture, WebGLTexture]; // RG = (A, B)
  private texColor: [WebGLTexture, WebGLTexture]; // RGB color (ping-pong)

  private pingpong: number = 0;

  public paused: boolean = false;
  public frame: number = 0;

  constructor(config: SimulationConfig) {
    this.width = config.width;
    this.height = config.height;
    this.feed = config.feed;
    this.kill = config.kill;
    this.diffA = config.diffA;
    this.diffB = config.diffB;
    this.dt = config.dt;
    this.swirlSpeed = config.swirlSpeed ?? 0.5;
    this.gpuNoiseStrength = config.gpuNoiseStrength ?? 1.0;
    this.rotation = 0;

    // Create headless WebGL context using 'gl' package
    const context = gl(this.width, this.height, {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
    });

    if (!context) {
      throw new Error('Failed to create WebGL context');
    }
    this.gl = context as unknown as WebGLRenderingContext;

    // Create shaders and programs
    this.stateProgram = this.createProgram(
      this.copyVertexShaderSource(),
      this.stateShaderSource()
    );
    this.colorProgram = this.createProgram(
      this.copyVertexShaderSource(),
      this.colorShaderSource()
    );
    this.brushProgram = this.createProgram(
      this.brushVertexShaderSource(),
      this.brushFragmentShaderSource()
    );

    // Cache brush program uniform locations
    this.brushUniforms = {
      brushCenter: this.gl.getUniformLocation(this.brushProgram, 'u_brushCenter'),
      brushRadius: this.gl.getUniformLocation(this.brushProgram, 'u_brushRadius'),
      resolution: this.gl.getUniformLocation(this.brushProgram, 'u_resolution'),
      color: this.gl.getUniformLocation(this.brushProgram, 'u_color'),
      time: this.gl.getUniformLocation(this.brushProgram, 'u_time'),
      target: this.gl.getUniformLocation(this.brushProgram, 'u_target'),
      brushShape: this.gl.getUniformLocation(this.brushProgram, 'u_brushShape'),
      flowRate: this.gl.getUniformLocation(this.brushProgram, 'u_flowRate')
    };

    // Create quad for full-screen rendering
    this.quadBuffer = this.createQuadBuffer();

    // Create textures and framebuffers
    this.texState = [this.createTexture(), this.createTexture()];
    this.texColor = [this.createTexture(), this.createTexture()];

    this.fbState = [this.createFramebuffer(this.texState[0]), this.createFramebuffer(this.texState[1])];
    this.fbColor = [this.createFramebuffer(this.texColor[0]), this.createFramebuffer(this.texColor[1])];

    // Initialize state
    this.reset();
  }

  private copyVertexShaderSource(): string {
    return `
    attribute vec2 a_position;
    varying vec2 v_texCoord;

    void main() {
      // No Y-flip - direct copy
      v_texCoord = a_position * 0.5 + 0.5;
      gl_Position = vec4(a_position, 0.0, 1.0);
    }`;
  }

  private stateShaderSource(): string {
    return `
    precision highp float;

    varying vec2 v_texCoord;

    uniform sampler2D u_texState;  // RG = (A, B), BA unused
    uniform vec2 u_resolution;
    uniform float u_feed;
    uniform float u_kill;
    uniform float u_diffA;
    uniform float u_diffB;
    uniform float u_dt;
    uniform float u_frame;
    uniform float u_swirlSpeed;
    uniform float u_gpuNoiseStrength;  // 0-1: strength of GPU noise

    // Classic Perlin Noise
    vec2 fade(vec2 t) { return t*t*t*(t*(t*6.0-15.0)+10.0); }
    vec4 permute(vec4 x) { return mod(((x*34.0)+1.0)*x, 289.0); }

    float pnoise(vec2 P) {
      vec4 Pi = floor(P.xyxy) + vec4(0.0, 0.0, 1.0, 1.0);
      vec4 Pf = fract(P.xyxy) - vec4(0.0, 0.0, 1.0, 1.0);
      Pi = mod(Pi, 289.0);
      vec4 ix = Pi.xzxz;
      vec4 iy = Pi.yyww;
      vec4 fx = Pf.xzxz;
      vec4 fy = Pf.yyww;
      vec4 i = permute(permute(ix) + iy);
      vec4 gx = 2.0 * fract(i / 41.0) - 1.0;
      vec4 gy = abs(gx) - 0.5;
      vec4 tx = floor(gx + 0.5);
      gx = gx - tx;
      vec2 g00 = vec2(gx.x,gy.x);
      vec2 g10 = vec2(gx.y,gy.y);
      vec2 g01 = vec2(gx.z,gy.z);
      vec2 g11 = vec2(gx.w,gy.w);
      vec4 norm = 1.79284291400159 - 0.85373472095314 *
        vec4(dot(g00, g00), dot(g01, g01), dot(g10, g10), dot(g11, g11));
      g00 *= norm.x;
      g01 *= norm.y;
      g10 *= norm.z;
      g11 *= norm.w;
      float n00 = dot(g00, vec2(fx.x, fy.x));
      float n10 = dot(g10, vec2(fx.y, fy.y));
      float n01 = dot(g01, vec2(fx.z, fy.z));
      float n11 = dot(g11, vec2(fx.w, fy.w));
      vec2 fade_xy = fade(Pf.xy);
      vec2 n_x = mix(vec2(n00, n01), vec2(n10, n11), fade_xy.x);
      float n_xy = mix(n_x.x, n_x.y, fade_xy.y);
      return 2.3 * n_xy;
    }

    // Multi-octave noise
    float multiOctaveNoise(vec2 pos) {
      if (u_gpuNoiseStrength <= 0.0) {
        return 0.0;
      }

      float result = 0.0;
      result += pnoise(pos * 2.0) * 1.0;
      result += pnoise(pos * 5.0) * 0.5;
      result += pnoise(pos * 12.0) * 0.25;
      result /= 1.75;

      return result * u_gpuNoiseStrength;
    }

    vec2 laplacian(sampler2D tex, vec2 uv, vec2 texelSize) {
      vec2 center = texture2D(tex, uv).rg;
      vec2 sum = center * -1.0;

      sum += texture2D(tex, uv + vec2(0.0, texelSize.y)).rg * 0.2;
      sum += texture2D(tex, uv - vec2(0.0, texelSize.y)).rg * 0.2;
      sum += texture2D(tex, uv + vec2(texelSize.x, 0.0)).rg * 0.2;
      sum += texture2D(tex, uv - vec2(texelSize.x, 0.0)).rg * 0.2;

      sum += texture2D(tex, uv + vec2(texelSize.x, texelSize.y)).rg * 0.05;
      sum += texture2D(tex, uv + vec2(-texelSize.x, texelSize.y)).rg * 0.05;
      sum += texture2D(tex, uv + vec2(texelSize.x, -texelSize.y)).rg * 0.05;
      sum += texture2D(tex, uv + vec2(-texelSize.x, -texelSize.y)).rg * 0.05;

      return sum;
    }

    void main() {
      vec2 texelSize = 1.0 / u_resolution;

      vec2 warpedCoord = v_texCoord;

      // Only apply domain warping if swirl speed > 0
      if (u_swirlSpeed > 0.0) {
        float time = u_frame * 0.00002 * u_swirlSpeed;

        vec2 offset1 = vec2(time * 0.015, time * 0.012);
        vec2 offset2 = vec2(-time * 0.008, time * 0.011);

        float noise1 = (multiOctaveNoise(v_texCoord * 1.5 + offset1) + 1.0) * 0.5;
        float noise2 = (multiOctaveNoise(v_texCoord * 2.3 + offset2) + 1.0) * 0.5;
        float noise3 = (multiOctaveNoise(v_texCoord * 0.8 + offset1 * 0.5) + 1.0) * 0.5;

        vec2 displacement = vec2(
          (noise1 - 0.5) * 0.002 + (noise3 - 0.5) * 0.001,
          (noise2 - 0.5) * 0.002 + (noise3 - 0.5) * 0.001
        ) * u_swirlSpeed;

        warpedCoord = v_texCoord + displacement;
      }

      vec2 state = texture2D(u_texState, warpedCoord).rg;
      float A = state.r;
      float B = state.g;

      float noise = (multiOctaveNoise(v_texCoord * 2.0) + 1.0) * 0.5;

      float feedVar = (noise - 0.5) * 0.004;
      float killVar = (noise - 0.5) * 0.004;
      float localFeed = u_feed + feedVar;
      float localKill = u_kill + killVar;

      vec2 lap = laplacian(u_texState, warpedCoord, texelSize);
      float lapA = lap.r;
      float lapB = lap.g;

      float reaction = A * B * B;

      float nextA = A + (u_diffA * lapA - reaction + localFeed * (1.0 - A)) * u_dt;
      float nextB = B + (u_diffB * lapB + reaction - (localKill + localFeed) * B) * u_dt;

      gl_FragColor = vec4(clamp(vec2(nextA, nextB), 0.0, 1.0), 0.0, 1.0);
    }`;
  }

  private colorShaderSource(): string {
    return `
    precision highp float;

    varying vec2 v_texCoord;

    uniform sampler2D u_texState;
    uniform sampler2D u_texColor;
    uniform vec2 u_resolution;
    uniform float u_diffB;
    uniform float u_dt;
    uniform float u_frame;
    uniform float u_swirlSpeed;
    uniform float u_gpuNoiseStrength;

    vec2 fade(vec2 t) { return t*t*t*(t*(t*6.0-15.0)+10.0); }
    vec4 permute(vec4 x) { return mod(((x*34.0)+1.0)*x, 289.0); }

    float pnoise(vec2 P) {
      vec4 Pi = floor(P.xyxy) + vec4(0.0, 0.0, 1.0, 1.0);
      vec4 Pf = fract(P.xyxy) - vec4(0.0, 0.0, 1.0, 1.0);
      Pi = mod(Pi, 289.0);
      vec4 ix = Pi.xzxz;
      vec4 iy = Pi.yyww;
      vec4 fx = Pf.xzxz;
      vec4 fy = Pf.yyww;
      vec4 i = permute(permute(ix) + iy);
      vec4 gx = 2.0 * fract(i / 41.0) - 1.0;
      vec4 gy = abs(gx) - 0.5;
      vec4 tx = floor(gx + 0.5);
      gx = gx - tx;
      vec2 g00 = vec2(gx.x,gy.x);
      vec2 g10 = vec2(gx.y,gy.y);
      vec2 g01 = vec2(gx.z,gy.z);
      vec2 g11 = vec2(gx.w,gy.w);
      vec4 norm = 1.79284291400159 - 0.85373472095314 *
        vec4(dot(g00, g00), dot(g01, g01), dot(g10, g10), dot(g11, g11));
      g00 *= norm.x;
      g01 *= norm.y;
      g10 *= norm.z;
      g11 *= norm.w;
      float n00 = dot(g00, vec2(fx.x, fy.x));
      float n10 = dot(g10, vec2(fx.y, fy.y));
      float n01 = dot(g01, vec2(fx.z, fy.z));
      float n11 = dot(g11, vec2(fx.w, fy.w));
      vec2 fade_xy = fade(Pf.xy);
      vec2 n_x = mix(vec2(n00, n01), vec2(n10, n11), fade_xy.x);
      float n_xy = mix(n_x.x, n_x.y, fade_xy.y);
      return 2.3 * n_xy;
    }

    float multiOctaveNoise(vec2 pos) {
      if (u_gpuNoiseStrength <= 0.0) {
        return 0.0;
      }

      float result = 0.0;
      result += pnoise(pos * 2.0) * 1.0;
      result += pnoise(pos * 5.0) * 0.5;
      result += pnoise(pos * 12.0) * 0.25;
      result /= 1.75;

      return result * u_gpuNoiseStrength;
    }

    vec3 laplacianColor(sampler2D tex, vec2 uv, vec2 texelSize) {
      vec3 center = texture2D(tex, uv).rgb;
      vec3 sum = center * -1.0;

      sum += texture2D(tex, uv + vec2(0.0, texelSize.y)).rgb * 0.2;
      sum += texture2D(tex, uv - vec2(0.0, texelSize.y)).rgb * 0.2;
      sum += texture2D(tex, uv + vec2(texelSize.x, 0.0)).rgb * 0.2;
      sum += texture2D(tex, uv - vec2(texelSize.x, 0.0)).rgb * 0.2;

      sum += texture2D(tex, uv + vec2(texelSize.x, texelSize.y)).rgb * 0.05;
      sum += texture2D(tex, uv + vec2(-texelSize.x, texelSize.y)).rgb * 0.05;
      sum += texture2D(tex, uv + vec2(texelSize.x, -texelSize.y)).rgb * 0.05;
      sum += texture2D(tex, uv + vec2(-texelSize.x, -texelSize.y)).rgb * 0.05;

      return sum;
    }

    void main() {
      vec2 texelSize = 1.0 / u_resolution;
      vec2 warpedCoord = v_texCoord;

      if (u_swirlSpeed > 0.0) {
        float time = u_frame * 0.00002 * u_swirlSpeed;

        vec2 offset1 = vec2(time * 0.015, time * 0.012);
        vec2 offset2 = vec2(-time * 0.008, time * 0.011);

        float noise1 = (pnoise((v_texCoord * 1.5 + offset1) * 100.0) + 1.0) * 0.5;
        float noise2 = (pnoise((v_texCoord * 2.3 + offset2) * 100.0) + 1.0) * 0.5;
        float noise3 = (pnoise((v_texCoord * 0.8 + offset1 * 0.5) * 100.0) + 1.0) * 0.5;

        vec2 displacement = vec2(
          (noise1 - 0.5) * 0.002 + (noise3 - 0.5) * 0.001,
          (noise2 - 0.5) * 0.002 + (noise3 - 0.5) * 0.001
        ) * u_swirlSpeed;

        warpedCoord = v_texCoord + displacement;
      }

      float B = texture2D(u_texState, warpedCoord).g;
      vec3 color = texture2D(u_texColor, warpedCoord).rgb;

      float colorDiffusion = B > 0.1 ? u_diffB * 0.02 : 0.0;
      vec3 lapColor = laplacianColor(u_texColor, warpedCoord, texelSize);
      vec3 nextColor = color + colorDiffusion * lapColor * u_dt;

      gl_FragColor = vec4(clamp(nextColor, 0.0, 1.0), 1.0);
    }`;
  }

  private brushVertexShaderSource(): string {
    return `
    attribute vec2 a_position;

    uniform vec2 u_brushCenter;
    uniform float u_brushRadius;
    uniform vec2 u_resolution;

    varying vec2 v_position;
    varying vec2 v_worldPos;

    void main() {
      vec2 clipCenter = u_brushCenter * 2.0 - 1.0;
      vec2 radiusClip = (u_brushRadius / u_resolution) * 2.0;
      vec2 pos = clipCenter + a_position * radiusClip;
      gl_Position = vec4(pos, 0.0, 1.0);

      v_position = a_position;
      v_worldPos = u_brushCenter + a_position * (u_brushRadius / u_resolution);
    }`;
  }

  private brushFragmentShaderSource(): string {
    // For simplicity, using just circle brush (shape 0) for now
    // Can add full shape support later if needed
    return `
    precision highp float;

    varying vec2 v_position;
    varying vec2 v_worldPos;

    uniform vec3 u_color;
    uniform int u_target;
    uniform float u_time;
    uniform float u_gpuNoiseStrength;
    uniform int u_brushShape;
    uniform float u_flowRate;

    vec2 fade(vec2 t) { return t*t*t*(t*(t*6.0-15.0)+10.0); }
    vec4 permute(vec4 x) { return mod(((x*34.0)+1.0)*x, 289.0); }

    float pnoise(vec2 P) {
      vec4 Pi = floor(P.xyxy) + vec4(0.0, 0.0, 1.0, 1.0);
      vec4 Pf = fract(P.xyxy) - vec4(0.0, 0.0, 1.0, 1.0);
      Pi = mod(Pi, 289.0);
      vec4 ix = Pi.xzxz;
      vec4 iy = Pi.yyww;
      vec4 fx = Pf.xzxz;
      vec4 fy = Pf.yyww;
      vec4 i = permute(permute(ix) + iy);
      vec4 gx = 2.0 * fract(i / 41.0) - 1.0;
      vec4 gy = abs(gx) - 0.5;
      vec4 tx = floor(gx + 0.5);
      gx = gx - tx;
      vec2 g00 = vec2(gx.x,gy.x);
      vec2 g10 = vec2(gx.y,gy.y);
      vec2 g01 = vec2(gx.z,gy.z);
      vec2 g11 = vec2(gx.w,gy.w);
      vec4 norm = 1.79284291400159 - 0.85373472095314 *
        vec4(dot(g00, g00), dot(g01, g01), dot(g10, g10), dot(g11, g11));
      g00 *= norm.x;
      g01 *= norm.y;
      g10 *= norm.z;
      g11 *= norm.w;
      float n00 = dot(g00, vec2(fx.x, fy.x));
      float n10 = dot(g10, vec2(fx.y, fy.y));
      float n01 = dot(g01, vec2(fx.z, fy.z));
      float n11 = dot(g11, vec2(fx.w, fy.w));
      vec2 fade_xy = fade(Pf.xy);
      vec2 n_x = mix(vec2(n00, n01), vec2(n10, n11), fade_xy.x);
      float n_xy = mix(n_x.x, n_x.y, fade_xy.y);
      return 2.3 * n_xy;
    }

    float getNoise(vec2 pos) {
      if (u_gpuNoiseStrength <= 0.0) {
        return 0.0;
      }
      return pnoise(pos) * u_gpuNoiseStrength;
    }

    vec3 hslToRgb(float h, float s, float l) {
      h /= 360.0;
      float k0 = mod(0.0 + h * 12.0, 12.0);
      float k8 = mod(8.0 + h * 12.0, 12.0);
      float k4 = mod(4.0 + h * 12.0, 12.0);
      float a = s * min(l, 1.0 - l);
      float f0 = l - a * max(-1.0, min(k0 - 3.0, min(9.0 - k0, 1.0)));
      float f8 = l - a * max(-1.0, min(k8 - 3.0, min(9.0 - k8, 1.0)));
      float f4 = l - a * max(-1.0, min(k4 - 3.0, min(9.0 - k4, 1.0)));
      return vec3(f0, f8, f4);
    }

    vec3 rgbToHsl(vec3 rgb) {
      float maxC = max(max(rgb.r, rgb.g), rgb.b);
      float minC = min(min(rgb.r, rgb.g), rgb.b);
      float l = (maxC + minC) / 2.0;

      if (maxC == minC) {
        return vec3(0.0, 0.0, l);
      }

      float d = maxC - minC;
      float s = l > 0.5 ? d / (2.0 - maxC - minC) : d / (maxC + minC);

      float h;
      if (maxC == rgb.r) {
        h = (rgb.g - rgb.b) / d + (rgb.g < rgb.b ? 6.0 : 0.0);
      } else if (maxC == rgb.g) {
        h = (rgb.b - rgb.r) / d + 2.0;
      } else {
        h = (rgb.r - rgb.g) / d + 4.0;
      }
      h /= 6.0;

      return vec3(h * 360.0, s, l);
    }

    void main() {
      // Circle brush (simplified - can add more shapes later)
      float dist = length(v_position);

      if (dist > 1.0) discard;

      // Gaussian falloff
      float sigma = 0.4;
      float alpha = exp(-(dist * dist) / (2.0 * sigma * sigma));

      if (u_target == 0) {
        // State texture
        gl_FragColor = vec4(0.2, u_flowRate, 0.0, alpha);
      } else {
        // Color texture with swirling variation
        float timeScale = u_time * 0.0001;

        vec2 center = v_worldPos - 0.5;
        float angle = atan(center.y, center.x);

        vec2 flow = vec2(
          sin(timeScale * 1.2 + angle * 2.0) * 0.08,
          cos(timeScale * 0.9 - angle * 1.5) * 0.08
        );

        float rotation = timeScale * 0.3;
        vec2 rotatedPos = vec2(
          v_worldPos.x * cos(rotation) - v_worldPos.y * sin(rotation),
          v_worldPos.x * sin(rotation) + v_worldPos.y * cos(rotation)
        );

        vec2 noisePos = rotatedPos + flow;
        float noise = 0.0;
        noise += getNoise(noisePos * 0.8) * 0.5;
        noise += getNoise(noisePos * 2.0) * 0.3;
        noise += getNoise(noisePos * 6.0) * 0.2;
        noise = (noise + 1.0) * 0.5;

        vec3 hsl = rgbToHsl(u_color);
        float hueVar = (noise - 0.5) * 60.0;
        hsl.x = mod(hsl.x + hueVar, 360.0);
        float satVar = (noise - 0.5) * 0.3;
        hsl.y = clamp(hsl.y + satVar, 0.0, 1.0);
        float lightVar = (noise - 0.5) * 0.24;
        hsl.z = clamp(hsl.z + lightVar, 0.0, 1.0);

        vec3 variedColor = hslToRgb(hsl.x, hsl.y, hsl.z);

        gl_FragColor = vec4(variedColor, alpha);
      }
    }`;
  }

  private createShader(type: number, source: string): WebGLShader {
    const shader = this.gl.createShader(type)!;
    this.gl.shaderSource(shader, source);
    this.gl.compileShader(shader);

    if (!this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS)) {
      const info = this.gl.getShaderInfoLog(shader);
      this.gl.deleteShader(shader);
      throw new Error('Shader compilation error: ' + info);
    }

    return shader;
  }

  private createProgram(vertexSource: string, fragmentSource: string): WebGLProgram {
    const vertexShader = this.createShader(this.gl.VERTEX_SHADER, vertexSource);
    const fragmentShader = this.createShader(this.gl.FRAGMENT_SHADER, fragmentSource);

    const program = this.gl.createProgram()!;
    this.gl.attachShader(program, vertexShader);
    this.gl.attachShader(program, fragmentShader);
    this.gl.linkProgram(program);

    if (!this.gl.getProgramParameter(program, this.gl.LINK_STATUS)) {
      const info = this.gl.getProgramInfoLog(program);
      this.gl.deleteProgram(program);
      throw new Error('Program linking error: ' + info);
    }

    return program;
  }

  private createQuadBuffer(): WebGLBuffer {
    const buffer = this.gl.createBuffer()!;
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, buffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,
       1, -1,
      -1,  1,
       1,  1
    ]), this.gl.STATIC_DRAW);
    return buffer;
  }

  private createTexture(): WebGLTexture {
    const texture = this.gl.createTexture()!;
    this.gl.bindTexture(this.gl.TEXTURE_2D, texture);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.width, this.height, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, null);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.NEAREST);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.NEAREST);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
    return texture;
  }

  private createFramebuffer(texture: WebGLTexture): WebGLFramebuffer {
    const fb = this.gl.createFramebuffer()!;
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, fb);
    this.gl.framebufferTexture2D(this.gl.FRAMEBUFFER, this.gl.COLOR_ATTACHMENT0, this.gl.TEXTURE_2D, texture, 0);
    return fb;
  }

  reset(): void {
    // Initialize state: A = 1.0, B = 0.0
    const dataState = new Uint8Array(this.width * this.height * 4);
    for (let i = 0; i < this.width * this.height; i++) {
      dataState[i * 4] = 255;  // A (R channel)
      dataState[i * 4 + 1] = 0;   // B (G channel)
      dataState[i * 4 + 2] = 0;
      dataState[i * 4 + 3] = 255;
    }

    // Initialize color to black
    const dataColor = new Uint8Array(this.width * this.height * 4);
    for (let i = 0; i < this.width * this.height; i++) {
      dataColor[i * 4] = 0;     // R
      dataColor[i * 4 + 1] = 0; // G
      dataColor[i * 4 + 2] = 0; // B
      dataColor[i * 4 + 3] = 255; // A
    }

    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texState[0]);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.width, this.height, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, dataState);
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texState[1]);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.width, this.height, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, dataState);

    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texColor[0]);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.width, this.height, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, dataColor);
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texColor[1]);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.width, this.height, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, dataColor);

    this.frame = 0;
    this.pingpong = 0;
  }

  updateConfig(config: Partial<SimulationConfig>): void {
    if (config.feed !== undefined) this.feed = config.feed;
    if (config.kill !== undefined) this.kill = config.kill;
    if (config.diffA !== undefined) this.diffA = config.diffA;
    if (config.diffB !== undefined) this.diffB = config.diffB;
    if (config.dt !== undefined) this.dt = config.dt;
    if (config.swirlSpeed !== undefined) this.swirlSpeed = config.swirlSpeed;
  }

  inject(x: number, y: number, brushSize: number, color: { r: number; g: number; b: number }, brushShapeIndex: number = 0, flowRate: number = 1.0): void {
    const centerX = x / this.width;
    const centerY = y / this.height;

    this.gl.useProgram(this.brushProgram);
    this.gl.viewport(0, 0, this.width, this.height);

    // Unbind textures
    this.gl.activeTexture(this.gl.TEXTURE0);
    this.gl.bindTexture(this.gl.TEXTURE_2D, null);
    this.gl.activeTexture(this.gl.TEXTURE1);
    this.gl.bindTexture(this.gl.TEXTURE_2D, null);
    this.gl.activeTexture(this.gl.TEXTURE2);
    this.gl.bindTexture(this.gl.TEXTURE_2D, null);

    // Set brush uniforms
    this.gl.uniform2f(this.brushUniforms.brushCenter, centerX, centerY);
    this.gl.uniform1f(this.brushUniforms.brushRadius, brushSize);
    this.gl.uniform2f(this.brushUniforms.resolution, this.width, this.height);
    this.gl.uniform3f(this.brushUniforms.color, color.r / 255, color.g / 255, color.b / 255);
    this.gl.uniform1f(this.brushUniforms.time, this.frame);
    this.gl.uniform1i(this.brushUniforms.brushShape, brushShapeIndex);
    this.gl.uniform1f(this.brushUniforms.flowRate, flowRate);

    this.gl.uniform1f(this.gl.getUniformLocation(this.brushProgram, 'u_gpuNoiseStrength'), this.gpuNoiseStrength);

    // Enable additive blending to ADD chemical B to the simulation
    this.gl.enable(this.gl.BLEND);
    this.gl.blendFunc(this.gl.SRC_ALPHA, this.gl.ONE);

    const currentBuffer = this.pingpong;

    // Draw state
    this.gl.uniform1i(this.brushUniforms.target, 0);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbState[currentBuffer]);
    this.drawQuad();

    // Draw color
    this.gl.uniform1i(this.brushUniforms.target, 1);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbColor[currentBuffer]);
    this.drawQuad();

    this.gl.disable(this.gl.BLEND);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
  }

  step(): void {
    if (this.paused) return;

    this.gl.viewport(0, 0, this.width, this.height);

    // DEBUG: Force a test injection every 30 frames to see if GPU rendering works at all
    if (this.frame % 30 === 0) {
      console.log('🧪 DEBUG: Forcing test injection at center');
      this.inject(this.width / 2, this.height / 2, 20, { r: 255, g: 0, b: 0 }, 0, 1.0);
    }

    const maxStableDt = 1.0;
    const numSubSteps = Math.max(1, Math.ceil(this.dt / maxStableDt));
    const dt_sub = this.dt / numSubSteps;

    for (let i = 0; i < numSubSteps; i++) {
      const src = this.pingpong;
      const dst = 1 - this.pingpong;

      // Update state
      this.gl.useProgram(this.stateProgram);
      this.gl.activeTexture(this.gl.TEXTURE0);
      this.gl.bindTexture(this.gl.TEXTURE_2D, this.texState[src]);
      this.gl.uniform1i(this.gl.getUniformLocation(this.stateProgram, 'u_texState'), 0);

      this.gl.uniform2f(this.gl.getUniformLocation(this.stateProgram, 'u_resolution'), this.width, this.height);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_feed'), this.feed);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_kill'), this.kill);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_diffA'), this.diffA);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_diffB'), this.diffB);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_dt'), dt_sub);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_frame'), this.frame);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_swirlSpeed'), this.swirlSpeed);
      this.gl.uniform1f(this.gl.getUniformLocation(this.stateProgram, 'u_gpuNoiseStrength'), this.gpuNoiseStrength);
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbState[dst]);
      this.drawQuad();

      // Update color
      this.gl.useProgram(this.colorProgram);
      this.gl.activeTexture(this.gl.TEXTURE0);
      this.gl.bindTexture(this.gl.TEXTURE_2D, this.texState[dst]);
      this.gl.uniform1i(this.gl.getUniformLocation(this.colorProgram, 'u_texState'), 0);
      this.gl.activeTexture(this.gl.TEXTURE1);
      this.gl.bindTexture(this.gl.TEXTURE_2D, this.texColor[src]);
      this.gl.uniform1i(this.gl.getUniformLocation(this.colorProgram, 'u_texColor'), 1);

      this.gl.uniform2f(this.gl.getUniformLocation(this.colorProgram, 'u_resolution'), this.width, this.height);
      this.gl.uniform1f(this.gl.getUniformLocation(this.colorProgram, 'u_diffB'), this.diffB);
      this.gl.uniform1f(this.gl.getUniformLocation(this.colorProgram, 'u_dt'), dt_sub);
      this.gl.uniform1f(this.gl.getUniformLocation(this.colorProgram, 'u_frame'), this.frame);
      this.gl.uniform1f(this.gl.getUniformLocation(this.colorProgram, 'u_swirlSpeed'), this.swirlSpeed);
      this.gl.uniform1f(this.gl.getUniformLocation(this.colorProgram, 'u_gpuNoiseStrength'), this.gpuNoiseStrength);
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbColor[dst]);
      this.drawQuad();

      this.pingpong = dst;
    }

    this.frame++;
  }

  /**
   * Extract changed cells for syncing to SwirlDB
   * Reads pixels from GPU and returns cells that have changed
   */
  getChangedCells(threshold: number = 0.01): CellData[] {
    const pixels = new Uint8Array(this.width * this.height * 4);
    const colorPixels = new Uint8Array(this.width * this.height * 4);

    // Read state texture
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbState[this.pingpong]);
    const fbStatus = this.gl.checkFramebufferStatus(this.gl.FRAMEBUFFER);
    if (fbStatus !== this.gl.FRAMEBUFFER_COMPLETE) {
      console.error('🔴 Framebuffer incomplete:', fbStatus);
    }
    this.gl.readPixels(0, 0, this.width, this.height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels);

    // Read color texture
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbColor[this.pingpong]);
    this.gl.readPixels(0, 0, this.width, this.height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, colorPixels);

    // Debug: sample some pixels
    let maxB = 0;
    let nonZeroCount = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const B = pixels[i + 1] / 255;
      if (B > maxB) maxB = B;
      if (B > 0) nonZeroCount++;
    }

    // Log first 10 pixels
    if (Math.random() < 0.033) { // ~once per 30 frames
      console.log('🔍 GPU State Debug:');
      console.log('  Pingpong:', this.pingpong);
      console.log('  Max B value:', maxB.toFixed(6));
      console.log('  Non-zero B pixels:', nonZeroCount);
      console.log('  First pixels (A,B):',
        Array.from({length: 5}, (_, i) =>
          `(${(pixels[i*4]/255).toFixed(3)},${(pixels[i*4+1]/255).toFixed(3)})`
        ).join(' ')
      );
      console.log('  Center pixel:',
        `(${(pixels[(this.width/2 + this.height/2 * this.width)*4]/255).toFixed(3)},${(pixels[(this.width/2 + this.height/2 * this.width)*4+1]/255).toFixed(3)})`
      );
    }

    const cells: CellData[] = [];

    // Only return cells where B > threshold (active reaction)
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const i = (y * this.width + x) * 4;
        const B = pixels[i + 1] / 255; // G channel = B concentration

        if (B > threshold) {
          cells.push({
            id: y * this.width + x,
            A: pixels[i] / 255,     // R channel = A
            B: B,
            r: colorPixels[i],
            g: colorPixels[i + 1],
            b: colorPixels[i + 2]
          });
        }
      }
    }

    return cells;
  }

  private drawQuad(): void {
    const program = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram;
    const posLoc = this.gl.getAttribLocation(program, 'a_position');

    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.quadBuffer);
    this.gl.enableVertexAttribArray(posLoc);
    this.gl.vertexAttribPointer(posLoc, 2, this.gl.FLOAT, false, 0, 0);

    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
  }
}
