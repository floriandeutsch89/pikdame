#!/usr/bin/env node
/** Renders the "Blaues Tuch" theme's material tiles (public/materials/*.webp) from SVG noise.
 *  Prerendered: at 3x a phone would compute these filters on the main thread at every start.
 *    node scripts/render-materials.js [outDir]      needs Playwright's Chromium, only when a tile changes */
const fs = require('fs');
const path = require('path');

const noise = (freq, octaves, seed, matrix) => `<filter id="f${seed}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
  <feTurbulence type="fractalNoise" baseFrequency="${freq}" numOctaves="${octaves}" seed="${seed}" stitchTiles="stitch"/>
  <feColorMatrix values="${matrix}"/></filter><rect width="100%" height="100%" filter="url(#f${seed})"/>`;

const TILES = {
  // Dark wood of the rails: opaque, broad dark streaks with a fine light fibre.
  'rail-wood': { w: 720, h: 240, quality: 0.72, body: '<rect width="100%" height="100%" fill="#402819"/>'
    + noise('0.0028 0.045', 5, 3, '0 0 0 0 0.05  0 0 0 0 0.02  0 0 0 0 0.01  0 1.7 0 0 -0.62')
    + noise('0.012 0.7', 2, 8, '0 0 0 0 1  0 0 0 0 0.75  0 0 0 0 0.5  0 0.24 0 0 -0.10') },
  // Woven cloth: translucent light and dark specks over the theme's own felt colour.
  cloth: { w: 192, h: 192, quality: 0.8, body:
    noise('0.8', 2, 3, '0 0 0 0 1  0 0 0 0 0.95  0 0 0 0 0.85  0 0.28 0 0 -0.11')
    + noise('0.55 0.75', 2, 5, '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0.5 0 0 -0.18') },
};

async function main() {
  const out = path.resolve(process.argv[2] || path.join(__dirname, '..', 'public', 'materials'));
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    fs.mkdirSync(out, { recursive: true });
    for (const [name, t] of Object.entries(TILES)) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${t.w}" height="${t.h}">${t.body}</svg>`;
      const data = await page.evaluate(async ({ svg, w, h, quality }) => {
        const img = new Image();
        img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
        await img.decode();
        const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
        c.getContext('2d').drawImage(img, 0, 0);
        return c.toDataURL('image/webp', quality).split(',')[1];
      }, { svg, ...t });
      const file = path.join(out, `${name}.webp`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      console.log(`${file} ${fs.statSync(file).size} bytes`);
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
