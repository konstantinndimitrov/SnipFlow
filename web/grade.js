// Color adjustments in WebGL, because Safari has no canvas filters.
const VERTEX = `attribute vec2 p; varying vec2 uv;
void main() { uv = vec2(p.x, 1. - p.y); gl_Position = vec4(p * 2. - 1., 0, 1); }`;
const FRAGMENT = `precision mediump float; varying vec2 uv; uniform sampler2D img; uniform vec4 look;
void main() {
  vec4 c = texture2D(img, uv);
  c.rgb = (c.rgb + look.w * vec3(.12, .02, -.12)) * look.x;
  c.rgb = (c.rgb - .5) * look.y + .5;
  c.rgb = mix(vec3(dot(c.rgb, vec3(.2126, .7152, .0722))), c.rgb, look.z);
  gl_FragColor = c;
}`;

let gl, look;

function setup() {
  gl = new OffscreenCanvas(1, 1).getContext('webgl', { premultipliedAlpha: false });
  if (!gl) throw new Error('Color changes need WebGL, which this browser has turned off.');
  const program = gl.createProgram();
  for (const [type, code] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, 'p');
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  look = gl.getUniformLocation(program, 'look');
}

/** Returns something to pass to drawImage; use it before the next call. */
export function grade({ src, w, h }, { brightness, contrast, saturation, warmth }) {
  if (brightness === 1 && contrast === 1 && saturation === 1 && warmth === 0) return src;
  if (!gl || gl.isContextLost()) setup();
  if (gl.canvas.width !== w || gl.canvas.height !== h) Object.assign(gl.canvas, { width: w, height: h });
  gl.viewport(0, 0, w, h);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  gl.uniform4f(look, brightness, contrast, saturation, warmth);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  return gl.canvas;
}
