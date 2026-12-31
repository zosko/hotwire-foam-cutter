"use strict";
/*
  Design import and tapered hot-wire cutting.

  Part 1 (FoamGeo) is pure geometry: DXF parsing, shape generators, profile preparation and the
  taper maths. It has no DOM access, so it can be tested in Node.
  Part 2 builds the "Design and cut" panel and runs a cut through the existing `machine` object
  from index.html (MOVE segments, hot wire on/off).

  Coordinates: a profile is a list of [x, y] points in mm. x = forward (+) / back, y = up (+),
  seen along the wire from the left tower. Motor order everywhere: [LV, LH, RV, RH].
*/

var FoamGeo = (function () {
  const TOL = 0.05;                                   // mm, curve flattening tolerance
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];

  /* ---------- curves ---------- */
  function arcPts(cx, cy, r, a0, sweep) {
    const step = r > TOL ? 2 * Math.acos(Math.max(0, 1 - TOL / r)) : Math.PI / 2;
    const n = Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-3)));
    const out = [];
    for (let i = 0; i <= n; i++) {
      const a = a0 + sweep * i / n;
      out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return out;
  }
  // DXF bulge arc from p1 to p2 (bulge = tan(sweep / 4), positive = counter-clockwise)
  function bulgeArc(p1, p2, b) {
    if (Math.abs(b) < 1e-9) return [p1, p2];
    const theta = 4 * Math.atan(b);
    const c = dist(p1, p2);
    if (c < 1e-12) return [p1, p2];
    const r = c / (2 * Math.sin(Math.abs(theta) / 2));
    const mx = (p1[0] + p2[0]) / 2, my = (p1[1] + p2[1]) / 2;
    const lx = -(p2[1] - p1[1]) / c, ly = (p2[0] - p1[0]) / c;      // left normal of p1 -> p2
    const h = Math.sign(b) * r * Math.cos(Math.abs(theta) / 2);
    const cx = mx + lx * h, cy = my + ly * h;
    return arcPts(cx, cy, r, Math.atan2(p1[1] - cy, p1[0] - cx), theta);
  }
  function polyToPts(v, closed) {
    const n = v.length, segs = closed ? n : n - 1, pts = [];
    for (let i = 0; i < segs; i++) {
      const a = v[i], b = v[(i + 1) % n];
      const seg = bulgeArc([a.x, a.y], [b.x, b.y], a.b || 0);
      if (i === 0) pts.push(...seg); else pts.push(...seg.slice(1));
    }
    if (n === 1) pts.push([v[0].x, v[0].y]);
    return closed ? pts.slice(0, -1) : pts;
  }

  // NURBS (rational B-spline) evaluation for the DXF SPLINE entity
  function nurbsPts(deg, knots, cps, weights) {
    const n = cps.length, u0 = knots[deg], u1 = knots[knots.length - deg - 1];
    const samples = Math.max(24, n * 12), out = [];
    for (let s = 0; s <= samples; s++) {
      const u = u0 + (u1 - u0) * s / samples;
      let i = deg;
      if (s === samples) i = n - 1;
      else { while (i < n - 1 && !(knots[i] <= u && u < knots[i + 1])) i++; }
      const N = [1], left = [], right = [];
      for (let j = 1; j <= deg; j++) {
        left[j] = u - knots[i + 1 - j]; right[j] = knots[i + j] - u;
        let saved = 0;
        for (let r = 0; r < j; r++) {
          const t = N[r] / (right[r + 1] + left[j - r]);
          N[r] = saved + right[r + 1] * t; saved = left[j - r] * t;
        }
        N[j] = saved;
      }
      let x = 0, y = 0, w = 0;
      for (let k = 0; k <= deg; k++) {
        const idx = i - deg + k, wk = (weights[idx] || 1) * N[k];
        x += wk * cps[idx][0]; y += wk * cps[idx][1]; w += wk;
      }
      out.push([x / w, y / w]);
    }
    return out;
  }

  /* ---------- DXF ---------- */
  const UNIT_MM = { 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000 };

  function joinPieces(pieces, tol) {
    const chains = [];
    const rest = [];
    for (const p of pieces) { if (p.closed) chains.push({ pts: p.pts, closed: true }); else rest.push(p.pts.slice()); }
    while (rest.length) {
      let ch = rest.pop(), changed = true;
      while (changed) {
        changed = false;
        for (let i = 0; i < rest.length; i++) {
          const s = rest[i], head = ch[0], tail = ch[ch.length - 1];
          if (dist(tail, s[0]) <= tol) ch = ch.concat(s.slice(1));
          else if (dist(tail, s[s.length - 1]) <= tol) ch = ch.concat(s.slice(0, -1).reverse());
          else if (dist(head, s[s.length - 1]) <= tol) ch = s.slice(0, -1).concat(ch);
          else if (dist(head, s[0]) <= tol) ch = s.slice(1).reverse().concat(ch);
          else continue;
          rest.splice(i, 1); changed = true; break;
        }
      }
      const closed = ch.length > 3 && dist(ch[0], ch[ch.length - 1]) <= tol;
      if (closed) ch.pop();
      chains.push({ pts: ch, closed });
    }
    return chains;
  }

  function parseDxf(text) {
    if (/^AutoCAD Binary DXF/.test(text)) throw new Error("This is a binary DXF. Save it as ASCII DXF and try again.");
    const lines = text.split(/\r\n|\r|\n/), pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = parseInt(lines[i].trim(), 10);
      if (!isNaN(code)) pairs.push([code, lines[i + 1].trim()]);
    }
    let unit = 1;
    for (let i = 0; i < pairs.length - 1; i++) {
      if (pairs[i][0] === 9 && pairs[i][1] === "$INSUNITS" && pairs[i + 1][0] === 70) {
        unit = UNIT_MM[parseInt(pairs[i + 1][1], 10)] || 1;
      }
    }
    let start = -1;
    for (let i = 0; i < pairs.length - 1; i++) {
      if (pairs[i][0] === 0 && pairs[i][1] === "SECTION" && pairs[i + 1][0] === 2 && pairs[i + 1][1] === "ENTITIES") { start = i + 2; break; }
    }
    if (start < 0) throw new Error("No ENTITIES section found. Is this a DXF file?");
    const ents = []; let cur = null;
    for (let i = start; i < pairs.length; i++) {
      const [c, v] = pairs[i];
      if (c === 0) { if (cur) ents.push(cur); if (v === "ENDSEC") { cur = null; break; } cur = { type: v, p: [] }; }
      else if (cur) cur.p.push([c, v]);
    }
    if (cur) ents.push(cur);

    const num = (p, c, d) => { for (const q of p) if (q[0] === c) return parseFloat(q[1]); return d; };
    const nums = (p, c) => p.filter(q => q[0] === c).map(q => parseFloat(q[1]));
    const pieces = [], ignored = new Set();

    for (let k = 0; k < ents.length; k++) {
      const e = ents[k], p = e.p;
      switch (e.type) {
        case "LINE":
          pieces.push({ pts: [[num(p, 10, 0), num(p, 20, 0)], [num(p, 11, 0), num(p, 21, 0)]], closed: false }); break;
        case "CIRCLE": {
          const pts = arcPts(num(p, 10, 0), num(p, 20, 0), num(p, 40, 0), 0, 2 * Math.PI); pts.pop();
          pieces.push({ pts, closed: true }); break;
        }
        case "ARC": {
          const a0 = num(p, 50, 0) * Math.PI / 180, a1 = num(p, 51, 0) * Math.PI / 180;
          let sweep = a1 - a0; while (sweep <= 0) sweep += 2 * Math.PI;
          pieces.push({ pts: arcPts(num(p, 10, 0), num(p, 20, 0), num(p, 40, 0), a0, sweep), closed: false }); break;
        }
        case "ELLIPSE": {
          const cx = num(p, 10, 0), cy = num(p, 20, 0), mx = num(p, 11, 0), my = num(p, 21, 0), q = num(p, 40, 1);
          const t0 = num(p, 41, 0); let t1 = num(p, 42, 2 * Math.PI);
          let sweep = t1 - t0; while (sweep <= 1e-9) sweep += 2 * Math.PI;
          const n = Math.max(48, Math.ceil(sweep / (2 * Math.PI) * Math.min(720, Math.max(96, Math.hypot(mx, my) * 4))));
          const pts = [];
          for (let i = 0; i <= n; i++) {
            const t = t0 + sweep * i / n;
            pts.push([cx + mx * Math.cos(t) - my * q * Math.sin(t), cy + my * Math.cos(t) + mx * q * Math.sin(t)]);
          }
          const full = Math.abs(sweep - 2 * Math.PI) < 1e-6;
          if (full) pts.pop();
          pieces.push({ pts, closed: full }); break;
        }
        case "LWPOLYLINE": {
          const v = [];
          for (const [c, val] of p) {
            if (c === 10) v.push({ x: parseFloat(val), y: 0, b: 0 });
            else if (c === 20 && v.length) v[v.length - 1].y = parseFloat(val);
            else if (c === 42 && v.length) v[v.length - 1].b = parseFloat(val);
          }
          if (v.length < 2) break;
          const closed = (num(p, 70, 0) & 1) === 1;
          pieces.push({ pts: polyToPts(v, closed), closed }); break;
        }
        case "POLYLINE": {
          const v = [];
          let j = k + 1;
          for (; j < ents.length && ents[j].type !== "SEQEND"; j++) {
            if (ents[j].type === "VERTEX") v.push({ x: num(ents[j].p, 10, 0), y: num(ents[j].p, 20, 0), b: num(ents[j].p, 42, 0) });
          }
          k = j;
          if (v.length < 2) break;
          const closed = (num(p, 70, 0) & 1) === 1;
          pieces.push({ pts: polyToPts(v, closed), closed }); break;
        }
        case "SPLINE": {
          const deg = num(p, 71, 3), knots = nums(p, 40), weights = nums(p, 41);
          const cps = [], fit = [];
          for (const [c, val] of p) {
            if (c === 10) cps.push([parseFloat(val), 0]); else if (c === 20 && cps.length) cps[cps.length - 1][1] = parseFloat(val);
            else if (c === 11) fit.push([parseFloat(val), 0]); else if (c === 21 && fit.length) fit[fit.length - 1][1] = parseFloat(val);
          }
          let pts = null;
          if (cps.length > deg && knots.length === cps.length + deg + 1) pts = nurbsPts(deg, knots, cps, weights);
          else if (fit.length > 1) pts = fit;
          if (!pts) { ignored.add("SPLINE (unreadable)"); break; }
          pieces.push({ pts, closed: false }); break;
        }
        case "VERTEX": case "SEQEND": break;
        default: ignored.add(e.type);
      }
    }
    for (const pc of pieces) pc.pts = pc.pts.map(q => [q[0] * unit, q[1] * unit]);
    const chains = joinPieces(pieces, 0.05);
    const closed = chains.filter(c => c.closed && c.pts.length >= 3).map(c => {
      const b = bbox(c.pts);
      return { pts: c.pts, w: b.maxx - b.minx, h: b.maxy - b.miny, n: c.pts.length };
    });
    closed.sort((a, b) => b.w * b.h - a.w * a.h);
    return { chains: closed, open: chains.filter(c => !c.closed).length, ignored: [...ignored], unit };
  }

  /* ---------- basic shapes ---------- */
  function need(v, what) { if (!(v > 0)) throw new Error(what + " must be greater than 0"); return v; }
  const shapes = {
    rect(w, h) { need(w, "Width"); need(h, "Height"); return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]; },
    rrect(w, h, r) {
      need(w, "Width"); need(h, "Height");
      r = Math.min(Math.max(r || 0, 0), w / 2, h / 2);
      if (r < 1e-6) return shapes.rect(w, h);
      const hw = w / 2 - r, hh = h / 2 - r, P = Math.PI;
      return [].concat(arcPts(hw, -hh, r, -P / 2, P / 2), arcPts(hw, hh, r, 0, P / 2),
                       arcPts(-hw, hh, r, P / 2, P / 2), arcPts(-hw, -hh, r, P, P / 2));
    },
    circle(d) { need(d, "Diameter"); const p = arcPts(0, 0, d / 2, 0, 2 * Math.PI); p.pop(); return p; },
    ellipse(w, h) {
      need(w, "Width"); need(h, "Height");
      const n = Math.max(48, Math.min(720, Math.ceil(Math.max(w, h) * 2))), p = [];
      for (let i = 0; i < n; i++) { const t = 2 * Math.PI * i / n; p.push([w / 2 * Math.cos(t), h / 2 * Math.sin(t)]); }
      return p;
    },
    polygon(n, d) {
      n = Math.round(n); if (!(n >= 3 && n <= 64)) throw new Error("Sides must be between 3 and 64");
      need(d, "Diameter");
      const p = [];
      for (let i = 0; i < n; i++) { const t = Math.PI / 2 + 2 * Math.PI * i / n; p.push([d / 2 * Math.cos(t), d / 2 * Math.sin(t)]); }
      return p;
    },
    // NACA 4-digit airfoil, chord along x, leading edge at x = 0
    airfoil(chord, code) {
      need(chord, "Chord");
      if (!/^\d{4}$/.test(String(code))) throw new Error("NACA code needs 4 digits, for example 2412 or 0012");
      const m = +code[0] / 100, pp = +code[1] / 10, t = +code.slice(2) / 100;
      if (!(t > 0)) throw new Error("NACA thickness (last two digits) must be above 0");
      const n = 60, low = [], up = [];
      for (let i = 0; i <= n; i++) {
        const x = (1 - Math.cos(Math.PI * i / n)) / 2;
        const yt = 5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
        let yc = 0, dy = 0;
        if (m > 0 && pp > 0) {
          if (x < pp) { yc = m / (pp * pp) * (2 * pp * x - x * x); dy = 2 * m / (pp * pp) * (pp - x); }
          else { yc = m / ((1 - pp) ** 2) * ((1 - 2 * pp) + 2 * pp * x - x * x); dy = 2 * m / ((1 - pp) ** 2) * (pp - x); }
        }
        const th = Math.atan(dy);
        up.push([(x - yt * Math.sin(th)) * chord, (yc + yt * Math.cos(th)) * chord]);
        low.push([(x + yt * Math.sin(th)) * chord, (yc - yt * Math.cos(th)) * chord]);
      }
      // counter-clockwise: lower surface leading edge -> trailing edge, then upper surface back
      return low.concat(up.slice(1, -1).reverse());
    },
  };

  /* ---------- profile preparation ---------- */
  function bbox(pts) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const p of pts) { minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); miny = Math.min(miny, p[1]); maxy = Math.max(maxy, p[1]); }
    return { minx, miny, maxx, maxy };
  }
  const bboxCenter = pts => { const b = bbox(pts); return [(b.minx + b.maxx) / 2, (b.miny + b.maxy) / 2]; };
  function area(pts) {
    let a = 0;
    for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; }
    return a / 2;
  }
  function transform(pts, o) {
    const c = bboxCenter(pts);
    let p = pts.map(q => [q[0] - c[0], q[1] - c[1]]);
    if (o.rot) {
      const a = o.rot * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
      p = p.map(q => [q[0] * ca - q[1] * sa, q[0] * sa + q[1] * ca]);
      const c2 = bboxCenter(p); p = p.map(q => [q[0] - c2[0], q[1] - c2[1]]);
    }
    const s = (o.scale || 100) / 100;
    p = p.map(q => [q[0] * s, q[1] * s]);
    if (o.mirror) p = p.map(q => [-q[0], q[1]]);
    return p;
  }
  const ensureCCW = pts => (area(pts) < 0 ? pts.slice().reverse() : pts);

  // Offset a counter-clockwise polygon by d mm (positive = outward), with a limited miter.
  function offsetPoly(pts, d) {
    const n = pts.length, out = [];
    const unit = (a, b) => { const l = dist(a, b) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n], cur = pts[i], next = pts[(i + 1) % n];
      const e1 = unit(prev, cur), e2 = unit(cur, next);
      const n1 = [e1[1], -e1[0]], n2 = [e2[1], -e2[0]];
      let nv = [n1[0] + n2[0], n1[1] + n2[1]]; const l = Math.hypot(nv[0], nv[1]);
      nv = l < 1e-9 ? n1 : [nv[0] / l, nv[1] / l];
      const m = 1 / Math.max(nv[0] * n1[0] + nv[1] * n1[1], 0.3);
      out.push([cur[0] + nv[0] * d * m, cur[1] + nv[1] * d * m]);
    }
    return out;
  }

  // Rotate the point list so it begins at the lowest / highest / leftmost / rightmost point.
  // A flat extreme edge gets a new start point in its middle.
  function startAt(pts, mode) {
    const spec = { bottom: [1, -1], top: [1, 1], left: [0, -1], right: [0, 1] }[mode] || [1, -1];
    const axis = spec[0], sgn = spec[1], other = 1 - axis, eps = 1e-6;
    let best = -Infinity;
    for (const p of pts) best = Math.max(best, sgn * p[axis]);
    const ext = [];
    pts.forEach((p, i) => { if (sgn * p[axis] >= best - eps) ext.push(i); });
    let q = pts, idx = ext[0];
    if (ext.length > 1) {
      const os = ext.map(i => pts[i][other]), mid = (Math.min(...os) + Math.max(...os)) / 2;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        if (sgn * a[axis] >= best - eps && sgn * b[axis] >= best - eps &&
            Math.min(a[other], b[other]) <= mid && mid <= Math.max(a[other], b[other])) {
          const m = [0, 0]; m[axis] = a[axis]; m[other] = mid;
          q = pts.slice(); q.splice(i + 1, 0, m); idx = i + 1; break;
        }
      }
    }
    return q.slice(idx).concat(q.slice(0, idx));
  }

  function prepare(pts) {
    const n = pts.length, cum = [0];
    for (let i = 1; i < n; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const total = cum[n - 1] + dist(pts[n - 1], pts[0]), corners = [];
    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n];
      const v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const l = Math.hypot(...v1) * Math.hypot(...v2);
      if (l > 1e-12 && Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / l))) > 20 * Math.PI / 180) corners.push(cum[i] / total);
    }
    return { pts, cum, total, corners };
  }
  function pointAt(pr, u) {
    const n = pr.pts.length;
    if (u >= 1) return pr.pts[0].slice();
    const s = Math.max(0, u) * pr.total;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pr.cum[mid] <= s) lo = mid; else hi = mid - 1; }
    const end = lo + 1 < n ? pr.cum[lo + 1] : pr.total, len = end - pr.cum[lo];
    const t = len > 1e-12 ? (s - pr.cum[lo]) / len : 0;
    const a = pr.pts[lo], b = pr.pts[(lo + 1) % n];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  // Common sample positions (0..1 along each outline) for both faces. Corners of either outline are kept.
  function sampleSet(pa, pb, maxStep) {
    const N = Math.max(24, Math.min(4000, Math.ceil(Math.max(pa.total, pb.total) / maxStep)));
    const us = [];
    for (let k = 0; k < N; k++) us.push(k / N);
    us.push(...pa.corners, ...pb.corners);
    us.sort((a, b) => a - b);
    const out = [];
    for (const u of us) if (!out.length || u - out[out.length - 1] > 1e-7) out.push(u);
    out.push(1);
    return out;
  }

  /* ---------- taper maths ---------- */
  // Wire passes through a on the near face (distance z1 from the left tower) and through b on the
  // far face (distance z2). Returns where the left and right towers must be: [LV, LH, RV, RH].
  function tower(a, b, g) {
    if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) return [a[1], a[0], a[1], a[0]];
    const k1 = g.z1 / (g.z2 - g.z1), k2 = (g.D - g.z2) / (g.z2 - g.z1);
    const L = [a[0] + (a[0] - b[0]) * k1, a[1] + (a[1] - b[1]) * k1];
    const R = [b[0] + (b[0] - a[0]) * k2, b[1] + (b[1] - a[1]) * k2];
    return [L[1], L[0], R[1], R[0]];
  }

  // c: { a, b (centered profiles, CCW, start point first), cA, cB (face centres), lead (mm), startMode,
  //      D, z1, z2, maxStep }
  function buildPath(c) {
    const pa = prepare(c.a), pb = prepare(c.b);
    const us = sampleSet(pa, pb, c.maxStep || 1);
    const A = us.map(u => add(c.cA, pointAt(pa, u))), B = us.map(u => add(c.cB, pointAt(pb, u)));
    const dir = { bottom: [0, -1], top: [0, 1], left: [-1, 0], right: [1, 0] }[c.startMode] || [0, -1];
    const e = [dir[0] * c.lead, dir[1] * c.lead];
    const fa = [add(A[0], e)].concat(A, [add(A[0], e)]);
    const fb = [add(B[0], e)].concat(B, [add(B[0], e)]);
    const differ = fa.some((p, i) => Math.abs(p[0] - fb[i][0]) > 1e-9 || Math.abs(p[1] - fb[i][1]) > 1e-9);
    if (differ) {
      if (!(c.z2 > c.z1)) throw new Error("Foam thickness must be greater than 0 when the two faces differ");
      if (c.z1 < 0) throw new Error("Foam start distance cannot be negative");
      if (c.z2 > c.D) throw new Error("The foam must fit between the towers (start + thickness is more than the tower distance)");
    }
    return { faceA: fa, faceB: fb, towers: fa.map((p, i) => tower(p, fb[i], c)), tapered: differ, segments: fa.length - 1 };
  }

  function estimate(towers, speed) {
    let len = 0;
    for (let i = 1; i < towers.length; i++) {
      let m = 0;
      for (let k = 0; k < 4; k++) m = Math.max(m, Math.abs(towers[i][k] - towers[i - 1][k]));
      len += m;
    }
    return { length: len, seconds: len / Math.max(speed, 1e-6) };
  }
  // travel = [LV, LH, RV, RH] in mm. Returns indices of points that leave the travel.
  function outside(towers, travel) {
    const bad = [];
    towers.forEach((p, i) => { if (p.some((v, k) => v < -1e-6 || v > travel[k] + 1e-6)) bad.push(i); });
    return bad;
  }

  return { parseDxf, shapes, bbox, area, transform, ensureCCW, offsetPoly, startAt, prepare, pointAt, sampleSet,
           tower, buildPath, estimate, outside, dist };
})();

/* ====================================================================================
   Part 2: the "Design and cut" panel (runs only in the page)
   ==================================================================================== */
(function () {
  if (typeof document === "undefined" || !document.getElementById("designRoot")) return;

  const G = FoamGeo;
  const SRC = { rect: "Rectangle", rrect: "Rounded rectangle", circle: "Circle", ellipse: "Ellipse",
                polygon: "Polygon", airfoil: "Airfoil (NACA 4-digit)", dxf: "DXF file" };
  const PARAMS = {
    rect: [["w", "Width (mm)"], ["h", "Height (mm)"]],
    rrect: [["w", "Width (mm)"], ["h", "Height (mm)"], ["r", "Corner radius (mm)"]],
    circle: [["d", "Diameter (mm)"]],
    ellipse: [["w", "Width (mm)"], ["h", "Height (mm)"]],
    polygon: [["n", "Sides"], ["d", "Diameter (mm)"]],
    airfoil: [["chord", "Chord (mm)"], ["naca", "NACA code"]],
    dxf: [],
  };
  const newFace = () => ({ src: "rect", w: 60, h: 40, r: 8, d: 50, n: 6, chord: 80, naca: "2412", rot: 0, scale: 100, cx: "", cy: "", chain: 0 });
  const DEF = {
    mirror: false, start: "bottom", cw: false, offset: 0, D: 500, z1: "", T: 200, W: 150, H: 100,
    speed: 3, preheat: 2, lead: 20, mode: "abs", dry: false,
  };
  let cfg = { g: Object.assign({}, DEF), faces: [newFace(), newFace()] };
  try {
    const saved = JSON.parse(localStorage.getItem("foamcutter.design") || "null");
    if (saved) { Object.assign(cfg.g, saved.g || {}); (saved.faces || []).forEach((f, i) => { if (i < 2) Object.assign(cfg.faces[i], f); }); }
  } catch (e) {}
  const persist = () => { try { localStorage.setItem("foamcutter.design", JSON.stringify(cfg)); } catch (e) {} };

  const dxf = [null, null];                 // parsed DXF per face (not persisted)
  let P = { path: null, errors: [], warnings: [] };
  let armed = null, running = false;

  const root = document.getElementById("designRoot");
  const FACE_NAME = ["Left face", "Right face"];

  /* ---------- panel HTML ---------- */
  function faceHtml(i) {
    return `<div class="dcard" id="face${i}">
      <h3>${FACE_NAME[i]} outline</h3>
      <label>Shape <select data-f="${i}" data-k="src">${Object.entries(SRC).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
      <div class="dparams" id="params${i}"></div>
      <div class="dfile" id="file${i}" hidden>
        <label>DXF file <input type="file" accept=".dxf" id="dxfFile${i}"></label>
        <label>Closed outline <select data-f="${i}" data-k="chain" id="chain${i}"></select></label>
        <div class="dnote" id="dxfNote${i}"></div>
      </div>
      <details class="dmore">
        <summary>Rotate, scale, move</summary>
        <div class="dgrid2">
          <label>Rotate (deg) <input type="number" step="any" data-f="${i}" data-k="rot"></label>
          <label>Scale (%) <input type="number" step="any" min="1" data-f="${i}" data-k="scale"></label>
          <label>Centre, forward (mm) <input type="number" step="any" data-f="${i}" data-k="cx" id="cx${i}"></label>
          <label>Centre, height (mm) <input type="number" step="any" data-f="${i}" data-k="cy" id="cy${i}"></label>
        </div>
        <div class="dnote">Leave the centre empty to put the outline in the middle of the machine travel.</div>
      </details>
    </div>`;
  }
  root.innerHTML = `
    <h3 class="dstep">1. Shape on each end of the foam</h3>
    <p class="dnote" style="margin:0 0 10px">Pick the outline you want on the left end and on the right end of the block. Same shape on both gives a straight cut; different shapes give a tapered cut.</p>
    <div class="dcards">${faceHtml(0)}${faceHtml(1)}</div>
    <div class="row" style="margin:6px 0 14px"><button id="dCopy">Copy left shape to right</button></div>

    <h3 class="dstep">2. Foam block</h3>
    <div class="dgrid3">
      <label>Width (mm) <input type="number" step="any" min="1" data-g="W"><span class="dnote">left to right as you look at the machine</span></label>
      <label>Height (mm) <input type="number" step="any" min="1" data-g="H"><span class="dnote">bottom to top</span></label>
      <label>Thickness (mm) <input type="number" step="any" min="1" data-g="T"><span class="dnote">length of foam between the two towers</span></label>
    </div>
    <p class="dnote" style="margin:6px 0 0">The block is placed in the middle between the towers.</p>

    <h3 class="dstep">3. Preview</h3>
    <canvas id="dv3d"></canvas>
    <div class="row" style="margin:6px 0;gap:14px">
      <label style="flex:1;min-width:200px">Wire position <input type="range" id="dScrub" min="0" max="1000" value="0"></label>
      <button id="dView">Reset view</button>
    </div>
    <div class="dnote">Drag to rotate, scroll to zoom. Amber = left outline, teal = right outline, dashed boxes = machine travel, red = outside travel.</div>

    <h3 class="dstep">4. Cut</h3>
    <div class="dgrid3">
      <label>Cut speed (mm/s) <input type="number" step="any" min="0.1" data-g="speed"></label>
      <label>Pre-heat (seconds) <input type="number" step="any" min="0" data-g="preheat"></label>
      <label class="chk" style="align-self:end"><input type="checkbox" data-g="dry"> Dry run (wire stays off)</label>
    </div>
    <details class="dmore" style="margin:10px 0">
      <summary>More options</summary>
      <div class="dgrid3" style="margin-top:10px">
        <label>Distance between towers (mm) <input type="number" step="any" data-g="D"></label>
        <label>Gap to left tower (mm) <input type="number" step="any" min="0" data-g="z1" placeholder="empty = centred"></label>
        <label>Wire approaches from <select data-g="start"><option value="bottom">below</option><option value="top">above</option><option value="left">the back</option><option value="right">the front</option></select></label>
        <label>Approach length (mm) <input type="number" step="any" min="0" data-g="lead"></label>
        <label>Wire offset (mm, + = bigger cut) <input type="number" step="any" data-g="offset"></label>
        <label>Positions <select data-g="mode"><option value="abs">Absolute (after Home all)</option><option value="rel">Relative to where the wire is now</option></select></label>
      </div>
      <div class="row" style="margin:10px 0 0;gap:18px">
        <label class="chk"><input type="checkbox" data-g="mirror"> Mirror shape left to right</label>
        <label class="chk"><input type="checkbox" data-g="cw"> Cut clockwise</label>
      </div>
    </details>
    <div id="dInfo" class="dnote"></div>
    <ul id="dIssues" class="dissues"></ul>
    <div class="row" style="margin:10px 0">
      <button id="dGo">Go to start</button>
      <button class="primary" id="dStart">Start cut</button>
      <progress id="dProg" max="1" value="0" style="flex:1;min-width:140px"></progress>
      <span id="dProgText" class="dnote"></span>
    </div>
    <p class="dnote">STOP (or Space) halts the cut at once and turns the wire off.</p>`;

  const $q = (s) => root.querySelector(s);
  const CSS = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || "#888";

  /* ---------- form <-> config ---------- */
  function buildParams(i) {
    const f = cfg.faces[i], box = $q("#params" + i);
    box.innerHTML = (PARAMS[f.src] || []).map(([k, label]) =>
      `<label>${label} <input ${k === "naca" ? 'type="text"' : 'type="number" step="any"'} data-f="${i}" data-k="${k}" value="${f[k]}"></label>`).join("");
    $q("#file" + i).hidden = f.src !== "dxf";
  }
  function fillForm() {
    for (let i = 0; i < 2; i++) {
      const f = cfg.faces[i];
      $q(`select[data-f="${i}"][data-k="src"]`).value = f.src;
      buildParams(i);
      for (const k of ["rot", "scale", "cx", "cy"]) $q(`[data-f="${i}"][data-k="${k}"]`).value = f[k];
      refreshChainSelect(i);
    }
    root.querySelectorAll("[data-g]").forEach(el => {
      const v = cfg.g[el.dataset.g];
      if (el.type === "checkbox") el.checked = !!v; else el.value = v;
    });
  }
  function refreshChainSelect(i) {
    const sel = $q("#chain" + i), d = dxf[i], note = $q("#dxfNote" + i);
    if (!d) { sel.innerHTML = ""; note.textContent = "No file loaded."; return; }
    sel.innerHTML = d.chains.map((c, k) => `<option value="${k}">#${k + 1}: ${c.w.toFixed(1)} x ${c.h.toFixed(1)} mm, ${c.n} points</option>`).join("");
    sel.value = Math.min(cfg.faces[i].chain, Math.max(0, d.chains.length - 1));
    const bits = [`${d.chains.length} closed outline${d.chains.length === 1 ? "" : "s"}`];
    if (d.open) bits.push(`${d.open} open chain${d.open === 1 ? "" : "s"} ignored`);
    if (d.unit !== 1) bits.push(`units converted (x${d.unit})`);
    if (d.ignored.length) bits.push("ignored: " + d.ignored.join(", "));
    note.textContent = bits.join(". ") + ".";
  }

  root.addEventListener("input", onChange);
  root.addEventListener("change", onChange);
  function onChange(e) {
    const el = e.target;
    if (el.dataset.f !== undefined) {
      const i = +el.dataset.f, k = el.dataset.k;
      cfg.faces[i][k] = (el.type === "number") ? (el.value === "" ? "" : parseFloat(el.value)) : el.value;
      if (k === "chain") cfg.faces[i].chain = parseInt(el.value, 10) || 0;
      if (k === "src" && e.type === "change") buildParams(i);
    } else if (el.dataset.g !== undefined) {
      const k = el.dataset.g;
      cfg.g[k] = el.type === "checkbox" ? el.checked : (el.type === "number" ? parseFloat(el.value) : el.value);
    } else return;
    persist(); recompute();
  }
  for (let i = 0; i < 2; i++) {
    $q("#dxfFile" + i).addEventListener("change", async (e) => {
      const file = e.target.files[0]; if (!file) return;
      try {
        dxf[i] = G.parseDxf(await file.text());
        if (!dxf[i].chains.length) throw new Error("No closed outlines found. Join the lines into closed shapes in your CAD program.");
        cfg.faces[i].chain = 0;
      } catch (err) { dxf[i] = null; log("err", "DXF: " + err.message); }
      refreshChainSelect(i);
      const note = $q("#dxfNote" + i);
      if (!dxf[i]) note.textContent = "Could not read this file. See the log.";
      recompute();
    });
  }
  $q("#dCopy").onclick = () => {
    cfg.faces[1] = Object.assign({}, cfg.faces[0], { cx: "", cy: "" });
    dxf[1] = dxf[0]; persist(); fillForm(); recompute();
  };

  /* ---------- building the path ---------- */
  const num = (v, d) => (v === "" || v === undefined || isNaN(v) ? d : +v);
  function baseShape(i) {
    const f = cfg.faces[i];
    switch (f.src) {
      case "rect": return G.shapes.rect(num(f.w, 0), num(f.h, 0));
      case "rrect": return G.shapes.rrect(num(f.w, 0), num(f.h, 0), num(f.r, 0));
      case "circle": return G.shapes.circle(num(f.d, 0));
      case "ellipse": return G.shapes.ellipse(num(f.w, 0), num(f.h, 0));
      case "polygon": return G.shapes.polygon(num(f.n, 0), num(f.d, 0));
      case "airfoil": return G.shapes.airfoil(num(f.chord, 0), String(f.naca).trim());
      case "dxf": {
        const d = dxf[i];
        if (!d) throw new Error("load a DXF file");
        const c = d.chains[Math.min(f.chain, d.chains.length - 1)];
        return c.pts;
      }
    }
    throw new Error("unknown shape");
  }
  function faceProfile(i) {
    const f = cfg.faces[i], g = cfg.g;
    let pts = baseShape(i);
    pts = G.transform(pts, { rot: num(f.rot, 0), scale: num(f.scale, 100), mirror: g.mirror });
    pts = G.ensureCCW(pts);
    if (num(g.offset, 0) !== 0) pts = G.offsetPoly(pts, num(g.offset, 0));
    if (g.cw) pts = pts.slice().reverse();
    return G.startAt(pts, g.start);
  }
  function defaultCentre(i) {
    const tr = S.travel;
    return [i === 0 ? tr[1] / 2 : tr[3] / 2, i === 0 ? tr[0] / 2 : tr[2] / 2];
  }
  function faceCentre(i) {
    const f = cfg.faces[i], d = defaultCentre(i);
    return [num(f.cx, d[0]), num(f.cy, d[1])];
  }
  // Gap from the left tower to the foam. Empty = block centred between the towers.
  function foamZ1() {
    const g = cfg.g, z = g.z1;
    if (z === "" || z === null || z === undefined || isNaN(z)) return (num(g.D, 0) - num(g.T, 0)) / 2;
    return +z;
  }
  const travelVec = () => [S.travel[0], S.travel[1], S.travel[2], S.travel[3]];   // LV, LH, RV, RH

  function recompute() {
    const g = cfg.g, errors = [], warnings = [];
    P = { path: null, errors, warnings };
    for (let i = 0; i < 2; i++) {            // empty centre fields show the default (middle of the travel)
      const d = defaultCentre(i);
      $q("#cx" + i).placeholder = "middle: " + d[0]; $q("#cy" + i).placeholder = "middle: " + d[1];
    }
    let a = null, b = null;
    try { a = faceProfile(0); } catch (e) { errors.push("Left face: " + e.message); }
    try { b = faceProfile(1); } catch (e) { errors.push("Right face: " + e.message); }
    if (a && b) {
      try {
        P.path = G.buildPath({ a, b, cA: faceCentre(0), cB: faceCentre(1), lead: Math.max(0, num(g.lead, 0)), startMode: g.start,
                               D: num(g.D, 0), z1: foamZ1(), z2: foamZ1() + num(g.T, 0), maxStep: 1 });
      } catch (e) { errors.push(e.message); }
    }
    if (P.path) {
      // The outlines (without the approach points) must lie inside the foam block.
      const W = num(g.W, 0), H = num(g.H, 0);
      P.foam = foamBox();
      if (W > 0 && H > 0) {
        [["Left", P.path.faceA], ["Right", P.path.faceB]].forEach(([name, pts]) => {
          const b = G.bbox(pts.slice(1, -1)), f = P.foam, e = 1e-6;
          if (b.minx < f.x0 - e || b.maxx > f.x1 + e || b.miny < f.y0 - e || b.maxy > f.y1 + e)
            errors.push(`${name} outline is bigger than the foam block, or sits outside it. Make the foam bigger, the shape smaller, or move the shape.`);
        });
      }
      const est = G.estimate(P.path.towers, num(g.speed, 1));
      P.est = est;
      if (g.mode === "abs") {
        const bad = G.outside(P.path.towers, travelVec());
        P.bad = bad;
        if (bad.length) errors.push(`The path leaves the travel at ${bad.length} of ${P.path.towers.length} points (red in the preview). Make the shape smaller, move its centre, shorten the lead-in, or change the taper.`);
        if (!S.sw.every(Boolean)) warnings.push("Absolute positions need a switch on every motor. Tick Switch in Settings, or use Relative positions.");
        else if ((state.homed & 15) !== 15) warnings.push("Press Home all first. Absolute positions need all four motors homed.");
      } else {
        P.bad = [];
        warnings.push("Relative mode: the wire must be at the lead-in start point, outside the foam. Nothing checks the travel in this mode unless the machine is homed.");
      }
      if (num(g.speed, 0) <= 0) errors.push("Cut speed must be greater than 0.");
      if (!P.path.tapered) warnings.push("Both faces are the same, so this is a straight cut (both towers move together).");
    }
    renderInfo(); draw(); refreshButtons();
  }

  function renderInfo() {
    const info = $q("#dInfo"), ul = $q("#dIssues");
    if (P.path) {
      const m = Math.floor(P.est.seconds / 60), s = Math.round(P.est.seconds % 60);
      info.textContent = `${P.path.segments} segments, ${P.est.length.toFixed(0)} mm of tower travel, about ${m} min ${s} s at ${num(cfg.g.speed, 0)} mm/s${P.path.tapered ? ", tapered" : ""}. Foam ${num(cfg.g.W, 0)} x ${num(cfg.g.H, 0)} x ${num(cfg.g.T, 0)} mm, ${foamZ1().toFixed(0)} mm from the left tower.`;
    } else info.textContent = "";
    ul.innerHTML = P.errors.map(t => `<li class="bad">${t}</li>`).concat(P.warnings.map(t => `<li>${t}</li>`)).join("");
  }

  /* ---------- preview: one 3D view (x = forward, y = up, z = from left tower to right tower) ---------- */
  const AMBER = "#d68a0a", TEAL = "#0e8a79", FOAM = "224,110,150";
  const VIEW0 = { yaw: 0.95, pitch: 0.42, zoom: 1 };
  let view = Object.assign({}, VIEW0);
  function foamBox() {
    const g = cfg.g, W = num(g.W, 0), H = num(g.H, 0), a = faceCentre(0), b = faceCentre(1);
    const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, zA = foamZ1();
    return { x0: cx - W / 2, x1: cx + W / 2, y0: cy - H / 2, y1: cy + H / 2, zA, zB: zA + num(g.T, 0) };
  }
  function draw() {
    const cv = $q("#dv3d"); if (!cv) return;
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth || 600, h = cv.clientHeight || 420;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
    const g = cfg.g, D = num(g.D, 0), fb = foamBox(), p = P.path, tr = S.travel, abs = g.mode === "abs";
    const bad = new Set(P.bad || []), muted = CSS("--muted"), border = CSS("--border"), danger = CSS("--danger"), accent = CSS("--accent");
    const prims = [];
    const line = (pts, color, width, dash, alpha) => prims.push({ k: "l", pts, color, width: width || 1, dash, alpha });
    const dot = (pt, color) => prims.push({ k: "d", pts: [pt], color });
    const text = (pt, t) => prims.push({ k: "t", pts: [pt], t });
    const hasBox = fb.x1 > fb.x0 && fb.y1 > fb.y0 && fb.zB > fb.zA;
    if (hasBox) prims.push({ k: "box", pts: [[fb.x0, fb.y0, fb.zA], [fb.x1, fb.y0, fb.zA], [fb.x1, fb.y1, fb.zA], [fb.x0, fb.y1, fb.zA],
                                             [fb.x0, fb.y0, fb.zB], [fb.x1, fb.y0, fb.zB], [fb.x1, fb.y1, fb.zB], [fb.x0, fb.y1, fb.zB]] });
    if (abs) {   // travel limits of each tower
      const rect = (z, wd, ht, col) => line([[0, 0, z], [wd, 0, z], [wd, ht, z], [0, ht, z], [0, 0, z]], col, 1.2, [5, 4]);
      rect(0, tr[1], tr[0], AMBER); rect(D, tr[3], tr[2], TEAL);
    } else { dot([fb.x0, fb.y0, 0], border); dot([fb.x0, fb.y0, D], border); }
    let i = 0;
    if (p) {
      const n = p.towers.length; i = Math.round(+$q("#dScrub").value / 1000 * (n - 1));
      const L = p.towers.map(t => [t[1], t[0]]), R = p.towers.map(t => [t[3], t[2]]);
      const step = Math.max(1, Math.floor(n / 14));
      for (let k = 0; k < n; k += step) line([[L[k][0], L[k][1], 0], [R[k][0], R[k][1], D]], muted, 1, null, 0.3);
      const trace = (pts, z, col) => { for (let k = 1; k < pts.length; k++)
        line([[pts[k - 1][0], pts[k - 1][1], z], [pts[k][0], pts[k][1], z]], bad.has(k) || bad.has(k - 1) ? danger : col, 1.2, null, 0.6); };
      trace(L, 0, AMBER); trace(R, D, TEAL);
      trace(p.faceA, fb.zA, AMBER); trace(p.faceB, fb.zB, TEAL);
      const A = p.faceA[i], B = p.faceB[i];
      line([[L[i][0], L[i][1], 0], [A[0], A[1], fb.zA], [B[0], B[1], fb.zB], [R[i][0], R[i][1], D]], accent, 2.5);
      dot([A[0], A[1], fb.zA], AMBER); dot([B[0], B[1], fb.zB], TEAL);
      dot([L[i][0], L[i][1], 0], AMBER); dot([R[i][0], R[i][1], D], TEAL);
    }
    if (hasBox) {
      text([(fb.x0 + fb.x1) / 2, fb.y0, fb.zA], "width " + num(g.W, 0));
      text([fb.x1, (fb.y0 + fb.y1) / 2, fb.zA], "height " + num(g.H, 0));
      text([fb.x1, fb.y0, (fb.zA + fb.zB) / 2], "thickness " + num(g.T, 0));
    }
    // fit the scene in the canvas
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    prims.forEach(q => q.pts.forEach(v => { for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], v[k]); hi[k] = Math.max(hi[k], v[k]); } }));
    if (!isFinite(lo[0])) return;
    const C = lo.map((v, k) => (v + hi[k]) / 2);
    const ca = Math.cos(view.yaw), sa = Math.sin(view.yaw), cb = Math.cos(view.pitch), sb = Math.sin(view.pitch);
    const rot = q => { const x = q[0] - C[0], y = q[1] - C[1], z = q[2] - C[2], z1 = -x * sa + z * ca;
                       return [x * ca + z * sa, y * cb - z1 * sb, y * sb + z1 * cb]; };   // [right, up, nearness]
    let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
    prims.forEach(q => q.pts.forEach(v => { const r = rot(v); mnx = Math.min(mnx, r[0]); mxx = Math.max(mxx, r[0]); mny = Math.min(mny, r[1]); mxy = Math.max(mxy, r[1]); }));
    const pad = 30, sc = Math.min((w - 2 * pad) / Math.max(mxx - mnx, 1), (h - 2 * pad) / Math.max(mxy - mny, 1)) * view.zoom;
    const ox = w / 2 - (mnx + mxx) / 2 * sc, oy = h / 2 + (mny + mxy) / 2 * sc;
    const scr = q => { const r = rot(q); return [ox + r[0] * sc, oy - r[1] * sc, r[2]]; };
    c.lineJoin = "round"; c.font = "12px system-ui, sans-serif"; c.textAlign = "center";
    prims.forEach(q => {
      if (q.k === "box") {
        const V = q.pts.map(scr), faces = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [3, 2, 6, 7], [0, 3, 7, 4], [1, 2, 6, 5]];
        faces.map(f => ({ f, d: f.reduce((s, k) => s + V[k][2], 0) })).sort((a, b) => a.d - b.d).forEach(({ f }) => {
          c.beginPath(); f.forEach((k, j) => j ? c.lineTo(V[k][0], V[k][1]) : c.moveTo(V[k][0], V[k][1])); c.closePath();
          c.fillStyle = `rgba(${FOAM},0.16)`; c.fill(); c.strokeStyle = `rgba(${FOAM},0.85)`; c.lineWidth = 1.2; c.setLineDash([]); c.stroke();
        });
      } else if (q.k === "l") {
        c.globalAlpha = q.alpha || 1; c.strokeStyle = q.color; c.lineWidth = q.width; c.setLineDash(q.dash || []);
        c.beginPath(); q.pts.forEach((v, j) => { const s = scr(v); j ? c.lineTo(s[0], s[1]) : c.moveTo(s[0], s[1]); }); c.stroke();
        c.globalAlpha = 1; c.setLineDash([]);
      } else if (q.k === "d") {
        const s = scr(q.pts[0]); c.fillStyle = q.color; c.beginPath(); c.arc(s[0], s[1], 4.5, 0, 2 * Math.PI); c.fill();
      } else if (q.k === "t") {
        const s = scr(q.pts[0]); c.lineWidth = 4; c.strokeStyle = CSS("--panel"); c.strokeText(q.t, s[0], s[1] + 14);
        c.fillStyle = muted; c.fillText(q.t, s[0], s[1] + 14);
      }
    });
    c.textAlign = "left"; c.fillStyle = muted;
    c.fillText("left tower", 10, 18); c.textAlign = "right"; c.fillText("right tower", w - 10, 18);
  }
  {
    const cv = $q("#dv3d"); let drag = null;
    cv.addEventListener("pointerdown", e => { drag = [e.clientX, e.clientY]; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener("pointerup", () => { drag = null; });
    cv.addEventListener("pointermove", e => {
      if (!drag) return;
      view.yaw += (e.clientX - drag[0]) * 0.008;
      view.pitch = Math.max(-1.5, Math.min(1.5, view.pitch + (e.clientY - drag[1]) * 0.008));
      drag = [e.clientX, e.clientY]; draw();
    });
    cv.addEventListener("wheel", e => { e.preventDefault(); view.zoom = Math.max(0.3, Math.min(5, view.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1))); draw(); }, { passive: false });
    $q("#dView").onclick = () => { view = Object.assign({}, VIEW0); draw(); };
  }
  $q("#dScrub").addEventListener("input", draw);
  window.addEventListener("resize", draw);
  if (window.matchMedia) window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);

  /* ---------- running a cut ---------- */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function ready(needHome) {
    if (!machine.connected) return "Connect to the machine first.";
    if (!P.path || P.errors.length) return "Fix the problems listed above first.";
    if (cfg.g.mode === "abs" && needHome && (!S.sw.every(Boolean) || (state.homed & 15) !== 15)) return "Home all first.";
    return null;
  }
  function refreshButtons() {
    const busy = running;
    $q("#dGo").disabled = busy || !!ready(true) || cfg.g.mode !== "abs";
    $q("#dStart").disabled = busy || !!ready(true);
    if (!armed) $q("#dStart").textContent = busy ? "Cutting..." : "Start cut";
  }
  setInterval(refreshButtons, 500);

  // Plans every move of the run as absolute step targets, then sends them one at a time.
  function planTargets() {
    const spm = S.spm, sgn = S.invert.map(v => (v ? -1 : 1));
    let tw = P.path.towers;
    if (cfg.g.mode === "rel") {
      const cur = state.steps.map((s, k) => s * sgn[k] / spm[k]);
      tw = tw.map(p => p.map((v, k) => cur[k] + v - P.path.towers[0][k]));
    }
    return tw.map(p => p.map((v, k) => Math.round(v * spm[k]) * sgn[k]));
  }
  async function runMoves(targets, from, speed, onStep, aborted) {
    let cur = from.slice();
    for (let i = 0; i < targets.length; i++) {
      if (aborted()) return false;
      const t = targets[i], delta = t.map((v, k) => v - cur[k]);
      if (delta.every(d => d === 0)) { onStep && onStep(i); continue; }
      let lead = 0; delta.forEach((d, k) => { if (Math.abs(d) > Math.abs(delta[lead])) lead = k; });
      const r = await machine.move(delta, speed * S.spm[lead]);
      if (!r.ok) { if (r.text !== "cancelled") log("err", "Cut stopped: " + r.text); return false; }
      cur = t.slice(); state.steps = cur.slice();
      onStep && onStep(i);
    }
    return true;
  }
  function setProgress(v, text) { $q("#dProg").value = v; $q("#dProgText").textContent = text || ""; }

  async function cutRun(goOnly) {
    const problem = ready(true);
    if (problem) { log("err", problem); return; }
    running = true; window.cutRunning = true; refreshButtons();
    const gen0 = machine.gen, aborted = () => machine.gen !== gen0 || !machine.connected;
    try {
      if (wireOn) await machine.wire(0);
      await refreshPos();
      const targets = planTargets();
      if (cfg.g.mode === "abs") {
        setProgress(0, "Moving to the start point");
        const ok = await runMoves([targets[0]], state.steps.slice(), S.speed, null, aborted);
        if (!ok) return;
      }
      if (goOnly) { setProgress(0, "At the start point"); return; }
      if (!cfg.g.dry) {
        const r = await machine.wire(S.wire);
        if (!r.ok) { log("err", "Could not turn the wire on: " + r.text); return; }
        const t0 = Date.now(), wait = Math.max(0, num(cfg.g.preheat, 0)) * 1000;
        while (Date.now() - t0 < wait) {
          if (aborted()) return;
          setProgress(0, `Pre-heating ${((wait - (Date.now() - t0)) / 1000).toFixed(0)} s`);
          await sleep(100);
        }
      }
      const total = targets.length - 1, t0 = Date.now();
      const done = await runMoves(targets.slice(1), targets[0], num(cfg.g.speed, 1), (i) => {
        if (i % 4 === 0 || i === total - 1) {
          const f = (i + 1) / total, left = (Date.now() - t0) / f * (1 - f) / 1000;
          setProgress(f, `${Math.round(f * 100)}%, about ${Math.round(left)} s left`);
          $q("#dScrub").value = Math.round(f * 1000); draw();
        }
      }, aborted);
      if (done) setProgress(1, "Done");
      else setProgress(+$q("#dProg").value, "Stopped");
    } finally {
      try { if (!cfg.g.dry && machine.connected && wireOn) await machine.wire(0); } catch (e) {}
      running = false; window.cutRunning = false; armed = null;
      refreshButtons(); try { await refreshPos(); } catch (e) {}
    }
  }
  $q("#dGo").onclick = () => cutRun(true);
  $q("#dStart").onclick = () => {
    if (running) return;
    if (!armed) {
      const problem = ready(true); if (problem) { log("err", problem); return; }
      const hot = cfg.g.dry ? "wire stays off" : "the wire will heat";
      $q("#dStart").textContent = `Click again to start (${hot})`;
      armed = setTimeout(() => { armed = null; refreshButtons(); }, 5000);
      return;
    }
    clearTimeout(armed); armed = null;
    cutRun(false);
  };

  fillForm();
  recompute();
  // Settings (travel, steps/mm) can change elsewhere on the page
  let lastKey = "";
  setInterval(() => {
    const key = JSON.stringify([S.travel, S.sw, state.homed]);
    if (key !== lastKey) { lastKey = key; recompute(); }
  }, 700);
})();
