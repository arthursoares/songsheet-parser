const { test } = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const Diagram = require(join(__dirname, "../../scripts/qa_static/diagram.js"));
const wide = (voicing, compareTo) => Diagram.svg(voicing, { orientation: "horizontal", compareTo });

test("horizontal diagrams put high e on top like the book", () => {
  const svg = wide("x,0,2,2,1,0");
  const y = (name) => Number(new RegExp(`x="10" y="([\\d.]+)"[^>]*>${name}<`).exec(svg)[1]);
  assert.ok(y("e") < y("B") && y("A") < y("E"));
  assert.doesNotMatch(svg, /cdia-diff/);
});

test("only changed strings are highlighted, with the other dot hollow", () => {
  const svg = wide("x,0,2,3,1,0", "x,0,2,2,1,0");
  assert.equal(svg.match(/class="cdia-diff"/g).length, 1);
  assert.equal(svg.match(/class="cdia-other"/g).length, 1);
  assert.match(svg, /aria-label="[^"]*G: fret 2 → fret 3/);
});

test("missing or malformed voicings are unknown, not equal", () => {
  assert.deepEqual(Diagram.differences("x,0,2,2,1,0", "x,0,2,2,1,0"), []);
  assert.equal(Diagram.differences("x,0,2,2,1,0", ""), null);
  assert.equal(Diagram.differences("x,0,2", "x,0,2,2,1,0"), null);
  assert.equal(wide("not,a,voicing"), "");
  assert.equal(wide(""), "");
});
