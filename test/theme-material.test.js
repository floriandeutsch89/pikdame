// "Blaues Tuch" lays wood under the top bar and the hand tray (style.css TABLE MATERIAL): their
// text sits on the wood, not on the glass over the felt that test/theme-cascade checks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { CSS, stripComments, over, contrast, evaluate, themeTokens } = require('./helpers/table-light-model');

const pub = path.join(__dirname, '..', 'public');
const css = stripComments(CSS);

test('table material: text on the wooden rails reaches 4.5:1 on the wood\'s lightest tone', () => {
  const rail = /\[data-theme="cloth"\] \{ --rail: (#[0-9a-f]{6}); \}/.exec(css);
  assert.ok(rail, '--rail');
  const vars = themeTokens('cloth');
  const colour = (name) => evaluate(vars[name], vars);
  const wood = evaluate(rail[1], vars);
  const grounds = { wood, 'glass on wood': over(colour('--glass'), wood), 'pill on wood': over(colour('--glass-strong'), wood) };
  for (const [where, bg] of Object.entries(grounds)) {
    for (const ink of ['--text', '--text-muted', '--accent', '--danger']) {
      const c = contrast(colour(ink), bg);
      assert.ok(c >= 4.5, `${ink} on ${where}: ${c.toFixed(2)}`);
    }
  }
});

test('table material: the tiles exist, stay small, and only this theme loads them', () => {
  const uses = [...css.matchAll(/([^{}]+)\{[^{}]*?url\('(materials\/[^']+)'\)/g)];
  assert.ok(uses.length >= 3, 'cloth on the table and the start screen, wood on the rails');
  for (const [, selector, file] of uses) {
    assert.ok(selector.trim().startsWith('[data-theme="cloth"]'), selector.trim());
    assert.ok(fs.statSync(path.join(pub, file)).size < 60 * 1024, `${file} under 60 KB`);
  }
});
