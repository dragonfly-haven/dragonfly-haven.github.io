// Mounts the page's clean "smooth roughness" paper relief, SVG letterpress
// micro-bite filter, and animations (#dragonfly, #evolution, #coelacanth):
//   <script type="module" src="animations/site.js"></script>

import { random } from './core.js';
import { mountDragonfly } from './dragonfly.js';

const params = new URLSearchParams(location.search);
const root = document.documentElement;

// Separable [1, 2, 1]/4 toroidal smoothing pass over an S × S heightfield.
function smoothHeight(src, S, passes) {
  let a = new Float32Array(src);
  let b = new Float32Array(S * S);
  const mask = S - 1;
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < S; y++) {
      const row = y * S;
      let xm = a[row + mask], x0 = a[row];
      for (let x = 0; x < S - 1; x++) {
        const xp = a[row + x + 1];
        b[row + x] = (xm + 2 * x0 + xp) * 0.25;
        xm = x0;
        x0 = xp;
      }
      b[row + mask] = (xm + 2 * x0 + a[row]) * 0.25;
    }
    for (let y = 0; y < S; y++) {
      const ym = ((y - 1) & mask) * S, y0 = y * S, yp = ((y + 1) & mask) * S;
      for (let x = 0; x < S; x++) {
        a[y0 + x] = (b[ym + x] + 2 * b[y0 + x] + b[yp + x]) * 0.25;
      }
    }
  }
  return a;
}

// "Smooth roughness": raking-light surface slope (directional derivative) of a
// smooth, continuous cellulose heightfield. Because it is a pure spatial
// derivative, its average over every small patch is strictly zero — so there
// are NO blotches, NO yellow stains, and NO dots, only clean tactile tooth.
export function buildPaperTile(rand, relief = 1) {
  const S = 256, mask = S - 1;
  const raw = new Float32Array(S * S);
  for (let i = 0; i < raw.length; i++) raw[i] = rand() - 0.5;

  // Blend fine smooth tooth (~3.5px) with gentle mid tooth (~7px) before taking slope
  const hFine = smoothHeight(raw, S, 3);
  const hMid = smoothHeight(hFine, S, 7);
  const H = new Float32Array(S * S);
  for (let i = 0; i < H.length; i++) H[i] = hFine[i] * 0.55 + hMid[i] * 0.45;

  const slope = new Float32Array(S * S);
  let sq = 0;
  for (let y = 0; y < S; y++) {
    const ym = ((y - 1) & mask) * S, y0 = y * S, yp = ((y + 1) & mask) * S;
    for (let x = 0; x < S; x++) {
      const dx = H[y0 + ((x + 1) & mask)] - H[y0 + ((x - 1) & mask)];
      const dy = H[yp + x] - H[ym + x];
      const s = -(dx * 0.72 + dy * 0.69); // top-left grazing daylight
      slope[y0 + x] = s;
      sq += s * s;
    }
  }
  const invStd = relief / (Math.sqrt(sq / slope.length) || 1);

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const g = canvas.getContext('2d');
  const img = g.createImageData(S, S);
  const data = img.data;

  for (let i = 0; i < slope.length; i++) {
    const z = slope[i] * invStd;
    const k = i * 4;
    // Neutral clean daylight highlight vs neutral cool-warm self-shadow (never brown dirt)
    const lit = z >= 0;
    data[k] = lit ? 255 : 178;
    data[k + 1] = lit ? 255 : 173;
    data[k + 2] = lit ? 253 : 162;
    data[k + 3] = Math.min(11, Math.round(Math.abs(z) * (lit ? 4.2 : 2.9)));
  }
  g.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

export function applyPaperGrain(target = root) {
  const key = 'dragonfly-smooth-roughness-v5';
  let url = null;
  try {
    url = localStorage.getItem(key) || sessionStorage.getItem(key);
  } catch {}
  if (!url) {
    url = `url("${buildPaperTile(random(1968), 0.6)}")`;
    try {
      localStorage.setItem(key, url);
    } catch {
      try { sessionStorage.setItem(key, url); } catch {}
    }
  }
  target.style.setProperty('--paper-grain', url);
}

function ensureInkFilter() {
  if (document.getElementById('ink-fountain')) return;
  const existing = document.querySelector('.ink-defs');
  if (existing) existing.remove();
  const wrap = document.createElement('div');
  wrap.innerHTML = `<svg class="ink-defs" aria-hidden="true">
    <defs>
      <filter id="ink-bite" color-interpolation-filters="sRGB" x="-3%" y="-6%" width="106%" height="112%">
        <feTurbulence type="fractalNoise" baseFrequency="0.92" numOctaves="2" seed="7" result="grain" />
        <feDisplacementMap in="SourceGraphic" in2="grain" scale="0.38" xChannelSelector="R" yChannelSelector="G" />
      </filter>
      <filter id="ink-fountain" color-interpolation-filters="sRGB" x="-4%" y="-8%" width="108%" height="116%">
        <feTurbulence type="fractalNoise" baseFrequency="0.92" numOctaves="2" seed="7" result="nib" />
        <feDisplacementMap in="SourceGraphic" in2="nib" scale="0.4" xChannelSelector="R" yChannelSelector="G" result="shaped" />
        <feTurbulence type="fractalNoise" baseFrequency="0.032 0.058" numOctaves="2" seed="23" result="pool" />
        <feColorMatrix in="pool" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0.55 0 0 0 0.58" result="shadeMask" />
        <feMorphology in="shaped" operator="erode" radius="0.35" result="core" />
        <feComposite in="shaped" in2="core" operator="out" result="rim" />
        <feComposite in="shaped" in2="shadeMask" operator="in" result="shadedBody" />
        <feMerge>
          <feMergeNode in="shadedBody" />
          <feMergeNode in="rim" />
        </feMerge>
      </filter>
    </defs>
  </svg>`;
  document.body.prepend(wrap.firstElementChild);
}

applyPaperGrain();
ensureInkFilter();

const handles = {};

const dragonfly = document.getElementById('dragonfly');
if (dragonfly) {
  handles.dragonfly = mountDragonfly(dragonfly, {
    style: params.get('dragonfly') || 'crystallise',
    hello: dragonfly.dataset.quiet ? 0 : 1,
  });
}

const evolution = document.getElementById('evolution');
if (evolution) {
  const style = params.get('evolution') === 'triangles' ? './evolution.js' : './sketch.js';
  handles.evolutionReady = import(style).then(({ mountEvolution }) => {
    handles.evolution = mountEvolution(evolution);
    return handles.evolution;
  });
}

const coelacanth = document.getElementById('coelacanth');
if (coelacanth) {
  handles.coelacanthReady = import('./coelacanth.js').then(({ mountCoelacanth }) => {
    const fish = mountCoelacanth(coelacanth, { rise: true, rest: 0 });
    coelacanth.style.cursor = 'pointer';
    coelacanth.title = 'Click to rise again from the fossil';
    coelacanth.addEventListener('click', () => fish.rise());
    handles.coelacanth = fish;
    return fish;
  });
}
