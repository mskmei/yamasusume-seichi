/* grade.js — give a real photo the colour mood of an anime frame. Our own implementation of published methods:
 *   - CIELAB statistics transfer (Reinhard et al. 2001) and the linear Monge–Kantorovich map (Pitié & Kokaram 2007),
 *     applied to chroma (a, b) only; lightness is matched separately so brightness never drags hues around
 *   - lightness histogram (CDF) matching with a slope-limited curve (no posterised plateaus)
 *   - sky / land handled separately when both images have a sky connected to the top edge (feathered mask)
 *   - mid-chroma "vibrance", a soft highlight shoulder for out-of-gamut values, and a bright-pass bloom
 * Usage: const ref = Grade.analyze(refCanvas); const plan = Grade.prepare(photoCanvas, ref);
 *        Grade.render(plan, params, outCanvas);   params: see Grade.DEFAULTS
 */
"use strict";
const Grade = (() => {
  // mode 0 = natural (per-axis chroma transfer, keeps hue relations), 1 = precise (2x2 MKL on chroma)
  const DEFAULTS = { mode: 0, sky: true, strength: 0.8, tone: 0.7, sat: 0.12, bright: 0, contrast: 0, temp: 0, bloom: 0.25 };

  /* ---------- sRGB <-> CIELAB (D65) ---------- */
  const S2L = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; S2L[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
  const LN = 4096, L2S = new Uint8ClampedArray(LN + 1);
  for (let i = 0; i <= LN; i++) { const c = i / LN; L2S[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)); }
  const XN = 0.95047, ZN = 1.08883, E = 0.008856, K = 7.787, O = 16 / 116;
  const f = (t) => (t > E ? Math.cbrt(t) : K * t + O);
  const fi = (t) => { const t3 = t * t * t; return t3 > E ? t3 : (t - O) / K; };
  // values inside the gamut stay untouched; only the top 4% of linear light rolls off smoothly towards 1
  const SH = 0.96, KN = 0.04;
  const enc = (x) => L2S[x <= 0 ? 0 : x < SH ? (x * LN) | 0 : ((1 - KN * Math.exp((SH - x) / KN)) * LN) | 0];

  function toLab(d, n) {
    const lab = new Float32Array(n * 3);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = S2L[d[j]], g = S2L[d[j + 1]], b = S2L[d[j + 2]];
      const fx = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / XN);
      const fy = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
      const fz = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / ZN);
      lab[i * 3] = 116 * fy - 16; lab[i * 3 + 1] = 500 * (fx - fy); lab[i * 3 + 2] = 200 * (fy - fz);
    }
    return lab;
  }
  function labToRgb(L, a, b, d, j) {
    const fy = (L + 16) / 116, X = XN * fi(fy + a / 500), Y = fi(fy), Z = ZN * fi(fy - b / 200);
    d[j] = enc(3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z);
    d[j + 1] = enc(-0.969266 * X + 1.8760108 * Y + 0.041556 * Z);
    d[j + 2] = enc(0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z);
    d[j + 3] = 255;
  }
  const canvasData = (cv) => cv.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, cv.width, cv.height);

  /* ---------- weighted statistics ---------- */
  const BINS = 256;
  function stats(lab, n, wt) {
    let W = 0, mL = 0, ma = 0, mb = 0;
    const hist = new Float64Array(BINS);
    for (let i = 0; i < n; i++) {
      const w = wt ? wt[i] : 1;
      if (w <= 1e-4) continue;
      const L = lab[i * 3];
      W += w; mL += w * L; ma += w * lab[i * 3 + 1]; mb += w * lab[i * 3 + 2];
      hist[L <= 0 ? 0 : L >= 100 ? BINS - 1 : (L * 2.55) | 0] += w;
    }
    if (W < 1) return null;
    mL /= W; ma /= W; mb /= W;
    let vL = 0, aa = 0, ab = 0, bb = 0;
    for (let i = 0; i < n; i++) {
      const w = wt ? wt[i] : 1;
      if (w <= 1e-4) continue;
      const dl = lab[i * 3] - mL, da = lab[i * 3 + 1] - ma, db = lab[i * 3 + 2] - mb;
      vL += w * dl * dl; aa += w * da * da; ab += w * da * db; bb += w * db * db;
    }
    const cdf = new Float64Array(BINS);
    let acc = 0;
    for (let i = 0; i < BINS; i++) { acc += hist[i]; cdf[i] = acc / W; }
    return { m: [mL, ma, mb], vL: vL / W, C: [aa / W, ab / W, ab / W, bb / W], cdf, W };
  }

  /* ---------- 2x2 symmetric helpers ---------- */
  function eig2(a, b, d) {
    const tr = a + d, disc = Math.sqrt(Math.max(0, (a - d) ** 2 + 4 * b * b));
    const l1 = (tr + disc) / 2, l2 = (tr - disc) / 2;
    let x = b, y = l1 - a;
    if (Math.abs(x) + Math.abs(y) < 1e-12) { x = a >= d ? 1 : 0; y = a >= d ? 0 : 1; }
    const n = Math.hypot(x, y);
    return { l1, l2, x: x / n, y: y / n };
  }
  // M = V diag(fn(l)) Vᵀ for symmetric [a b; b d]
  function symFn(M, fn) {
    const { l1, l2, x, y } = eig2(M[0], M[1], M[3]), q1 = fn(l1), q2 = fn(l2);
    return [q1 * x * x + q2 * y * y, (q1 - q2) * x * y, (q1 - q2) * x * y, q1 * y * y + q2 * x * x];
  }
  const mul2 = (A, B) => [A[0] * B[0] + A[1] * B[2], A[0] * B[1] + A[1] * B[3], A[2] * B[0] + A[3] * B[2], A[2] * B[1] + A[3] * B[3]];

  // chroma map: natural = per-axis std ratio; precise = MKL (T·Cs·Tᵀ = Ct). Gains are bounded to avoid colour blotches.
  function chromaMap(src, tgt, precise) {
    const S = [src.C[0] + 9, src.C[1], src.C[2], src.C[3] + 9], T = tgt.C;
    if (!precise) {
      const ga = Math.max(0.6, Math.min(1.8, Math.sqrt(T[0] / S[0]))), gb = Math.max(0.6, Math.min(1.8, Math.sqrt(T[3] / S[3])));
      return [ga, 0, 0, gb];
    }
    const pw = (e) => (l) => Math.max(1e-6, l) ** e;
    const sh = symFn(S, pw(0.5)), si = symFn(S, pw(-0.5));
    const M = mul2(mul2(si, symFn(mul2(mul2(sh, T), sh), pw(0.5))), si);
    return symFn(M, (l) => Math.max(0.3, Math.min(3, l)));
  }

  // lightness curve with the same rank (quantile) as the target; smoothed and slope-limited
  function lightCurve(cs, ct) {
    const raw = new Float32Array(BINS);
    let j = 0;
    for (let i = 0; i < BINS; i++) {
      const q = (cs[i] + (i ? cs[i - 1] : 0)) / 2;
      while (j < BINS - 1 && ct[j] < q) j++;
      const lo = j ? ct[j - 1] : 0, w = ct[j] > lo ? (q - lo) / (ct[j] - lo) : 0.5;
      raw[i] = (j + Math.max(0, Math.min(1, w))) / 2.55;
    }
    let m = raw;
    for (let pass = 0; pass < 2; pass++) {
      const nx = new Float32Array(BINS);
      for (let i = 0; i < BINS; i++) {
        let s = 0, c = 0;
        for (let k = -4; k <= 4; k++) { const x = i + k; if (x >= 0 && x < BINS) { s += m[x]; c++; } }
        nx[i] = s / c;
      }
      m = nx;
    }
    // every bin must rise by 0.3x..3x of the identity slope: monotone, no flat steps, no cliffs
    const step = 100 / 255, lo = 0.3 * step, hi = 3 * step;
    m[0] = Math.max(0, Math.min(m[0], 100 - lo * 255));
    for (let i = 1; i < BINS; i++) m[i] = Math.min(100 - lo * (255 - i), Math.max(m[i - 1] + lo, Math.min(m[i], m[i - 1] + hi)));
    return m;
  }

  function region(src, tgt, precise) {
    return { ms: src.m, mt: tgt.m, A: chromaMap(src, tgt, precise), curve: lightCurve(src.cdf, tgt.cdf) };
  }

  /* ---------- sky: smooth, bright or bluish area connected to the top edge ---------- */
  const SW = 160;
  function skyMask(lab, w, h) {
    // work on a small grid
    const sw = Math.min(SW, w), sh = Math.max(4, Math.round(h * sw / w)), n = sw * sh;
    const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const p = (Math.min(h - 1, Math.floor((y + 0.5) * h / sh)) * w + Math.min(w - 1, Math.floor((x + 0.5) * w / sw))) * 3, q = y * sw + x;
      L[q] = lab[p]; A[q] = lab[p + 1]; B[q] = lab[p + 2];
    }
    const sorted = Float32Array.from(L).sort(), q35 = sorted[(n * 0.35) | 0], q60 = sorted[(n * 0.6) | 0];
    const cand = new Uint8Array(n);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let s = 0, s2 = 0, c = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy < 0 || yy >= sh || xx < 0 || xx >= sw) continue;
        const v = L[yy * sw + xx]; s += v; s2 += v * v; c++;
      }
      const sd = Math.sqrt(Math.max(0, s2 / c - (s / c) ** 2)), q = y * sw + x;
      const cool = B[q] < 12 && (L[q] > q60 || (B[q] < -5 && L[q] > q35));
      const dusk = B[q] >= 12 && B[q] < 40 && A[q] > -6 && A[q] < 25 && L[q] > q60;
      if (sd < 5.5 && (cool || dusk)) cand[q] = 1;
    }
    const keep = new Uint8Array(n), st = [];
    for (let y = 0; y < Math.max(1, Math.round(sh * 0.25)); y++) for (let x = 0; x < sw; x++) { const q = y * sw + x; if (cand[q]) { keep[q] = 1; st.push(q); } }
    while (st.length) {
      const q = st.pop(), x = q % sw, y = (q / sw) | 0;
      for (const nq of [x > 0 ? q - 1 : -1, x < sw - 1 ? q + 1 : -1, y > 0 ? q - sw : -1, y < sh - 1 ? q + sw : -1]) {
        if (nq >= 0 && cand[nq] && !keep[nq]) { keep[nq] = 1; st.push(nq); }
      }
    }
    const band = Math.max(1, Math.ceil(sh * 0.08));
    let area = 0, top = 0, cy = 0, sl = 0, blue = 0, rn = 0, rl = 0;
    for (let q = 0; q < n; q++) {
      const y = (q / sw) | 0;
      if (keep[q]) { area++; cy += y; sl += L[q]; if (B[q] < -5) blue++; if (y < band) top++; } else { rn++; rl += L[q]; }
    }
    if (area < n * 0.05 || top < sw * band * 0.1) return null;
    const meanY = cy / area / sh, blueR = blue / area, sep = sl / area - (rn ? rl / rn : 0);
    if (meanY > 0.6 || (blueR < 0.35 && (meanY > 0.38 || sep < 6))) return null; // water, walls, fog rather than sky
    // feather on the small grid, then sample up to full size
    let m = new Float32Array(n);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let on = 0;
      for (let dy = -2; dy <= 2 && !on; dy++) for (let dx = -2; dx <= 2; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && yy < sh && xx >= 0 && xx < sw && keep[yy * sw + xx]) { on = 1; break; }
      }
      m[y * sw + x] = on;
    }
    for (let pass = 0; pass < 2; pass++) m = boxBlur1(m, sw, sh, 1);
    const wt = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(sh - 1.001, Math.max(0, (y + 0.5) * sh / h - 0.5)), y0 = fy | 0, ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) * sw / w - 0.5)), x0 = fx | 0, tx = fx - x0, q = y0 * sw + x0;
        wt[y * w + x] = (m[q] * (1 - tx) + m[q + 1] * tx) * (1 - ty) + (m[q + sw] * (1 - tx) + m[q + sw + 1] * tx) * ty;
      }
    }
    return wt;
  }
  function boxBlur1(a, w, h, r) {
    const t = new Float32Array(a.length), o = new Float32Array(a.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w) { s += a[y * w + xx]; c++; } }
      t[y * w + x] = s / c;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += t[yy * w + x]; c++; } }
      o[y * w + x] = s / c;
    }
    return o;
  }
  // the coarse mask only says *where* sky may be; per pixel, colour decides: posterior of a diagonal Gaussian
  // sky model vs land model in Lab. Sharp at sky/rock edges, no halos from either transform extrapolating.
  function refineSky(lab, n, wt, s, l) {
    const v = (st) => [st.vL + 9, st.C[0] + 9, st.C[3] + 9];
    const vs = v(s), vl = v(l), cs = -0.5 * Math.log(vs[0] * vs[1] * vs[2]), cl = -0.5 * Math.log(vl[0] * vl[1] * vl[2]);
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const w = wt[i];
      if (w <= 0.002) continue;
      const L = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
      const ls = cs - 0.5 * ((L - s.m[0]) ** 2 / vs[0] + (a - s.m[1]) ** 2 / vs[1] + (b - s.m[2]) ** 2 / vs[2]);
      const ll = cl - 0.5 * ((L - l.m[0]) ** 2 / vl[0] + (a - l.m[1]) ** 2 / vl[1] + (b - l.m[2]) ** 2 / vl[2]);
      const d = ll - ls;
      o[i] = w * (d > 30 ? 0 : d < -30 ? 1 : 1 / (1 + Math.exp(d)));
    }
    return o;
  }
  const invert = (wt) => { const o = new Float32Array(wt.length); for (let i = 0; i < wt.length; i++) o[i] = 1 - wt[i]; return o; };

  /* ---------- analysis ---------- */
  function analyze(cv) {
    const w = cv.width, h = cv.height, n = w * h, lab = toLab(canvasData(cv).data, n), sky = skyMask(lab, w, h);
    const out = { all: stats(lab, n) };
    if (sky) { out.sky = stats(lab, n, sky); out.land = stats(lab, n, invert(sky)); }
    if (!out.sky || !out.land || out.sky.W < n * 0.03 || out.land.W < n * 0.1) { out.sky = out.land = null; }
    return out;
  }

  function prepare(cv, ref) {
    const w = cv.width, h = cv.height, n = w * h, lab = toLab(canvasData(cv).data, n), src = stats(lab, n);
    const plan = { w, h, n, lab, ref, src, cache: {} };
    if (ref.sky) {
      const sky = skyMask(lab, w, h);
      if (sky) {
        const ss = stats(lab, n, sky), sl = stats(lab, n, invert(sky));
        if (ss && sl && ss.W > n * 0.03 && sl.W > n * 0.1) { plan.wt = refineSky(lab, n, sky, ss, sl); plan.ss = ss; plan.sl = sl; }
      }
    }
    return plan;
  }
  function regions(plan, precise, useSky) {
    const k = (precise ? "p" : "n") + (useSky ? "s" : "");
    if (!plan.cache[k]) {
      plan.cache[k] = useSky && plan.wt
        ? { sky: region(plan.ss, plan.ref.sky, precise), land: region(plan.sl, plan.ref.land, precise) }
        : { land: region(plan.src, plan.ref.all, precise) };
    }
    return plan.cache[k];
  }
  const hasSky = (plan) => !!plan.wt;

  /* ---------- render ---------- */
  function render(plan, p, out) {
    const { w, h, n, lab } = plan, R = regions(plan, !!p.mode, p.sky !== false), wt = R.sky ? plan.wt : null;
    if (out.width !== w || out.height !== h) { out.width = w; out.height = h; }
    const ctx = out.getContext("2d"), img = ctx.createImageData(w, h), d = img.data;
    const st = p.strength, tone = p.tone, con = 1 + p.contrast, br = p.bright, sat = p.sat;
    const ta = p.temp * 0.12, tb = p.temp * 0.6;
    const res = [0, 0, 0], res2 = [0, 0, 0];
    const apply = (rg, L, a, b, o) => {
      const da = a - rg.ms[1], db = b - rg.ms[2], A = rg.A, c = rg.curve;
      const Lm = c[L <= 0 ? 0 : L >= 100 ? BINS - 1 : (L * 2.55) | 0];
      o[0] = L + (Lm - L) * tone;
      o[1] = A[0] * da + A[1] * db + rg.mt[1];
      o[2] = A[2] * da + A[3] * db + rg.mt[2];
    };
    for (let i = 0; i < n; i++) {
      const L = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
      apply(R.land, L, a, b, res);
      if (wt && wt[i] > 0.002) {
        apply(R.sky, L, a, b, res2);
        const t = wt[i];
        res[0] += (res2[0] - res[0]) * t; res[1] += (res2[1] - res[1]) * t; res[2] += (res2[2] - res[2]) * t;
      }
      let L2 = L + (res[0] - L) * st, a2 = a + (res[1] - a) * st, b2 = b + (res[2] - b) * st;
      L2 = (L2 - 50) * con + 50 + br;
      if (sat) {
        const c = Math.hypot(a2, b2);
        if (c > 1e-4) {
          // vibrance: lift muted-to-mid colours most, leave already vivid ones (and greys) mostly alone
          let nc = sat > 0 ? c * (1 + sat * 1.8 * Math.exp(-(((c - 32) / 26) ** 2))) : c * (1 + sat);
          if (nc > 85 && nc > c) nc = Math.max(c, 85 + (nc - 85) * 0.3);
          a2 *= nc / c; b2 *= nc / c;
        }
      }
      labToRgb(L2 < 0 ? 0 : L2 > 100 ? 100 : L2, a2 + ta, b2 + tb, d, i * 4);
    }
    ctx.putImageData(img, 0, 0);
    if (p.bloom > 0) bloom(out, p.bloom);
    return out;
  }

  // bright-pass (smooth threshold on linear luminance) at 1/4 size, 3x separable box blur, screen blend
  function bloom(cv, gain) {
    const w = Math.max(8, Math.round(cv.width / 4)), h = Math.max(8, Math.round(cv.height / 4));
    const sm = document.createElement("canvas"); sm.width = w; sm.height = h;
    const sx = sm.getContext("2d", { willReadFrequently: true });
    sx.drawImage(cv, 0, 0, w, h);
    const img = sx.getImageData(0, 0, w, h), d = img.data, buf = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      const y = 0.2126 * S2L[r] + 0.7152 * S2L[g] + 0.0722 * S2L[b];
      const t = Math.max(0, Math.min(1, (y - 0.7) / 0.25)), k = t * t * (3 - 2 * t);
      buf[i * 3] = r * k; buf[i * 3 + 1] = g * k; buf[i * 3 + 2] = b * k;
    }
    const rad = Math.max(1, Math.round(Math.min(w, h) / 60));
    for (let pass = 0; pass < 3; pass++) { blur(buf, w, h, rad, true); blur(buf, w, h, rad, false); }
    for (let i = 0; i < w * h; i++) { d[i * 4] = buf[i * 3]; d[i * 4 + 1] = buf[i * 3 + 1]; d[i * 4 + 2] = buf[i * 3 + 2]; d[i * 4 + 3] = 255; }
    sx.putImageData(img, 0, 0);
    const ctx = cv.getContext("2d");
    ctx.save(); ctx.globalCompositeOperation = "screen"; ctx.globalAlpha = Math.min(1, gain * 1.2);
    ctx.imageSmoothingQuality = "high"; ctx.drawImage(sm, 0, 0, cv.width, cv.height); ctx.restore();
  }
  function blur(a, w, h, r, horiz) {
    const len = horiz ? w : h, lines = horiz ? h : w, tmp = new Float32Array(len * 3), win = 2 * r + 1;
    for (let l = 0; l < lines; l++) {
      const idx = (i) => (horiz ? l * w + i : i * w + l) * 3;
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let i = -r; i <= r; i++) s += a[idx(Math.min(len - 1, Math.max(0, i))) + c];
        for (let i = 0; i < len; i++) {
          tmp[i * 3 + c] = s / win;
          s += a[idx(Math.min(len - 1, i + r + 1)) + c] - a[idx(Math.max(0, i - r)) + c];
        }
      }
      for (let i = 0; i < len; i++) { const j = idx(i); a[j] = tmp[i * 3]; a[j + 1] = tmp[i * 3 + 1]; a[j + 2] = tmp[i * 3 + 2]; }
    }
  }

  return { DEFAULTS, analyze, prepare, render, hasSky, _t: { eig2, symFn, mul2, chromaMap, lightCurve, toLab, labToRgb, stats } };
})();
if (typeof module !== "undefined") module.exports = Grade;
