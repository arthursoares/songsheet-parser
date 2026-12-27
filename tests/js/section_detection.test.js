// Section suggestions on made-up songs. Run with: node --test tests/js/section_detection.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { detect, apply } = require("../../scripts/qa_static/section_detection.js");

// "Dm7:some words" is a sung bar, "Dm7" a silent one, "Dm7:a|G7:b" a two-chord bar.
const bar = (source) => source.split("|").map((part) => {
  const [chord, text] = part.split(":");
  return text === undefined ? { chord } : { chord, text };
});
const bars = (...sources) => sources.flat().map(bar);
const song = (...sections) => ({ title: "T", key: "C", sections: sections.map((list) => ({ label: null, bars: list })) });
const clone = (value) => JSON.parse(JSON.stringify(value));
const starts = (value) => detect(value).map(({ si, bi, label }) => `${si}:${bi} ${label}`);
const deepFreeze = (value) => {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

const sing = (chords, tag) => chords.map((chord, i) => `${chord}:${tag}${"abcdefghijklmnop"[i]} so ${tag}`);
const A = ["C", "Am7", "Dm7", "G7", "Em7", "A7", "D7", "G7"];
const B = ["F", "Fm6", "C", "Bb7", "Ebmaj7", "Abmaj7", "Db7", "G7sus4"];
const V1 = sing(A, "um"), V2 = sing(A, "dois"), V3 = sing(A, "tres");
const CH = sing(B, "refrao"), X = sing(B, "outra");
const VAMP = ["C", "F7", "C", "G7"];

test("verse, chorus, verse, chorus", () => {
  const found = detect(song(bars(V1, CH, V2, CH)));
  assert.deepEqual(found.map(({ si, bi, label }) => [si, bi, label]),
    [[0, 0, "Verse"], [0, 8, "Chorus"], [0, 16, "Verse"], [0, 24, "Chorus"]]);
  assert.match(found[0].reason, /same chords as section 1, bar 17, with different words/);
  assert.match(found[1].reason, /same words over 8 bars are sung 2 times.*section 1, bar 25/);
});

test("intro, interlude and outro around the singing", () => {
  const value = song(bars(VAMP, V1, CH, VAMP, V2, CH, VAMP));
  assert.deepEqual(starts(value), ["0:0 Intro", "0:4 Verse", "0:12 Chorus", "0:20 Interlude",
    "0:24 Verse", "0:32 Chorus", "0:40 Outro"]);
  assert.match(detect(value)[0].reason, /^4 bars of chords without words before the singing starts/);
});

test("a song without a chorus gets none", () => {
  assert.deepEqual(starts(song(bars(V1, V2, V3))), ["0:0 Verse", "0:8 Verse", "0:16 Verse"]);
  assert.deepEqual(starts(song(bars(VAMP, V1, X))), ["0:0 Intro", "0:4 Verse"]);
  assert.deepEqual(starts(song(bars(V1, X))), [], "nothing repeats, so nothing is claimed");
});

test("a bridge needs matching verses before it and a return after it", () => {
  assert.deepEqual(starts(song(bars(V1, V2, X, V3))), ["0:0 Verse", "0:8 Verse", "0:16 Bridge", "0:24 Verse"]);
  assert.ok(!starts(song(bars(V1, V2, X))).some((item) => item.includes("Bridge")));
  const middle = sing(["Gm7", "C7", "Gm7", "C7b9", "Fmaj7", "Bm7b5", "E7", "Am6"], "ponte");
  assert.deepEqual(starts(song(bars(V1, CH, V2, CH, middle, CH))), ["0:0 Verse", "0:8 Chorus", "0:16 Verse",
    "0:24 Chorus", "0:32 Bridge", "0:40 Chorus"]);
});

test("the same section is found when a page break falls inside it", () => {
  const all = bars(V1, CH, V2, CH);
  assert.deepEqual(starts(song(all.slice(0, 11), all.slice(11, 20), all.slice(20))),
    ["0:0 Verse", "0:8 Chorus", "1:5 Verse", "2:4 Chorus"]);
});

test("a page break alone is not evidence", () => {
  assert.deepEqual(starts(song(bars(V1), bars(X))), []);
});

test("repeats that do not prove a chorus", () => {
  const line = sing(["F", "Fm6"], "linha");
  assert.ok(!starts(song(bars(V1, line, X, line))).some((item) => item.includes("Chorus")), "single line");
  const la = B.map((chord) => `${chord}:la la la`);
  assert.ok(!starts(song(bars(V1, la, V2, la))).some((item) => item.includes("Chorus")), "la la la");
  assert.deepEqual(starts(song(bars(V1, V1))), [], "the whole song twice");
  assert.ok(!starts(song(bars(V1, CH, CH))).some((item) => item.includes("Chorus")), "only back to back");
  assert.ok(!starts(song(bars(V1, X, V1))).some((item) => item.includes("Chorus")), "opening words return once");
});

test("spelling, dashes and punctuation do not hide a chorus", () => {
  const first = ["F:Vem, co-", "Fm6:ra- ção", "C:di- zer que", "Bb7:sim pra mim", "Eb:a- go- ra", "Ab:ou nun- ca"];
  const second = ["F:vem co-", "Fm6:ra ção", "C:di zer que", "Bb7:sim pra mim!", "Eb:Agora", "Ab:ou nun ca"];
  assert.deepEqual(starts(song(bars(V1, first, V2, second))),
    ["0:0 Verse", "0:8 Chorus", "0:14 Verse", "0:22 Chorus"]);
});

test("held chords and short gaps are not instrumental sections", () => {
  for (const gap of [["%", "%", "%", "%", "%"], ["C", "%", "%", "%"], ["%", "%", "C", "G7"], ["C", "F7", "G7"]]) {
    const found = starts(song(bars(V1, gap, X, gap)));
    assert.deepEqual(found, [], gap.join(" "));
  }
  assert.deepEqual(starts(song(bars(["C", "%"], V1, X))), [], "one chord held is not an intro");
});

test("holds after the last word stay with the phrase before an interlude", () => {
  assert.deepEqual(starts(song(bars(V1, ["%", "%"], VAMP, X))), ["0:10 Interlude", "0:14 Verse"]);
});

test("short loops do not mark verses", () => {
  const loop = [...VAMP, ...VAMP];
  assert.deepEqual(starts(song(bars(sing(loop, "um"), sing(loop, "dois")))), []);
});

test("missing data, instrumental songs and scraps of lyric give nothing", () => {
  assert.deepEqual(detect(song(bars(A, B, A))), []);
  assert.deepEqual(detect(song(bars(A, ["C:oh"], B))), []);
  for (const value of [null, {}, { sections: null }, { sections: [] }, { sections: [null, {}, { bars: [] }] },
    song([[], [null], [{ text: "x" }]])]) assert.deepEqual(detect(value), []);
  const unread = song([...bars(["C", "F7"]), [], ...bars(["G7"], V1, X)]);
  assert.deepEqual(detect(unread), [], "an unread bar may hide words");
});

test("singing that is too short to label also drops the intro that would cover it", () => {
  const value = song(bars(VAMP, ["C:um", "F:dois"], VAMP, V1));
  assert.ok(!starts(value).includes("0:0 Intro"));
});

test("labelled sections are never proposed or used as repeats", () => {
  const value = song(bars(V1), bars(CH), bars(V2), bars(CH));
  value.sections[1].label = "Refrão";
  assert.ok(detect(value).every(({ si, label }) => si !== 1 && label !== "Chorus"));
  value.sections.forEach((section) => { section.label = "X"; });
  assert.deepEqual(detect(value), []);
  const solo = song(bars(V1), bars(VAMP), bars(V2));
  solo.sections[0].label = solo.sections[2].label = "Verse";
  assert.deepEqual(starts(solo), ["1:0 Interlude"]);
  solo.sections[1].label = "  ";
  assert.deepEqual(starts(solo), ["1:0 Interlude"], "a blank label counts as none");
});

test("a heading printed without bars still names the unlabelled bars after it", () => {
  const value = song([], bars(VAMP, V1, X));
  assert.deepEqual(starts(value), ["1:0 Intro", "1:4 Verse"]);
  value.sections[0].label = "Solo";
  assert.ok(!starts(value).some((item) => item.includes("Intro")));
});

test("no start falls inside a word, even one held through silent bars", () => {
  const held = [...V1.slice(0, 7), "G7:tris-"];
  assert.deepEqual(starts(song(bars(held, VAMP, X))), []);
  assert.deepEqual(starts(song(bars(held), bars(VAMP), bars(X))), []);
  const found = starts(song(bars(held, CH, V2, CH)));
  assert.ok(!found.includes("0:8 Chorus"), "the first chorus bar finishes the word");
  assert.ok(found.includes("0:9 Chorus") && found.includes("0:25 Chorus"), "every copy starts at the same place");
});

test("detect is repeatable and never changes the song", () => {
  const value = deepFreeze(song(bars(VAMP, V1, CH, VAMP, V2, CH, VAMP)));
  assert.deepEqual(detect(value), detect(clone(value)));
});

test("apply cuts sections and keeps every bar, entry and page boundary", () => {
  const all = bars(V1, CH, V2, CH);
  all[9][0].voicing = "x,3,2,0,1,0";
  const value = song(all.slice(0, 11), all.slice(11, 20), all.slice(20));
  const [first, second] = value.sections, before = clone(value);
  const proposals = deepFreeze(detect(value).reverse());
  assert.equal(apply(value, proposals), true);
  assert.deepEqual(value.sections.map(({ label, bars: list }) => [label, list.length]),
    [["Verse", 8], ["Chorus", 3], [null, 5], ["Verse", 4], [null, 4], ["Chorus", 8]]);
  const after = value.sections.flatMap((section) => section.bars);
  assert.equal(after.length, all.length);
  after.forEach((item, i) => { assert.equal(item, all[i]); assert.equal(item[0], all[i][0]); });
  assert.deepEqual(after, before.sections.flatMap((section) => section.bars));
  assert.equal(value.sections[0], first);
  assert.equal(value.sections[2], second);
  assert.deepEqual([value.title, value.key], ["T", "C"]);
});

test("apply changes nothing unless every proposal is valid", () => {
  const value = song(bars(V1.slice(0, 7), ["G7:tris-", "C", "F:te za"]), bars(V2));
  value.sections.push({ label: "Fim", bars: bars(VAMP) });
  const before = clone(value), good = { si: 0, bi: 2, label: "Verse", reason: "" };
  const bad = [null, {}, { ...good, bi: 99 }, { ...good, bi: -1 }, { ...good, bi: 1.5 }, { ...good, bi: "3" },
    { ...good, si: 9 }, { ...good, bi: 3, label: "Solo" }, { ...good, bi: 3, label: "" }, { ...good },
    { ...good, si: 2, bi: 0 }, { ...good, bi: 8 }, { ...good, bi: 9 }];
  for (const item of bad) {
    assert.equal(apply(value, [good, item]), false, JSON.stringify(item));
    assert.deepEqual(value, before);
  }
  for (const list of [[], null, undefined, "x"]) assert.equal(apply(value, list), false);
  assert.equal(apply(null, [good]), false);
  assert.deepEqual(value, before);
  assert.equal(apply(value, [good]), true);
});

test("the browser global exposes the same two functions", () => {
  const vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
  const context = vm.createContext({});
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../scripts/qa_static/section_detection.js"), "utf8"), context);
  assert.deepEqual(Object.keys(context.SectionDetection).sort(), ["apply", "detect"]);
});
