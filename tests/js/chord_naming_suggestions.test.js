// Review's shape suggestions, exercised against the real vendored bundles.
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
global.window = globalThis;
require("../../scripts/qa_static/vendor/tonal.bundle.js");
require("../../scripts/qa_static/vendor/chord-symbol.bundle.js");
require("../../scripts/qa_static/chord_naming.js");

const Naming = window.ChordNaming;
const shape = (text) => text.split(",").map((f) => (f === "x" ? "x" : Number(f)));
const names = (text) => Naming.suggestShapeNames(shape(text)).map(({ name }) => name);

afterEach(() => Naming.setSpelling("sharp"));

for (const [voicing, expected, why] of [
  ["3,x,2,4,4,x", "EmM7/G", "minor-major seventh over its third"],
  ["4,x,2,4,4,x", "EM7/G#", "major seventh over its third"],
  ["0,3,2,0,1,0", "C/E", "plain inversion before Em(#5)"],
  ["x,3,2,0,1,0", "C", "root position"],
  ["x,3,x,3,5,x", "C7", "seventh with an omitted fifth"],
  ["12,0,2,2,1,0", "Am", "crossed strings: open A sounds below fret 12"],
  ["x,3,2,0,3,0", "Cadd9", "add9 is not shortened to C2"],
  ["0,x,0,1,1,x", "E7(#5)", "dominant #5 is not written as the books' maj7 sign"],
]) {
  test(`${voicing} suggests ${expected} first (${why})`, () => {
    assert.equal(names(voicing)[0], expected);
  });
}

test("suggestions follow the accidental preference for root and bass", () => {
  assert.equal(names("4,x,2,4,4,x")[0], "EM7/G#");
  assert.equal(names("x,1,3,3,3,x")[0], "A#");
  Naming.setSpelling("flat");
  assert.equal(names("4,x,2,4,4,x")[0], "EM7/Ab");
  assert.equal(names("x,1,3,3,3,x")[0], "Bb");
});

test("every suggestion is valid, matches the shape, and names the lowest pitch as bass", () => {
  const tuning = [40, 45, 50, 55, 59, 64];
  const chroma = window.Tonal.Note.chroma;
  const parse = window.chordSymbol.chordParserFactory();
  for (const text of ["3,x,2,4,4,x", "4,x,2,4,4,x", "12,0,2,2,1,0", "2,x,2,2,1,x", "x,3,2,3,1,x",
    "0,x,6,7,6,x", "x,2,3,1,3,x", "x,x,0,2,1,1", "x,3,2,0,3,0"]) {
    const voicing = shape(text);
    const lowest = Math.min(...voicing.flatMap((f, i) => (f === "x" ? [] : tuning[i] + f)));
    const suggestions = Naming.suggestShapeNames(voicing);
    assert.ok(suggestions.length, text);
    assert.equal(new Set(suggestions.map((s) => s.name)).size, suggestions.length);
    for (const { name, raw } of suggestions) {
      assert.equal(typeof raw, "string");
      assert.equal(Naming.validateName(name).valid, true, name);
      assert.equal(Naming.shapeNameMatchesVoicing(name, voicing), true, name);
      const { rootNote, bassNote } = parse(name).normalized;
      assert.equal(chroma(bassNote || rootNote), lowest % 12, `${text}: ${name}`);
    }
  }
});

test("names that contradict the shape are never suggested", () => {
  const minorMajor = names("3,x,2,4,4,x");
  for (const wrong of ["EM7/G", "EM7/G#", "Em7/G", "EmM7"]) assert.ok(!minorMajor.includes(wrong), wrong);
  const major = names("4,x,2,4,4,x");
  for (const wrong of ["EmM7/G", "EM7/G", "EM7"]) assert.ok(!major.includes(wrong), wrong);
  assert.ok(!names("12,0,2,2,1,0").includes("Am/E"));
});

test("silent, single-pitch and unnameable cluster shapes have no suggestions", () => {
  for (const text of ["x,x,x,x,x,x", "x,3,x,x,x,x", "0,x,2,x,x,0", "0,8,3,x,x,x", "x,7,x,3,5,x"]) {
    assert.deepEqual(names(text), [], text);
  }
});

test("an inverted seventh without its fifth is named only in the form the validator accepts", () => {
  const voicing = shape("0,3,x,3,x,x");
  assert.ok(names("0,3,x,3,x,x").includes("C7(no5)/E"));
  assert.ok(!names("0,3,x,3,x,x").includes("C7/E"));
  assert.equal(Naming.shapeNameMatchesVoicing("C7(no5)/E", voicing), true);
  assert.equal(Naming.shapeNameMatchesVoicing("C7/E", voicing), false);
});

test("shapeNotes lists each pitch once from the lowest sounding, in the chosen spelling", () => {
  assert.deepEqual(Naming.shapeNotes(shape("3,x,2,4,4,x")), ["G", "E", "B", "D#"]);
  assert.deepEqual(Naming.shapeNotes(shape("12,0,2,2,1,0")), ["A", "E", "C"]);
  assert.deepEqual(Naming.shapeNotes(shape("x,x,x,x,x,x")), []);
  Naming.setSpelling("flat");
  assert.deepEqual(Naming.shapeNotes(shape("3,x,2,4,4,x")), ["G", "E", "B", "Eb"]);
});

test("repeated suggestions are computed once until the shape or spelling changes", () => {
  const detect = window.Tonal.Chord.detect;
  let calls = 0;
  window.Tonal.Chord.detect = (...args) => { calls += 1; return detect(...args); };
  try {
    const voicing = shape("1,3,3,2,1,1");
    const first = Naming.suggestShapeNames(voicing);
    assert.equal(first[0].name, "F");
    assert.equal(calls, 1);

    first[0].name = "changed";
    first.length = 0;
    assert.equal(Naming.suggestShapeNames(["1", "3", "3", "2", "1", "1"])[0].name, "F");
    assert.equal(calls, 1, "equal contents reuse the result, unharmed by the caller");

    voicing[3] = 1; // The same array, now F minor.
    assert.equal(Naming.suggestShapeNames(voicing)[0].name, "Fm");
    assert.equal(calls, 2);

    voicing.splice(0, 6, ...shape("x,1,3,3,3,x"));
    assert.equal(Naming.suggestShapeNames(voicing)[0].name, "A#");
    Naming.setSpelling("flat");
    assert.equal(Naming.suggestShapeNames(voicing)[0].name, "Bb");
    assert.equal(calls, 4);
  } finally {
    window.Tonal.Chord.detect = detect;
  }
});

for (const [name, voicing, expected, why] of [
  ["C/E", "x,3,2,0,1,0", false, "C sounds lowest"],
  ["C/E", "0,3,2,0,1,0", true, "E sounds lowest"],
  ["EM7/G", "4,x,2,4,4,x", false, "G# sounds lowest"],
  ["EM7/G#", "4,x,2,4,4,x", true, "exact bass"],
  ["EM7/Ab", "4,x,2,4,4,x", true, "enharmonic bass"],
  ["EM7/A♭", "4,x,2,4,4,x", true, "typographic flat"],
  ["E7-9/G#", "4,x,3,4,3,x", true, "printed flat ninth with a slash bass"],
  ["E7-9/G", "4,x,3,4,3,x", false, "printed flat ninth over the wrong bass"],
  ["Am/E", "12,0,2,2,1,0", false, "crossed strings put A below E"],
  ["Am/A", "12,0,2,2,1,0", true, "crossed strings, real bass"],
  ["C", "0,3,2,0,1,0", true, "no slash makes no bass claim"],
  ["C6/9", "0,3,2,2,3,x", true, "6/9 is an extension, not a bass"],
  ["Em7/9", "3,x,2,4,3,x", true, "7/9 is an extension, not a bass"],
  ["C6/9/E", "x,3,2,2,3,3", false, "bass after an extension"],
  ["nonsense/G", "x,3,2,0,1,0", true, "unknown name"],
  ["%", "x,3,2,0,1,0", true, "repeat sign"],
  ["C/E", "x,x,x,x,x,x", true, "silent shape"],
]) {
  test(`shapeBassMatches ${name} on ${voicing} is ${expected} (${why})`, () => {
    assert.equal(Naming.shapeBassMatches(name, shape(voicing)), expected);
  });
}

test("the shared pitch checks still ignore which note is the bass", () => {
  assert.equal(Naming.nameMatchesVoicing("C/E", shape("x,3,2,0,1,0")), true);
  assert.equal(Naming.shapeNameMatchesVoicing("C/E", shape("x,3,2,0,1,0")), true);
});

test("the general detector used by the other editors is unchanged", () => {
  assert.deepEqual(Naming.suggestNames(shape("3,x,2,4,4,x")), []);
  assert.deepEqual(Naming.suggestNames(shape("4,x,2,4,4,x")), [{ name: "EM7/G#", raw: "Emaj7/Ab" }]);
});
