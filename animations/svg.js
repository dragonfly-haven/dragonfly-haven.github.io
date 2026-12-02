// Reads a stroke-only SVG drawing into polylines, each with its line weight,
// in the drawing's own units with the viewBox origin at 0, 0.
//
//   const { width, height, lines } = readSketch(svgText);
//   // lines: [{ points: [x0, y0, x1, y1, ...], weight }]
//
// Paths (every command, arcs included), lines, polylines, polygons, rects,
// circles and ellipses are read, through nested groups and their transforms.
// Curves are flattened to within `tolerance` units. parseSketch does the same
// as a generator that pauses every so often, so a big drawing can be read a
// slice per animation frame.

const SKIP = new Set(['defs', 'clipPath', 'mask', 'symbol', 'marker', 'pattern', 'title', 'desc', 'metadata', 'style', 'text']);

export function readSketch(text, tolerance = 1) {
  const steps = parseSketch(text, tolerance);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

const TAG = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<(\/?)([a-zA-Z][\w:-]*)([^>]*)>/g;

export function* parseSketch(text, tolerance = 1) {
  let width = 1000, height = 1000, seenSvg = false;
  const lines = [];
  const stack = [];
  let skipDepth = 0, done = 0;

  TAG.lastIndex = 0;
  let m;
  while ((m = TAG.exec(text)) !== null) {
    if (++done % 250 === 0) yield;
    const [, closing, rawName, rawAttrs] = m;
    if (!rawName) continue;
    const colon = rawName.indexOf(':');
    const tag = colon >= 0 ? rawName.slice(colon + 1) : rawName;
    const selfClose = rawAttrs.length > 0 && rawAttrs.charCodeAt(rawAttrs.length - 1) === 47;
    const attrs = selfClose ? rawAttrs.slice(0, -1) : rawAttrs;

    if (skipDepth > 0) {
      if (closing) skipDepth--;
      else if (!selfClose) skipDepth++;
      continue;
    }

    if (closing) {
      if (stack.length > 1 && (tag === 'g' || tag === 'svg' || tag === 'a')) stack.pop();
      continue;
    }

    if (!seenSvg) {
      if (tag !== 'svg') continue;
      seenSvg = true;
      const box = (attr(attrs, 'viewBox') || '').trim().split(/[\s,]+/).map(Number);
      const [bx, by, w, h] = box.length === 4 && box.every(Number.isFinite)
        ? box
        : [0, 0, parseFloat(attr(attrs, 'width')) || 1000, parseFloat(attr(attrs, 'height')) || 1000];
      width = w;
      height = h;
      const own = attrs.includes('transform') ? transform(attr(attrs, 'transform')) : null;
      const rootM = [1, 0, 0, 1, -bx, -by];
      const css = attrs.includes('style') ? attr(attrs, 'style') : undefined;
      stack.push({
        matrix: own ? multiply(rootM, own) : rootM,
        weight: parseFloat(styleWith(attrs, css, 'stroke-width') ?? 1),
        stroke: styleWith(attrs, css, 'stroke') ?? 'black',
      });
      continue;
    }

    const css = attrs.includes('style') ? attr(attrs, 'style') : undefined;
    if (
      SKIP.has(tag)
      || ((css || attrs.includes('display')) && styleWith(attrs, css, 'display') === 'none')
      || ((css || attrs.includes('visibility')) && styleWith(attrs, css, 'visibility') === 'hidden')
    ) {
      if (!selfClose) skipDepth = 1;
      continue;
    }

    const top = stack[stack.length - 1];
    const own = attrs.includes('transform') ? transform(attr(attrs, 'transform')) : null;
    const mat = own ? multiply(top.matrix, own) : top.matrix;
    const wRaw = css || attrs.includes('stroke-width') ? styleWith(attrs, css, 'stroke-width') : undefined;
    const w = wRaw !== undefined ? parseFloat(wRaw) : top.weight;
    const s = (css || attrs.includes('stroke') ? styleWith(attrs, css, 'stroke') : undefined) ?? top.stroke;

    if (tag === 'g' || tag === 'svg' || tag === 'a') {
      if (!selfClose) stack.push({ matrix: mat, weight: w, stroke: s });
      continue;
    }
    if (s === 'none') continue;

    const m0 = mat[0], m1 = mat[1], m2 = mat[2], m3 = mat[3], m4 = mat[4], m5 = mat[5];
    const isIdentity = m0 === 1 && m1 === 0 && m2 === 0 && m3 === 1 && m4 === 0 && m5 === 0;
    const scale = isIdentity ? 1 : Math.sqrt(Math.abs(m0 * m3 - m1 * m2));
    const lineWeight = (Number.isFinite(w) ? w : 1) * scale;
    for (const pts of shape(tag, attrs, tolerance)) {
      if (pts.length < 4) continue;
      if (!isIdentity) {
        for (let i = 0; i < pts.length; i += 2) {
          const x = pts[i], y = pts[i + 1];
          pts[i] = m0 * x + m2 * y + m4;
          pts[i + 1] = m1 * x + m3 * y + m5;
        }
      }
      lines.push({ points: pts, weight: lineWeight });
    }
  }
  if (!seenSvg) throw new Error('Not an SVG drawing');
  return { width, height, lines };
}

const ATTR_RE = new Map();
const STYLE_RE = new Map();

function attr(attrs, name) {
  if (!attrs) return undefined;
  let re = ATTR_RE.get(name);
  if (!re) {
    re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    ATTR_RE.set(name, re);
  }
  const match = re.exec(attrs);
  return match ? (match[1] ?? match[2]) : undefined;
}

// Fast O(1) slice for <path d="..."> without running regex backtracking over multi-KB path strings.
function pathAttrD(attrs) {
  const len = attrs.length;
  for (let idx = 0; idx < len; ) {
    const pos = attrs.indexOf('d', idx);
    if (pos < 0) return '';
    const prev = pos === 0 ? 32 : attrs.charCodeAt(pos - 1);
    if (prev === 32 || prev === 9 || prev === 10 || prev === 13) {
      let k = pos + 1;
      while (k < len && attrs.charCodeAt(k) <= 32) k++;
      if (k < len && attrs.charCodeAt(k) === 61) {
        k++;
        while (k < len && attrs.charCodeAt(k) <= 32) k++;
        const q = attrs.charCodeAt(k);
        if (q === 34 || q === 39) {
          const end = attrs.indexOf(q === 34 ? '"' : "'", k + 1);
          return end >= 0 ? attrs.slice(k + 1, end) : '';
        }
      }
    }
    idx = pos + 1;
  }
  return '';
}

function styleWith(attrs, css, name) {
  if (css) {
    let re = STYLE_RE.get(name);
    if (!re) {
      re = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`);
      STYLE_RE.set(name, re);
    }
    const match = re.exec(css);
    if (match) return match[1].trim();
  }
  return attr(attrs, name);
}

// Polylines, as flat [x, y, ...] arrays in the element's own units.
function shape(tag, attrs, tol) {
  const n = (name) => parseFloat(attr(attrs, name)) || 0;
  switch (tag) {
    case 'path':
      return path(pathAttrD(attrs), tol);
    case 'line':
      return [[n('x1'), n('y1'), n('x2'), n('y2')]];
    case 'polyline':
    case 'polygon': {
      const pts = (attr(attrs, 'points') || '').trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
      if (tag === 'polygon' && pts.length >= 4) pts.push(pts[0], pts[1]);
      return [pts];
    }
    case 'rect': {
      const x = n('x'), y = n('y'), w = n('width'), h = n('height');
      return [[x, y, x + w, y, x + w, y + h, x, y + h, x, y]];
    }
    case 'circle':
      return [ellipse(n('cx'), n('cy'), n('r'), n('r'), tol)];
    case 'ellipse':
      return [ellipse(n('cx'), n('cy'), n('rx'), n('ry'), tol)];
    default:
      return [];
  }
}

function ellipse(cx, cy, rx, ry, tol) {
  const steps = Math.min(720, Math.max(12, Math.ceil((Math.PI * 2 * Math.max(rx, ry)) / tol)));
  const pts = [];
  for (let k = 0; k <= steps; k++) {
    const a = (k / steps) * Math.PI * 2;
    pts.push(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
  }
  return pts;
}

// Every SVG path command, flattened into one polyline per subpath.
function path(d, tol) {
  const out = [], len = d.length;
  let i = 0, cmd = '', last = '';
  let x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, line = null;
  const skip = () => {
    while (i < len) {
      const c = d.charCodeAt(i);
      if (c === 32 || c === 44 || c === 10 || c === 9 || c === 13) i++;
      else break;
    }
  };
  const num = () => {
    skip();
    const start = i;
    if (i < len && (d.charCodeAt(i) === 43 || d.charCodeAt(i) === 45)) i++;
    let digits = false;
    while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) { i++; digits = true; }
    if (i < len && d.charCodeAt(i) === 46) {
      i++;
      while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) { i++; digits = true; }
    }
    if (!digits) throw new Error(`Bad number in path at ${start}`);
    if (i < len && (d.charCodeAt(i) === 101 || d.charCodeAt(i) === 69)) {
      i++;
      if (i < len && (d.charCodeAt(i) === 43 || d.charCodeAt(i) === 45)) i++;
      while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) i++;
    }
    return parseFloat(d.slice(start, i));
  };
  const flag = () => {
    skip();
    return d.charCodeAt(i++) === 49;
  };
  const to = (px, py) => {
    if (!line) {
      line = [x, y];
      out.push(line);
    }
    line.push(px, py);
  };
  const steps = (l) => Math.min(256, Math.max(1, Math.ceil(l / tol)));

  for (skip(); i < len; skip()) {
    const ch = d.charCodeAt(i);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) cmd = d[i++];
    else if (!cmd) throw new Error('Path without a command');
    const rel = cmd >= 'a', C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (C) {
      case 'M':
        x = sx = num() + ox;
        y = sy = num() + oy;
        line = [x, y];
        out.push(line);
        cmd = rel ? 'l' : 'L'; // more pairs after a move are lines
        break;
      case 'L':
        x = num() + ox;
        y = num() + oy;
        to(x, y);
        break;
      case 'H':
        x = num() + ox;
        to(x, y);
        break;
      case 'V':
        y = num() + oy;
        to(x, y);
        break;
      case 'C':
      case 'S': {
        let x1, y1;
        if (C === 'C') {
          x1 = num() + ox;
          y1 = num() + oy;
        } else {
          x1 = last === 'C' || last === 'S' ? 2 * x - cx : x;
          y1 = last === 'C' || last === 'S' ? 2 * y - cy : y;
        }
        const x2 = num() + ox, y2 = num() + oy, x3 = num() + ox, y3 = num() + oy;
        const n = steps(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2));
        for (let k = 1; k <= n; k++) {
          const t = k / n, u = 1 - t;
          to(u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
        }
        cx = x2;
        cy = y2;
        x = x3;
        y = y3;
        break;
      }
      case 'Q':
      case 'T': {
        let x1, y1;
        if (C === 'Q') {
          x1 = num() + ox;
          y1 = num() + oy;
        } else {
          x1 = last === 'Q' || last === 'T' ? 2 * x - cx : x;
          y1 = last === 'Q' || last === 'T' ? 2 * y - cy : y;
        }
        const x2 = num() + ox, y2 = num() + oy;
        const n = steps(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1));
        for (let k = 1; k <= n; k++) {
          const t = k / n, u = 1 - t;
          to(u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2);
        }
        cx = x1;
        cy = y1;
        x = x2;
        y = y2;
        break;
      }
      case 'A': {
        const rx = num(), ry = num(), rot = num(), large = flag(), sweep = flag();
        const x2 = num() + ox, y2 = num() + oy;
        for (const [px, py] of arc(x, y, rx, ry, (rot * Math.PI) / 180, large, sweep, x2, y2, tol)) to(px, py);
        x = x2;
        y = y2;
        break;
      }
      case 'Z':
        to(sx, sy);
        x = sx;
        y = sy;
        line = null;
        break;
      default:
        throw new Error(`Unknown path command ${cmd}`);
    }
    last = C;
  }
  return out;
}

// An elliptical arc as points, by the SVG spec's centre parameterisation.
function arc(x1, y1, rx, ry, phi, large, sweep, x2, y2, tol) {
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (!rx || !ry || (x1 === x2 && y1 === y2)) return [[x2, y2]];
  const cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy, yp = -sin * dx + cos * dy;
  const grow = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (grow > 1) {
    rx *= Math.sqrt(grow);
    ry *= Math.sqrt(grow);
  }
  const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const den = rx * rx * yp * yp + ry * ry * xp * xp;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cxp = (k * rx * yp) / ry, cyp = (-k * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = angle(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = angle((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= Math.PI * 2;
  else if (sweep && dt < 0) dt += Math.PI * 2;
  const n = Math.min(512, Math.max(2, Math.ceil((Math.abs(dt) * Math.max(rx, ry)) / tol)));
  const pts = [];
  for (let s = 1; s <= n; s++) {
    const t = t1 + (dt * s) / n;
    pts.push([cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos]);
  }
  return pts;
}

// A transform attribute as a matrix [a, b, c, d, e, f], or null.
function transform(text) {
  if (!text) return null;
  let m = [1, 0, 0, 1, 0, 0];
  for (const [, name, args] of text.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = args.trim().split(/[\s,]+/).map(Number);
    const r = ((v[0] || 0) * Math.PI) / 180;
    const next = {
      matrix: v,
      translate: [1, 0, 0, 1, v[0] || 0, v[1] || 0],
      scale: [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0],
      rotate: [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0],
      skewX: [1, 0, Math.tan(r), 1, 0, 0],
      skewY: [1, Math.tan(r), 0, 1, 0, 0],
    }[name];
    if (!next) continue;
    if (name === 'rotate' && v.length === 3) {
      m = multiply(m, [1, 0, 0, 1, v[1], v[2]]);
      m = multiply(m, next);
      m = multiply(m, [1, 0, 0, 1, -v[1], -v[2]]);
    } else m = multiply(m, next);
  }
  return m;
}

// m after n: applies n first.
function multiply(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

if (typeof DedicatedWorkerGlobalScope !== 'undefined' && self instanceof DedicatedWorkerGlobalScope) {
  self.onmessage = ({ data }) => {
    const { id, text, tolerance } = data;
    try {
      const { width, height, lines } = readSketch(text, tolerance);
      let total = 0;
      for (let i = 0; i < lines.length; i++) total += lines[i].points.length;
      const coords = new Float64Array(total);
      const weights = new Float64Array(lines.length);
      const lengths = new Uint32Array(lines.length);
      let off = 0;
      for (let i = 0; i < lines.length; i++) {
        const pts = lines[i].points;
        coords.set(pts, off);
        weights[i] = lines[i].weight;
        lengths[i] = pts.length;
        off += pts.length;
      }
      self.postMessage({ id, width, height, coords, weights, lengths }, [coords.buffer, weights.buffer, lengths.buffer]);
    } catch {
      self.postMessage({ id, error: true });
    }
  };
}

