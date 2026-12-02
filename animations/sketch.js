// Evolution in sketches: a sequence of pen drawings, from a galaxy onwards,
// drawn in tiny dark yellow dashes laid along their strokes,
// which stream from one drawing into the next.
//
//   import { mountEvolution } from './animations/sketch.js';
//   mountEvolution(document.getElementById('evolution'));
//
// The drawings are stroke-only SVGs listed in motifs/manifest.json. Each is
// read into polylines (svg.js) and dashes are laid along every stroke: more,
// thicker and darker ones where the pen pressed harder. A slowly turning field
// of dust surrounds them. Before every change the dashes of one drawing are
// paired with places in the next so that each travels a short way, and the GPU
// (sketch-gl.js) draws their whole flight. Changes overlap like a relay: each
// sweeps across a drawing, and the next sets off before the last has quite
// landed, so the flow never stops. In flight the dashes become grains of
// glittering dust that drift apart a little and float upwards before settling.
//
// The drawings play once. The last one then grows a little, settles and holds
// still; a click on it plays them all again from the first.

import { random, noise3, curl, clamp, smooth, reducedMotion, triangleSize, mountCanvas, animate, insideDistance } from './core.js';
import { parseSketch } from './svg.js';
import { createRenderer } from './sketch-gl.js';

// Warm bronze-ochre to pale gold: the heaviest lines first, the palest dust last.
export const YELLOW = ['#543f06', '#674e08', '#7b5e0a', '#8f6e0d', '#a37f10', '#b79114', '#caa418', '#dcb822'];

// How everything moves. Lengths are in stage units; a drawing is 200 units across.
const MOTION = {
  sweep: 0.36, // share of the time between changes that one takes to sweep across a drawing
  rest: 1.12, // share of that sweep each part of a drawing rests; just above 1 so every drawing briefly completes intact
  ramp: 0.34, // share of each flight spent speeding up, and again slowing down; dashes cruise in between
  swirl: 3.6, // units of swirl in mid flight
  twist: 0.22, // radians a drawing spirals about the centre in mid change, each way in turn
  scatter: 3.2, // units each grain wanders its own way in mid flight
  lift: 2.6, // units the grains float upwards in mid flight
  grain: 0.4, // share of its length a dash keeps in mid flight, where it is a grain of dust
  breath: 0.3, // units of drift at rest
  ripple: 0.45, // units a slow ripple moves every drawing by, so none ever stands still
  freq: 1 / 70, // swirl features per unit
  spin: 0.012, // radians per second the dust turns
};

const DEFAULTS = {
  motifs: new URL('./motifs/manifest.json', import.meta.url).href, // a manifest, or motifs already loaded
  speed: 1, // how fast it all plays (changes, rests, dust); the times here are at speed 1
  move: 3.6, // seconds from one change setting off to the next
  hold: 0, // extra seconds each part of a drawing rests, scaled by the drawing's own hold weight
  fit: 0.94, // share of the shorter side a drawing fills
  dash: null, // dash length in CSS px; by default as fine as the screen allows
  start: 0,
  still: null, // a drawing to show once, without motion
  gpu: true, // false draws on a 2D canvas, as where WebGL2 is missing
  seed: 1,
  onStage: null, // called with (index, title) as each drawing is at its fullest
  loop: false, // true starts again after the last drawing; otherwise it holds the last one until clicked
  dusk: 0, // with loop, extra seconds the dashes rest as drifting dust after the last drawing; null skips the dust
  zoom: 1.14, // how much the last drawing grows once it has formed, when the drawings don't loop
};

const STRIDE = 20; // floats per dash in a planned change, see sketch-gl.js
const MIN_FLIGHT = 0.4; // shortest flight, as a share of the time between changes
const CAP = 52000; // most dashes in one drawing; denser drawings get wider gaps
const CROSSFADE = 1.5; // seconds, between drawings when reduced motion is preferred
const GRID = 50; // cells across the stage, for keeping dust off the drawing
const HEADROOM = 1.05; // spare dashes when the densest drawing's count is foreseen from the manifest
const ZOOM_LEAD = 1.2; // seconds before the last drawing has fully landed that it starts to grow
const ZOOM_TIME = 4.5; // seconds it takes to grow, and to settle still
const UNZOOM_TIME = 3; // seconds it takes to shrink back when the drawings play again
const BLANK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"></svg>'; // stands in for a drawing that failed to load

// Loads the drawings a manifest lists, in order, as [{ title, slug, hold, dashes, text }].
// Each is read (into `sketch`) by the first animation that needs it, a slice
// per frame; a list can be passed to several animations, which share the reading.
export async function loadMotifs(url = DEFAULTS.motifs) {
  const { list, fetched } = await listMotifs(url);
  await fetched;
  return list;
}

// Lists the drawings a manifest names at once, with their `text` still null,
// and fetches them one after another, from drawing `first` round, so that the
// first arrives soonest and the rest follow in the order they are shown.
// `fetched` settles once every drawing is in.
async function listMotifs(url, first = 0) {
  const base = new URL(url, document.baseURI);
  const manifest = await (await fetch(base)).json();
  const list = (Array.isArray(manifest) ? manifest : manifest.motifs || manifest.items || [])
    .map((m, i) => ({ ...m, order: m.order ?? i + 1 }))
    .sort((a, b) => a.order - b.order)
    .map((m) => ({
      title: m.title || m.slug,
      slug: m.slug,
      hold: Number(m.hold) > 0 ? Number(m.hold) : 1, // how long the drawing rests, relative to the others
      dashes: Number(m.dashes) > 0 ? Number(m.dashes) : null, // how many dashes it takes, relative to the others
      file: new URL(m.file || m.svg || m.src || `${String(m.order).padStart(2, '0')}-${m.slug}.svg`, base),
      text: null,
      sketch: null,
    }));
  const ordered = list.map((_, k) => list[(((first + k) % list.length) + list.length) % list.length]);
  const loadOne = (m, background = false) => fetch(m.file)
    .then((response) => {
      if (!response.ok) throw new Error(`${response.status} for ${m.file}`);
      return response.text();
    })
    .then((text) => {
      m.text = text;
      if (background) parseSvgOffThread(m);
    }, (error) => {
      console.warn('Evolution sketches: could not load a drawing.', error);
      m.text = BLANK;
    });
  // Fetch the opening drawing first alone so it starts soonest, then pull the rest 3 at a time.
  const fetched = (ordered.length ? loadOne(ordered[0], false) : Promise.resolve()).then(() => {
    let cursor = 1;
    const lane = async () => {
      while (cursor < ordered.length) await loadOne(ordered[cursor++], true);
    };
    return Promise.all([lane(), lane(), lane()]);
  });
  return { list, fetched };
}

export function mountEvolution(el, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const calm = reducedMotion(); // then drawings crossfade in place instead of moving
  const flat = calm || o.still != null; // drawn on a plain 2D canvas
  const rand = random(o.seed * 7919);
  const noise = noise3(o.seed);
  const c2 = [0, 0];

  let motifs = null;
  let frame = null; // sizes for the current canvas
  let queue = [], samples = new Map();
  let N = 0, most = 0, dust = 0, cur = null, seeds = null, moves = [], job = null, ready = null, sampler = null;
  let target = o.start, last = o.start, phase = 'wait', t = 0, clock = 0, paused = false, syncMode = false;

  const ending = o.still == null && !o.loop; // whether the last drawing grows and holds
  // How much everything is enlarged about the centre, easing between two sizes.
  let zoom = { from: 1, to: 1, at: 0, for: 1 };
  let ended = false, frozen = false; // the last drawing has settled; and nothing has moved since
  const bleed = ending ? Math.max(0, (o.zoom - 1) / 2 + 0.02) : 0; // room around the stage for the last drawing to grow into
  const hadAriaHidden = el.getAttribute('aria-hidden');

  // With the GPU, its context and shaders are set up over the first frames
  // (see setup), so mounting costs the page almost nothing.
  let gpu = null, gpuAge = 0, wantGpu = !flat && o.gpu !== false;
  let surface = mountCanvas(el, build, wantGpu ? { context: 'webgl2', attributes: { antialias: false, premultipliedAlpha: true, depth: false, stencil: false, failIfMajorPerformanceCaveat: true }, defer: true, bleed } : { bleed });
  const onLost = (e) => {
    e.preventDefault();
    gpu = null;
    gpuAge = 0;
  };
  const onRestored = () => {
    gpu = null;
    gpuAge = 0;
    if (frame) build(frame.view);
  };
  if (wantGpu) {
    surface.view.canvas.addEventListener('webglcontextlost', onLost);
    surface.view.canvas.addEventListener('webglcontextrestored', onRestored);
  }
  const loop = o.still == null ? animate(el, tick) : null;
  // The animation sets off once its first drawing is in and the rest arrive
  // as it plays; `loaded` settles once all of them are in.
  const listed = Array.isArray(o.motifs) ? Promise.resolve({ list: o.motifs, fetched: Promise.resolve() })
    : o.still != null ? loadMotifs(o.motifs).then((list) => ({ list, fetched: Promise.resolve() }))
    : listMotifs(o.motifs, o.start);
  const loaded = listed.then(({ list, fetched }) => {
    motifs = list;
    if (frame) build(frame.view);
    return fetched.then(() => list);
  });
  loaded.catch((error) => console.warn('Evolution sketches: could not load the drawings.', error));
  surface.measure();

  // Sizes everything to the canvas and queues the drawings for sampling, which
  // happens a little per frame so a fresh page stays responsive.
  function build(view) {
    const box = { width: view.width / (1 + bleed * 2), height: view.height / (1 + bleed * 2) }; // the element's own size, CSS px
    const unit = (Math.min(box.width, box.height) * o.fit) / 200; // CSS px per stage unit
    const dash = o.dash || triangleSize(view.ratio) * 1.15; // dash length, CSS px
    // Without the GPU, longer gaps mean fewer dashes, which keeps the frame rate up.
    frame = { view, box, unit, dash, width: Math.max(1 / view.ratio, dash * 0.27), gap: wantGpu || flat ? 1 : 1.6 };
    samples = new Map();
    N = most = 0;
    moves = [];
    job = ready = sampler = null;
    phase = 'wait';
    frozen = false; // drawn again from the start; a drawing that had settled settles again at once
    const size = ended ? o.zoom : 1;
    zoom = { from: size, to: size, at: 0, for: 1 };
    if (!motifs) return;
    target = last = ((target % motifs.length) + motifs.length) % motifs.length;
    queue = o.still == null ? motifs.map((_, s) => (target + s) % motifs.length) : [o.still];
    if (o.still != null) {
      prepare(Infinity);
      drawStatic([[samples.get(o.still), 1]]);
    }
  }

  // Reads and samples queued drawings for about `budget` ms, a slice at a time.
  function prepare(budget) {
    const t0 = performance.now();
    do {
      if (!sampler) {
        if (!queue.length || (!motifs[queue[0]].sketch && motifs[queue[0]].text == null)) return; // the next drawing hasn't arrived yet
        const s = queue.shift();
        sampler = { s, steps: sample(motifs[s], random(o.seed + s * 101)) };
      }
      const step = sampler.steps.next();
      if (step.done) {
        samples.set(sampler.s, step.value);
        sampler = null;
      }
    } while (performance.now() - t0 < budget);
  }

  // Sets up the GPU: the context on the first frame, after the page has
  // painted, then the shaders, which build in the background. True once it
  // can draw (or when it isn't used); falls back to 2D if it can't.
  function setup() {
    if (!wantGpu) return true;
    if (!gpu) {
      const gl = surface.acquire();
      gpu = gl && createRenderer(gl, YELLOW);
      gpuAge = 0;
      return gpu ? false : fallback();
    }
    // Give the build a few frames before asking: where the browser can't
    // tell without waiting, asking waits for the build to finish.
    if (gpuAge++ < 3) return false;
    if (gpu.ready) return true;
    return gpu.failed ? fallback() : false;
  }

  function fallback() {
    wantGpu = false;
    gpu = null;
    surface.destroy();
    surface = mountCanvas(el, build, { bleed });
    surface.measure();
    return true;
  }

  // Reads a drawing if no animation has yet, then lays dashes along every
  // stroke; one too dense for CAP dashes, or once the animation has set off
  // for the dashes it has, is laid again with wider gaps.
  // A generator that pauses between slices of the work.
  function* sample(motif, rnd) {
    if (!motif.sketch) {
      motif.sketch = yield* parseSketch(motif.text);
      motif.text = '';
    }
    const sketch = motif.sketch, scale = 200 / Math.max(sketch.width, sketch.height);
    for (let spread = 1; ; ) {
      const p = yield* lay(sketch, scale, (frame.dash * frame.gap * spread) / frame.unit, rnd);
      const cap = most || CAP;
      if (p.n <= cap || spread > 8) return yield* withDust(p, rnd);
      spread *= (p.n / cap) * 1.02;
    }
  }

  // Places for dust around a drawing: a faint galaxy that gathers close to the
  // drawing like an aura but keeps off its lines.
  function* withDust(p, rnd) {
    const cell = 200 / GRID, taken = new Uint8Array(GRID * GRID);
    for (let j = 0; j < p.n; j++) {
      const gx = Math.floor((p.x[j] + 100) / cell), gy = Math.floor((p.y[j] + 100) / cell);
      if (gx >= 0 && gy >= 0 && gx < GRID && gy < GRID) taken[gy * GRID + gx] = 1;
    }
    const free = taken.map((v) => 1 - v);
    const away = insideDistance(free, GRID, GRID); // in cells
    const pool = 6000;
    p.dust = new Float32Array(pool * 2);
    for (let j = 0; j < pool; j++) {
      if (j % 2000 === 1999) yield;
      let x, y;
      for (let tries = 0; tries < 40; tries++) {
        [x, y] = galaxy(rnd);
        const gx = Math.floor((x + 100) / cell), gy = Math.floor((y + 100) / cell);
        const d = gx >= 0 && gy >= 0 && gx < GRID && gy < GRID ? away[gy * GRID + gx] * cell : 99;
        if (d > 5 && rnd() < 0.45 + 0.55 * Math.exp(-(d - 5) / 16)) break;
      }
      p.dust[j * 2] = x;
      p.dust[j * 2 + 1] = y;
    }
    return p;
  }

  // Lays out a drawing for all N dashes: its own, a halo of dust around it, and
  // any dashes left over hidden among its lines.
  function arrange(s, rnd) {
    if (s === motifs.length) return scattered(rnd);
    const p = samples.get(s);
    const m = p.n, motes = Math.min(N - m, dust), out = layout(N), pool = p.dust.length / 2;
    for (let j = 0; j < N; j++) {
      if (j < m) {
        out.x[j] = p.x[j]; out.y[j] = p.y[j]; out.z[j] = p.z[j]; out.w[j] = 0;
        out.s[j] = p.s[j]; out.c[j] = p.c[j]; out.a[j] = p.a[j];
      } else if (j < m + motes) {
        const q = Math.floor(rnd() * pool), x = p.dust[q * 2], y = p.dust[q * 2 + 1];
        out.x[j] = Math.hypot(x, y);
        out.y[j] = Math.atan2(y, x) - MOTION.spin * clock;
        out.z[j] = 0.6;
        out.w[j] = 1;
        // mostly short motes, with the odd longer streak of a star
        const star = rnd() < 0.04;
        out.s[j] = star ? 1 + rnd() * 0.5 : 0.35 + rnd() * 0.4;
        out.c[j] = star ? 7 : 5 + Math.floor(rnd() * 3);
        out.a[j] = 0;
      } else {
        const q = Math.floor(rnd() * m);
        out.x[j] = p.x[q]; out.y[j] = p.y[q]; out.z[j] = p.z[q]; out.w[j] = 0;
        out.s[j] = 0; out.c[j] = p.c[q]; out.a[j] = p.a[q];
      }
    }
    return out;
  }

  // Every dash as drifting dust, between the last drawing and the first.
  function scattered(rnd) {
    const out = layout(N);
    for (let j = 0; j < N; j++) {
      const [x, y] = galaxy(rnd);
      out.x[j] = Math.hypot(x, y) * (1 + rnd() * 0.15);
      out.y[j] = Math.atan2(y, x) - MOTION.spin * clock;
      out.z[j] = 0.6;
      out.w[j] = 1;
      const star = rnd() < 0.04;
      out.s[j] = star ? 1 + rnd() * 0.5 : 0.35 + rnd() * 0.45;
      out.c[j] = star ? 7 : 4 + Math.floor(rnd() * 4);
    }
    return out;
  }

  const width = () => MOTION.sweep * o.move; // seconds a change takes to sweep across a drawing
  // Seconds from the change towards stop `s` setting off to the next, and how
  // long each part of it rests: both grow with the stop's own extra rest.
  const period = (s) => o.move + rest(s);
  const pause = (s) => MOTION.rest * width() + rest(s);

  // Sets when each dash of a layout will set off in the change that leaves
  // it towards stop `s`: when that change's sweep reaches it, drifting along
  // a calm prevailing breeze that shifts gently with every drawing. Dust sets off at random.
  function sweep(l, s, rnd) {
    const W = width(), dir = -0.18 + Math.sin(s * 1.7 + 0.4) * 0.55, dx = Math.cos(dir), dy = Math.sin(dir);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < N; i++) {
      if (l.w[i]) continue;
      const v = l.x[i] * dx + l.y[i] * dy;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    for (let i = 0; i < N; i++) {
      l.d[i] = l.w[i] ? W * rnd() : W * (((l.x[i] * dx + l.y[i] * dy - lo) / (hi - lo || 1)) * 0.8 + rnd() * 0.2);
    }
  }

  // Plans the change to stop `s`, pairing every dash with a place in it.
  // Offloads KD-partition pairing to a background Worker during live play.
  function* planning(s) {
    const rnd = random(o.seed + s * 977 + Math.round(clock * 10));
    const next = arrange(s, rnd);
    let [ax, ay] = positions(cur, clock), [bx, by] = positions(next, clock);
    let match = null;
    const offloaded = !syncMode && pairOffThread(ax, ay, bx, by, (res) => {
      match = res.match;
      ax = res.ax; ay = res.ay; bx = res.bx; by = res.by;
    });
    if (offloaded) {
      while (!match) yield;
    } else {
      match = yield* pairing(ax, ay, bx, by);
    }
    const after = layout(N); // where each dash rests once it has landed
    let travel = 0;
    for (let i = 0; i < N; i++) {
      const j = match[i];
      travel += Math.hypot(bx[j] - ax[i], by[j] - ay[i]);
      for (const key of 'xyzwsca') after[key][i] = next[key][j];
    }
    yield;
    // Each dash sets off when this change's sweep reaches it, and lands in the
    // order it will set off in the next change, a little before it does: so
    // every part of a drawing rests the same short while, the next change
    // sweeps in before this one has quite landed, and the flow never stops.
    // The last drawing lands as if another were to follow.
    sweep(after, following(s) ?? s + 1, rnd);
    const P = period(s), lead = pause(s);
    const data = new Float32Array(N * STRIDE), arrive = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const j = match[i], at = i * STRIDE;
      arrive[i] = Math.max(P + after.d[i] - lead, cur.d[i] + MIN_FLIGHT * P);
      data[at] = cur.x[i]; data[at + 1] = cur.y[i]; data[at + 2] = cur.z[i]; data[at + 3] = cur.w[i];
      data[at + 4] = next.x[j]; data[at + 5] = next.y[j]; data[at + 6] = next.z[j]; data[at + 7] = next.w[j];
      data[at + 8] = cur.s[i]; data[at + 9] = next.s[j]; data[at + 10] = cur.c[i]; data[at + 11] = next.c[j];
      data[at + 12] = cur.a[i]; data[at + 13] = next.a[j]; data[at + 14] = seeds[i];
      data[at + 16] = cur.d[i]; data[at + 17] = arrive[i];
    }
    // Drawings that rhyme barely move, so they melt into each other calmly;
    // far-apart ones get the full swirl.
    return { stage: s, data, arrive, after, swirl: clamp(travel / N / 32, 0.3, 1.1) };
  }

  // Works on a plan for up to `budget` ms; returns the move once it is ready.
  function work(budget) {
    const t0 = performance.now();
    for (;;) {
      const step = job.next();
      if (step.done) {
        job = null;
        return step.value;
      }
      if (performance.now() - t0 > budget) return null;
    }
  }

  // Sets a planned change off at clock time S (with reduced motion, just the change of drawing).
  function startMove(move, S) {
    if (!calm && moves.length && o.onStage) o.onStage(target, motifs[target]?.title ?? ''); // the drawing at its fullest
    last = target;
    target = move.stage;
    if (calm) {
      phase = 'move';
      t = 0;
      if (ending && following(target) == null) zoomTo(o.zoom, S, CROSSFADE);
      return;
    }
    const P = period(move.stage), data = move.data;
    let end = 0;
    for (let i = 0; i < N; i++) {
      const at = i * STRIDE;
      // A dash shows in this change from when it landed in the last one, and
      // never sets off before that.
      const shown = Math.max(cur.arrive[i] - S, -1e6);
      const depart = Math.max(data[at + 16], shown);
      const arrive = Math.max(move.arrive[i], depart + MIN_FLIGHT * P);
      data[at + 16] = depart;
      data[at + 17] = arrive;
      data[at + 18] = shown;
      move.after.arrive[i] = S + arrive;
      if (arrive > end) end = arrive;
    }
    move.S = S;
    move.end = end; // seconds from its start until its last dash has landed
    // the last drawing grows as its last dashes land
    if (ending && following(move.stage) == null) zoomTo(o.zoom, S + end - ZOOM_LEAD, ZOOM_TIME);
    move.twist = MOTION.twist * move.swirl * (move.stage % 2 ? 1 : -1);
    // The newest change takes the buffer the oldest one used.
    const newest = moves[moves.length - 1];
    move.slot = newest ? 1 - newest.slot : 0;
    if (gpu) gpu.load(move.slot, data, N);
    moves = newest ? [newest, move] : [move];
    cur = move.after;
    phase = 'run';
  }

  function tick(dt, render = true) {
    if (!frame || !motifs || frozen) return;
    if (!setup()) {
      prepare(6); // read and sample drawings while the GPU gets ready
      return;
    }
    // sampling runs lighter while a change plays, unless that change waits on it
    const startup = !moves.length;
    if (queue.length || sampler) prepare(phase === 'run' && sampled(following(target)) ? 4 : startup ? 12 : 8);
    if (phase === 'wait') {
      if (!capacity()) return render && draw();
      start();
    }
    if (phase === 'plan') {
      // A change started out of turn (the first one, or a jump) is planned a slice per frame too.
      if (job) ready = work(startup ? 12 : 8);
      if (!ready) return render && draw();
      // a last drawing that had already settled, drawn again after a resize, is there at once
      startMove(ready, ended && following(ready.stage) == null ? clock - 1000 : clock);
      ready = null;
    }
    if (!paused) {
      // Reduced motion keeps its own slow pace.
      const step = calm ? dt : dt * o.speed;
      t += step;
      clock += step;
      if (calm) {
        if (phase === 'move' && t >= CROSSFADE) {
          phase = 'hold';
          t = 0;
          if (o.onStage) o.onStage(target, motifs[target]?.title ?? '');
        } else if (phase === 'hold' && t >= 8 && sampled(following(target))) startMove({ stage: following(target) }, clock);
        else if (phase === 'hold' && following(target) == null && clock >= zoom.at + zoom.for) return settle();
      } else {
        // The next change is planned while this one plays, and sets off on time.
        const current = moves[moves.length - 1];
        if (!ready && !job && sampled(following(target))) job = planning(following(target));
        if (job) ready = work(4);
        if (ready && clock >= current.S + period(current.stage)) {
          startMove(ready, Math.max(current.S + period(current.stage), clock - step));
          ready = null;
        }
        // once the last drawing has landed and grown, it holds still
        if (following(current.stage) == null && clock >= current.S + current.end && clock >= zoom.at + zoom.for) return settle();
      }
    }
    if (render) draw();
  }

  // Eases the zoom from where it is now to `to`, from clock time `at` over `time` seconds.
  function zoomTo(to, at, time) {
    zoom = { from: zoomNow(), to, at, for: time };
  }
  function zoomNow() {
    return zoom.from + (zoom.to - zoom.from) * smooth(clamp((clock - zoom.at) / zoom.for, 0, 1));
  }

  // The last drawing has formed and grown: it is drawn one last time, quite
  // still, and becomes keyboard- and click-accessible to replay.
  function settle() {
    ended = frozen = true;
    draw();
    el.style.cursor = 'pointer';
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', 'Replay evolution drawings');
    el.removeAttribute('aria-hidden');
  }

  function clearReplayAttrs() {
    el.style.cursor = '';
    el.removeAttribute('tabindex');
    el.removeAttribute('role');
    el.removeAttribute('aria-label');
    if (hadAriaHidden != null) el.setAttribute('aria-hidden', hadAriaHidden);
  }

  // Plays the drawings again from the first, as the last one shrinks back.
  function replay() {
    if (!ended || !N || phase === 'wait') return;
    ended = frozen = false;
    clearReplayAttrs();
    zoomTo(1, clock, calm ? CROSSFADE : UNZOOM_TIME);
    if (calm) return startMove({ stage: 0 }, clock);
    ready = null;
    job = planning(0);
    phase = 'plan';
  }
  const onKey = (e) => {
    if (ended && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      replay();
    }
  };
  if (ending) {
    el.addEventListener('click', replay);
    el.addEventListener('keydown', onKey);
  }

  // The stop after `s`: the next drawing; after the last one, none, or when
  // looping a spell of drifting dust (stop motifs.length) from which the first
  // gathers again.
  function following(s) {
    const M = motifs.length;
    if (s >= M) return 0;
    if (s < M - 1) return s + 1;
    if (!o.loop) return null;
    return o.dusk != null && !calm ? M : 0;
  }

  // How long stop `s` rests: the drawing's own share of the hold, or the dust's spell.
  function rest(s) {
    if (s >= motifs.length) return o.dusk;
    const weight = Number(motifs[s].hold);
    return o.hold * (weight > 0 ? weight : 1);
  }

  // Whether stop `s` is ready to be planned: dust always is, a drawing once sampled; no stop never is.
  const sampled = (s) => s != null && (s >= motifs.length || samples.has(s));

  // How many dashes the densest drawing will take, or 0 while that can't yet
  // be told. Where the manifest gives every drawing's relative count, the
  // first drawing tells it, and the animation need not wait for the rest;
  // otherwise it waits until all are sampled.
  function capacity() {
    const first = samples.get(target);
    if (!first) return 0;
    let known = 0;
    for (const p of samples.values()) known = Math.max(known, p.n);
    const counts = motifs.map((m) => m.dashes);
    if (counts.every((n) => n > 0)) return Math.max(known, Math.ceil(((first.n * Math.max(...counts)) / counts[target]) * HEADROOM));
    return queue.length || sampler ? 0 : known;
  }

  // The first move: from visible ambient golden dust into the first drawing.
  function start() {
    most = capacity();
    // a drawing half laid for the old cap is laid again for this one
    if (sampler) {
      queue.unshift(sampler.s);
      sampler = null;
    }
    dust = clamp(Math.round(most * 0.08), 400, 4000);
    N = most + dust;
    seeds = Float32Array.from({ length: N }, () => rand());
    cur = layout(N);
    const ambient = Math.round(N * 0.22);
    for (let i = 0; i < N; i++) {
      const [x, y] = galaxy(rand);
      cur.x[i] = Math.hypot(x, y) * 1.15;
      cur.y[i] = Math.atan2(y, x);
      cur.z[i] = 0.6;
      cur.w[i] = 1;
      cur.s[i] = i < ambient ? 0.38 + rand() * 0.36 : 0;
      cur.c[i] = 5 + Math.floor(rand() * 3);
      cur.d[i] = width() * 0.35 * rand();
    }
    ready = null;
    cpu.ready = false;
    if (calm) return startMove({ stage: target }, clock);
    job = planning(target);
    phase = 'plan';
  }

  function draw() {
    const { view, box } = frame;
    // Everything grows about the centre, and is clipped to the element's box grown alike.
    const z = zoomNow(), cx = view.width / 2, cy = view.height / 2;
    const clip = [cx - (box.width * z) / 2, cy - (box.height * z) / 2, box.width * z, box.height * z];
    // and as the last drawing grows, its gentle ripple dies away so that it settles quite still
    const settling = ending && o.zoom !== 1 ? clamp((z - 1) / (o.zoom - 1), 0, 1) : 0;
    if (calm) {
      if (phase === 'wait') return;
      const f = phase === 'move' ? smooth(clamp(t / CROSSFADE, 0, 1)) : 1;
      return drawStatic(f < 1 ? [[samples.get(last), 1 - f], [samples.get(target), f]] : [[samples.get(target), 1]], z, clip);
    }
    // The newest change, and the one before it until its last dashes have landed.
    const batches = moves.map((m, k) => ({
      slot: m.slot,
      u_time: clock - m.S,
      u_retired: k < moves.length - 1 ? 1 : 0,
      u_swirl: MOTION.swirl * m.swirl,
      u_twist: m.twist,
    }));
    const zw = Math.sqrt(z);
    if (gpu) {
      gpu.draw(view, {
        u_clock: clock,
        u_step: o.speed / 60,
        u_ramp: MOTION.ramp,
        u_breath: MOTION.breath * (1 - settling),
        u_ripple: MOTION.ripple * (1 - settling),
        u_freq: MOTION.freq,
        u_spin: MOTION.spin,
        u_scatter: MOTION.scatter,
        u_lift: MOTION.lift,
        u_grain: MOTION.grain,
        u_centre: [cx, cy],
        u_view: [view.width, view.height],
        u_ratio: view.ratio,
        u_scale: frame.unit * z,
        u_length: (frame.dash / 2) * z,
        u_width: (frame.width / 2) * zw,
      }, batches, clip);
      return;
    }
    drawMoving(batches, z, clip, 1 - settling);
  }

  // The same flight as the GPU's, worked out here when WebGL2 isn't available.
  const cpu = { x: null, y: null, a: null, s: null, z: null, c: null, px: null, py: null, mode: null, ready: false };
  function drawMoving(batches, zoomed, clip, alive) {
    const { ctx, width: w, height: h } = surface.view;
    ctx.clearRect(0, 0, w, h);
    if (!N) return;
    if (!cpu.x || cpu.x.length !== N) {
      for (const key of ['x', 'y', 'a', 's', 'z', 'px', 'py']) cpu[key] = new Float32Array(N);
      cpu.c = new Uint8Array(N);
      cpu.mode = new Uint8Array(N);
      cpu.ready = false;
    }
    const unit = frame.unit * zoomed, cx = w / 2, cy = h / 2;
    if (!moves.length) {
      if (!cur) return;
      cpu.s.fill(0);
      for (let i = 0; i < N; i++) {
        if (cur.s[i] <= 0) continue;
        const th = cur.y[i] + MOTION.spin * clock;
        const x = Math.cos(th) * cur.x[i], y = Math.sin(th) * cur.x[i];
        cpu.x[i] = cx + x * unit;
        cpu.y[i] = cy + y * unit;
        cpu.a[i] = th + Math.PI / 2;
        cpu.s[i] = cur.s[i];
        cpu.z[i] = cur.z[i];
        cpu.c[i] = cur.c[i];
        cpu.mode[i] = 1;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(...clip);
      ctx.clip();
      drawDashes(ctx, N, cpu, frame.dash * zoomed, frame.width * Math.sqrt(zoomed));
      ctx.restore();
      return;
    }
    cpu.s.fill(0);
    batches.forEach(({ u_time: local, u_retired: retired, u_swirl: swirl, u_twist: twist }, batch) => {
      const data = moves[batch].data;
      for (let i = 0; i < N; i++) {
        const d = i * STRIDE;
        if (local < data[d + 18] || (retired && local >= data[d + 17])) continue;
        const u = clamp((local - data[d + 16]) / Math.max(data[d + 17] - data[d + 16], 0.001), 0, 1), e = ease(u);
        place(data, d, clock);
        const fx = at[0], fy = at[1];
        place(data, d + 4, clock);
        let x = fx + (at[0] - fx) * e, y = fy + (at[1] - fy) * e;
        const mid = Math.sin(Math.PI * u), amp = MOTION.breath * alive + swirl * mid;
        if (amp > 0) {
          curl(noise, x * MOTION.freq, y * MOTION.freq, clock * 0.08, c2);
          x += c2[0] * amp;
          y += c2[1] * amp;
        }
        // each grain drifts its own slow loop, a little upwards, like dust in a sunbeam
        const seed = data[d + 14], kk = (seed * 91.7) % 1, turn = seed * Math.PI * 14 + clock * (0.25 + 0.35 * kk), m2 = mid * mid;
        x += Math.cos(turn) * MOTION.scatter * (0.35 + 0.65 * kk) * m2;
        y += (Math.sin(turn) * MOTION.scatter * (0.35 + 0.65 * kk) - MOTION.lift * (0.4 + ((seed * 53.3) % 1))) * m2;
        // a slow ripple runs through every drawing, so even a finished one never stands still
        const wx = Math.sin(y * 0.11 + clock * 1.3) * MOTION.ripple * alive, wy = Math.sin(x * 0.13 - clock * 1.1) * MOTION.ripple * alive;
        x += wx;
        y += wy;
        const a = (twist * mid) / (1 + (x * x + y * y) / 3600);
        const rx = x * Math.cos(a) - y * Math.sin(a);
        y = cy + (x * Math.sin(a) + y * Math.cos(a)) * unit;
        x = cx + rx * unit;
        const isDust = (u < 0.5 ? data[d + 3] : data[d + 7]) > 0.5;
        const rest = isDust ? Math.atan2(y - cy, x - cx) + Math.PI / 2 : data[d + 12] + halfTurn(data[d + 13] - data[d + 12]) * e;
        if (!cpu.ready) {
          cpu.a[i] = rest;
        } else {
          const vx = x - cpu.px[i], vy = y - cpu.py[i];
          cpu.a[i] = vx * vx + vy * vy > 0.04 ? cpu.a[i] + halfTurn(Math.atan2(vy, vx) - cpu.a[i]) * 0.3 : cpu.a[i] + halfTurn(rest - cpu.a[i]) * 0.1;
        }
        cpu.px[i] = cpu.x[i] = x;
        cpu.py[i] = cpu.y[i] = y;
        const flying = smooth(clamp(mid / 0.6, 0, 1));
        const twinkle = 0.65 + 0.35 * Math.sin(clock * (1.3 + seed * 1.7) + seed * Math.PI * 2);
        const glint = Math.max(0, Math.sin(clock * (0.9 + ((seed * 17) % 1) * 1.3) + seed * 63)) ** 24 * flying;
        cpu.s[i] = (data[d + 8] + (data[d + 9] - data[d + 8]) * e) * (isDust ? twinkle : 1) * (1 + (MOTION.grain - 1) * flying) * (1 + 1.45 * glint);
        cpu.z[i] = (data[d + 2] + (data[d + 6] - data[d + 2]) * e) * (1 + 0.8 * glint);
        cpu.c[i] = u < 0.5 ? data[d + 10] : data[d + 11];
        cpu.mode[i] = glint > 0.25 ? 2 : isDust || flying > 0.35 ? 1 : 0;
      }
    });
    cpu.ready = true;
    ctx.save();
    ctx.beginPath();
    ctx.rect(...clip);
    ctx.clip();
    drawDashes(ctx, N, cpu, frame.dash * zoomed, frame.width * Math.sqrt(zoomed));
    ctx.restore();
  }

  // Draws drawings held still, each at an opacity: [[sample, alpha], ...],
  // enlarged by `zoomed` and inside `clip` if given.
  function drawStatic(layers, zoomed = 1, clip = null) {
    const { ctx, width, height } = surface.view;
    const unit = frame.unit * zoomed;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(...clip);
      ctx.clip();
    }
    for (const [p, alpha] of layers) {
      if (!p) continue;
      const still = {
        x: Float32Array.from(p.x, (v) => width / 2 + v * unit),
        y: Float32Array.from(p.y, (v) => height / 2 + v * unit),
        a: p.a, z: p.z, c: p.c, s: p.s,
      };
      ctx.globalAlpha = alpha;
      drawDashes(ctx, p.n, still, frame.dash * zoomed, frame.width * Math.sqrt(zoomed));
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  return {
    loaded,
    get stage() {
      return target;
    },
    get titles() {
      return motifs ? motifs.map((m) => m.title) : [];
    },
    go(index) {
      if (!N || !motifs) return;
      if (ended) {
        ended = frozen = false;
        clearReplayAttrs();
        zoomTo(1, clock, calm ? CROSSFADE : UNZOOM_TIME);
      }
      const s = ((index % motifs.length) + motifs.length) % motifs.length;
      if (!samples.has(s) && !motifs[s].sketch && motifs[s].text == null) return; // not here yet
      if (!samples.has(s)) samples.set(s, finish(sample(motifs[s], random(o.seed + s * 101))));
      ready = null;
      if (calm) return startMove({ stage: s }, clock);
      job = planning(s);
      phase = 'plan';
    },
    pause() {
      paused = true;
    },
    play() {
      paused = false;
    },
    // Runs the animation forward by `seconds` at once (for previews and tests).
    advance(seconds) {
      syncMode = true;
      try {
        for (let s = 0; s < seconds; s += 1 / 60) tick(1 / 60, false);
      } finally {
        syncMode = false;
      }
      if (frame && motifs) draw();
    },
    // Whether the last drawing has formed and holds still.
    get ended() {
      return ended;
    },
    replay,
    destroy() {
      if (ending) {
        el.removeEventListener('click', replay);
        el.removeEventListener('keydown', onKey);
      }
      surface.view.canvas.removeEventListener('webglcontextlost', onLost);
      surface.view.canvas.removeEventListener('webglcontextrestored', onRestored);
      clearReplayAttrs();
      if (loop) loop.destroy();
      gpu?.destroy?.();
      surface.destroy();
    },
  };
}

// Dashes along every stroke of a drawing, `step` stage units apart on its lightest
// lines. A generator that pauses every so often.
function* lay(sketch, scale, step, rnd) {
  const cx = sketch.width / 2, cy = sketch.height / 2;
  const x = [], y = [], a = [], z = [], s = [], c = [];
  let done = 0;
  for (const { points, weight } of sketch.lines) {
    done += points.length;
    if (done > 40000) {
      done = 0;
      yield;
    }
    const w = clamp(weight, 0.5, 4);
    // Like the dragonfly's engraving: one dash width throughout, fine lines as
    // open rows of dashes, heavier ones packed tight into near-solid strokes.
    const gap = step * clamp(1.35 - 0.24 * (w - 1), 0.85, 1.5);
    const thick = 1 + 0.2 * (w - 1);
    const shade = clamp(3.6 - 0.6 * (w - 1), 1, 5);
    // a little unevenness, as from a hand: fine lines wobble, every dash differs in length
    const wobble = w < 1.6 ? 0.22 : 0;
    const put = (px, py, angle) => {
      const off = (rnd() - 0.5) * wobble;
      x.push(px - Math.sin(angle) * off);
      y.push(py + Math.cos(angle) * off);
      a.push(angle + (rnd() - 0.5) * 0.12);
      z.push(thick);
      s.push(0.85 + rnd() * 0.3);
      c.push(clamp(Math.round(shade + (rnd() - 0.5) * 1.2), 0, 6));
    };
    let along = rnd() * gap, total = 0, placed = 0;
    for (let i = 2; i < points.length; i += 2) {
      const x0 = (points[i - 2] - cx) * scale, y0 = (points[i - 1] - cy) * scale;
      const x1 = (points[i] - cx) * scale, y1 = (points[i + 1] - cy) * scale;
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (!len) continue;
      const angle = Math.atan2(y1 - y0, x1 - x0);
      while (along <= total + len) {
        const t = (along - total) / len;
        put(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, angle);
        placed++;
        along += gap * (0.9 + rnd() * 0.2);
      }
      total += len;
    }
    // a stroke too short for its spacing still gets a dash, across its ends
    if (!placed && total > gap * 0.25) {
      const n = points.length;
      const x0 = (points[0] - cx) * scale, y0 = (points[1] - cy) * scale, x1 = (points[n - 2] - cx) * scale, y1 = (points[n - 1] - cy) * scale;
      put((x0 + x1) / 2, (y0 + y1) / 2, Math.atan2(y1 - y0, x1 - x0));
    }
  }
  return { n: x.length, x: Float32Array.from(x), y: Float32Array.from(y), a: Float32Array.from(a), z: Float32Array.from(z), s: Float32Array.from(s), c: Uint8Array.from(c) };
}

// Fills dashes (centre x/y, angle a, length factor s, thickness z, colour c) in one path per colour.
function drawDashes(ctx, n, d, length, width) {
  const L = length / 2, W = width / 2;
  const quad = (i) => {
    const ca = Math.cos(d.a[i]), sa = Math.sin(d.a[i]);
    const ls = L * d.s[i], wz = W * d.z[i];
    const ux = ca * ls, uy = sa * ls;
    const vx = -sa * wz, vy = ca * wz;
    const px = d.x[i], py = d.y[i];
    ctx.moveTo(px - ux - vx, py - uy - vy);
    ctx.lineTo(px + ux - vx, py + uy - vy);
    ctx.lineTo(px + ux + vx, py + uy + vy);
    ctx.lineTo(px - ux + vx, py - uy + vy);
    ctx.closePath();
  };
  const baseAlpha = ctx.globalAlpha;
  const pass = (mode, alpha) => {
    ctx.globalAlpha = baseAlpha * alpha;
    for (let k = 0; k < YELLOW.length; k++) {
      let any = false;
      for (let i = 0; i < n; i++) {
        if (d.c[i] !== k || d.s[i] < 0.02 || (d.mode && d.mode[i] !== mode)) continue;
        if (!any) {
          ctx.beginPath();
          any = true;
        }
        quad(i);
      }
      if (any) {
        ctx.fillStyle = YELLOW[k];
        ctx.fill();
      }
    }
  };
  pass(0, 1);
  if (d.mode) {
    pass(1, 0.62);
    let anyGlint = false;
    for (let i = 0; i < n; i++) {
      if (d.mode[i] === 2 && d.s[i] >= 0.02) {
        if (!anyGlint) {
          ctx.beginPath();
          anyGlint = true;
        }
        quad(i);
      }
    }
    if (anyGlint) {
      ctx.globalAlpha = baseAlpha * 0.9;
      ctx.fillStyle = '#d18f05';
      ctx.fill();
    }
  }
  ctx.globalAlpha = baseAlpha;
}

// A dash looks the same turned half way round, so angles only matter modulo pi.
function halfTurn(d) {
  return d - Math.PI * Math.floor(d / Math.PI + 0.5);
}

// Runs a generator to its end and returns what it returns.
function finish(steps) {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

// Where every dash rests, and how: x, y (or radius and angle for dust),
// thickness, dust flag, length, colour and angle; plus when it sets off in the
// change that leaves this layout (d, seconds from that change's start) and
// when it landed here (arrive, clock seconds).
function layout(n) {
  const f = () => new Float32Array(n);
  return { x: f(), y: f(), z: f(), w: f(), s: f(), c: new Uint8Array(n), a: f(), d: f(), arrive: new Float64Array(n).fill(-Infinity) };
}

// Speeds up over the first `ramp` of a flight, cruises, and slows down over the last.
function ease(u) {
  const a = MOTION.ramp, v = 1 / (1 - a);
  if (u < a) return (v * u * u) / (2 * a);
  if (u > 1 - a) return 1 - (v * (1 - u) * (1 - u)) / (2 * a);
  return v * (u - a / 2);
}

// Where each dash of a layout is at `clock`, in stage units (dust has orbited on).
function positions(l, clock) {
  const n = l.x.length, x = new Float32Array(n), y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (l.w[i]) {
      const a = l.y[i] + MOTION.spin * clock;
      x[i] = Math.cos(a) * l.x[i];
      y[i] = Math.sin(a) * l.x[i];
    } else {
      x[i] = l.x[i];
      y[i] = l.y[i];
    }
  }
  return [x, y];
}

// Where one end of a planned move is at a moment, into `at`: drawings stay put, dust orbits.
const at = [0, 0];
function place(d, i, clock) {
  if (d[i + 3] < 0.5) {
    at[0] = d[i];
    at[1] = d[i + 1];
  } else {
    const a = d[i + 1] + MOTION.spin * clock;
    at[0] = Math.cos(a) * d[i];
    at[1] = Math.sin(a) * d[i];
  }
}

// A point of a faint two-armed galaxy, in stage units from the centre.
function galaxy(rnd) {
  const r = 12 + -Math.log(1 - rnd() * 0.97) * 34;
  const arm = rnd() < 0.5 ? 0 : Math.PI;
  const a = arm + Math.log(r / 10) * 2.1 + (rnd() - 0.5) * (0.9 + r / 90);
  const rr = Math.min(r, 128) * (0.94 + rnd() * 0.12);
  return [Math.cos(a) * rr, Math.sin(a) * rr * 0.92];
}

// Pairs two equal-sized point sets so nearby points go to nearby places, a
// quick stand-in for optimal transport: both sets are halved again and again
// across their widest direction, and matching halves are paired. A generator
// that pauses every so often; it returns match, where a[i] pairs with b[match[i]].
function* pairing(ax, ay, bx, by) {
  const n = ax.length;
  const A = new Int32Array(n), B = new Int32Array(n), match = new Int32Array(n);
  for (let i = 0; i < n; i++) A[i] = B[i] = i;
  // every point's position across, down and along both diagonals
  const pa = [ax, ay, new Float32Array(n), new Float32Array(n)], pb = [bx, by, new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    pa[2][i] = ax[i] + ay[i];
    pa[3][i] = ax[i] - ay[i];
    pb[2][i] = bx[i] + by[i];
    pb[3][i] = bx[i] - by[i];
  }
  const reach = [1, 1, Math.SQRT1_2, Math.SQRT1_2];
  const stack = new Int32Array(256);
  let top = 0, done = 0;
  stack[top++] = 0;
  stack[top++] = n;
  while (top) {
    const hi = stack[--top], lo = stack[--top];
    if (hi - lo === 1) {
      match[A[lo]] = B[lo];
      continue;
    }
    // let the page breathe now and then
    done += hi - lo;
    if (done > 6000) {
      done = 0;
      yield;
    }
    let best = 0, widest = -1;
    for (let d = 0; d < 4; d++) {
      const ka = pa[d], kb = pb[d];
      let min = Infinity, max = -Infinity;
      for (let i = lo; i < hi; i++) {
        const va = ka[A[i]], vb = kb[B[i]];
        if (va < min) min = va;
        if (va > max) max = va;
        if (vb < min) min = vb;
        if (vb > max) max = vb;
      }
      if ((max - min) * reach[d] > widest) {
        widest = (max - min) * reach[d];
        best = d;
      }
    }
    const mid = (lo + hi) >> 1;
    select(A, pa[best], lo, hi, mid);
    select(B, pb[best], lo, hi, mid);
    stack[top++] = lo;
    stack[top++] = mid;
    stack[top++] = mid;
    stack[top++] = hi;
  }
  return match;
}

// Reorders idx[lo..hi) so idx[k] holds the k-th smallest key, smaller keys before it.
function select(idx, key, lo, hi, k) {
  let l = lo, r = hi - 1;
  while (r > l) {
    const pivot = key[idx[(l + r) >> 1]];
    let i = l, j = r;
    while (i <= j) {
      while (key[idx[i]] < pivot) i++;
      while (key[idx[j]] > pivot) j--;
      if (i <= j) {
        const swap = idx[i];
        idx[i] = idx[j];
        idx[j] = swap;
        i++;
        j--;
      }
    }
    if (k <= j) r = j;
    else if (k >= i) l = i;
    else break;
  }
}

let svgWorker = undefined, svgSeq = 0;
const svgJobs = new Map();

function parseSvgOffThread(motif) {
  if (!motif.text || motif.sketch) return;
  if (svgWorker === undefined) {
    if (typeof Worker === 'undefined' || (typeof location !== 'undefined' && location.protocol === 'file:')) {
      svgWorker = null;
      return;
    }
    try {
      svgWorker = new Worker(new URL('./svg.js', import.meta.url), { type: 'module' });
      svgWorker.onmessage = ({ data }) => {
        const m = svgJobs.get(data.id);
        svgJobs.delete(data.id);
        if (!m || data.error || m.sketch) return;
        const { width, height, coords, weights, lengths } = data;
        const lines = new Array(lengths.length);
        let off = 0;
        for (let i = 0; i < lengths.length; i++) {
          const len = lengths[i];
          lines[i] = { points: coords.subarray(off, off + len), weight: weights[i] };
          off += len;
        }
        m.sketch = { width, height, lines };
        m.text = '';
      };
      svgWorker.onerror = () => {
        svgJobs.clear();
        svgWorker = null;
      };
    } catch {
      svgWorker = null;
    }
  }
  if (!svgWorker) return;
  const id = ++svgSeq;
  svgJobs.set(id, motif);
  svgWorker.postMessage({ id, text: motif.text, tolerance: 1 });
}

let pairWorker = undefined, pairReady = false, pairSeq = 0;
const pairJobs = new Map();

function pairOffThread(ax, ay, bx, by, onDone) {
  if (pairWorker === undefined) {
    if (typeof Worker === 'undefined' || (typeof location !== 'undefined' && location.protocol === 'file:')) {
      pairWorker = null;
      return false;
    }
    try {
      const code = `${pairing.toString()}\n${select.toString()}\n${finish.toString()}\nself.onmessage = ({ data }) => {\n  if (data === 'ping') { self.postMessage('pong'); return; }\n  const { id, ax, ay, bx, by } = data;\n  const match = finish(pairing(ax, ay, bx, by));\n  self.postMessage({ id, match, ax, ay, bx, by }, [match.buffer, ax.buffer, ay.buffer, bx.buffer, by.buffer]);\n};`;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      pairWorker = new Worker(url);
      URL.revokeObjectURL(url);
      pairWorker.onmessage = ({ data }) => {
        if (data === 'pong') {
          pairReady = true;
          return;
        }
        const cb = pairJobs.get(data.id);
        pairJobs.delete(data.id);
        if (cb) cb(data);
      };
      pairWorker.onerror = () => {
        pairReady = false;
        pairWorker = null;
      };
      pairWorker.postMessage('ping');
    } catch {
      pairWorker = null;
    }
  }
  if (!pairWorker || !pairReady) return false;
  const id = ++pairSeq;
  pairJobs.set(id, onDone);
  pairWorker.postMessage({ id, ax, ay, bx, by }, [ax.buffer, ay.buffer, bx.buffer, by.buffer]);
  return true;
}
