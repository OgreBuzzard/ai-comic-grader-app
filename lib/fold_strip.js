// lib/fold_strip.js - the enlarged strip of the fold a Deep reads the spine and staples from.
// Cut HERE, not in the app, so the iPhone and Android apps already in people's hands, Batch
// and Post-Cleaning all get it without an app update. Same cut the Calibration Studio tested:
// the middle 34% of the spread, enlarged up to 3x, at most 1500px tall. A photo turned on its
// side is cut level and stood up. Any problem returns null and the Deep runs without a strip.
import { decode, encode } from './vendor/jpeg_js.js';

// Catmull-Rom, one axis at a time. src is RGBA; returns RGBA.
function scale(src, sw, sh, dw, dh) {
  const pass = (s, w, h, n) => {            // resize width w -> n, output transposed
    const out = new Float32Array(n * h * 3), r = w / n;
    for (let x = 0; x < n; x++) {
      const c = (x + 0.5) * r - 0.5, i = Math.floor(c), t = c - i, t2 = t * t, t3 = t2 * t;
      const k = [(-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2];
      const p = [i - 1, i, i + 1, i + 2].map(v => Math.max(0, Math.min(w - 1, v)) * 3);
      for (let y = 0; y < h; y++) {
        const a = y * w * 3, o = (x * h + y) * 3;
        for (let q = 0; q < 3; q++) out[o + q] = s[a + p[0] + q] * k[0] + s[a + p[1] + q] * k[1] + s[a + p[2] + q] * k[2] + s[a + p[3] + q] * k[3];
      }
    }
    return out;
  };
  const rgb = new Float32Array(sw * sh * 3);
  for (let i = 0, j = 0; i < src.length; i += 4) { rgb[j++] = src[i]; rgb[j++] = src[i + 1]; rgb[j++] = src[i + 2]; }
  const f = pass(pass(rgb, sw, sh, dw), sh, dw, dh);
  const out = Buffer.alloc(dw * dh * 4, 255);
  for (let i = 0, j = 0; j < f.length; i += 4) for (let q = 0; q < 3; q++) out[i + q] = Math.max(0, Math.min(255, Math.round(f[j++])));
  return out;
}

export function cutFoldStrip(block) {
  try {
    const s = block && block.source;
    if (!s || s.type !== 'base64' || !/^image\/jpe?g$/i.test(s.media_type || '')) return null;
    const { width: W, height: H, data } = decode(Buffer.from(s.data, 'base64'), { useTArray: true, maxResolutionInMP: 30, maxMemoryUsageInMB: 400 });
    if (!(W > 200 && H > 200)) return null;
    const side = W < H, L = side ? H : W, S = side ? W : H;      // L: across the spread, S: along the fold
    const w = Math.round(L * 0.34), x0 = Math.round((L - w) / 2);
    const cut = new Uint8Array(w * S * 4);
    for (let y = 0; y < S; y++) for (let x = 0; x < w; x++) {
      // side: turn 90 degrees clockwise, so photo row (bottom to top) becomes strip column
      const from = side ? ((x0 + w - 1 - x) * W + y) * 4 : (y * W + x0 + x) * 4, to = (y * w + x) * 4;
      cut[to] = data[from]; cut[to + 1] = data[from + 1]; cut[to + 2] = data[from + 2]; cut[to + 3] = 255;
    }
    const k = Math.min(3, 1500 / S), dw = Math.round(w * k), dh = Math.round(S * k);
    const jpg = encode({ data: scale(cut, w, S, dw, dh), width: dw, height: dh }, 85).data;
    return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(jpg).toString('base64') } };
  } catch (e) {
    console.warn('[fold-strip] skipped:', (e && e.message) || e);
    return null;
  }
}
