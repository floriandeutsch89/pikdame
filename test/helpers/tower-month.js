// From 2027-01 a server without onnxruntime has no Kartenhaus floors (TowerMonths.js),
// so server tests that start one bring their own, through the server's one-time file import.
const fs = require('node:fs');
const path = require('node:path');
const { gameDay } = require('../../game/GameDay');
const { nextMonth } = require('../../game/TowerMonths');

/** Before the boot: twenty playable floors for this month and the next (a run over midnight). */
function seedTowerMonths(dataDir) {
  const month = gameDay().slice(0, 7);
  const floors = Array.from({ length: 20 }, (_, i) => ({ seed: 4711 + i, zen: [1, 10, 'test'] }));
  const months = Object.fromEntries([month, nextMonth(month)].map((m) => [m, { version: 1, floors }]));
  fs.writeFileSync(path.join(dataDir, 'tower-months.json'), JSON.stringify({ months }));
}

/** After the boot: /healthz answers before the floors are read. `getTower` resolves to a towerInfo. */
async function towerOpen(getTower, timeoutMs = 10000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const info = await getTower();
    if (!Object.keys(info.closed).length) return info;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the Kartenhaus floors did not open');
}

module.exports = { seedTowerMonths, towerOpen };
