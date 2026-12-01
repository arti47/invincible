#!/usr/bin/env node
/* Build the walkthrough page from a recorded run (npm run walkthrough:page).
     node bots/adapters/invincible/walkthrough-page.js [--in bots/reports/walkthrough] [--out <dir>]
       [--narration bots/adapters/invincible/walkthrough-narration.json]
   Writes <out>/index.html, steps.json, rules.json and shots/. The page reads the two JSON files,
   so the HTML stays small. Narration is the player's voice for each step (keyed by step number,
   for the seed it names); steps without it show only the mechanics. */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../..");
const adapter = require("./index");

const a = { in: path.join(root, "bots/reports/walkthrough"), out: null, narration: path.join(__dirname, "walkthrough-narration.json") };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--in") a.in = path.resolve(argv[++i]);
  else if (argv[i] === "--out") a.out = path.resolve(argv[++i]);
  else if (argv[i] === "--narration") a.narration = path.resolve(argv[++i]);
}
a.out = a.out || path.join(a.in, "page");

const run = JSON.parse(fs.readFileSync(path.join(a.in, "walkthrough.json"), "utf8"));
let narr = { steps: {} };
try { narr = JSON.parse(fs.readFileSync(a.narration, "utf8")); } catch (_) { /* mechanics only */ }
if (narr.seed != null && narr.seed !== run.seed) console.warn(`narration is for seed ${narr.seed}, run is seed ${run.seed} — narration skipped`), (narr = { steps: {} });

// Rules: the bots' inventory (from the rulebook) plus the walkthrough's own ids.
const wt = run.rules || require("./walkthrough").WT_RULES;
const TABLE_ONLY = { "karma-net": "Table play only: solo karma comes from objectives, not the session questions (Ch.9).", fiction: "Narration — the story text on this page.", actions: null };
const rules = [
  ...adapter.rules.map((r) => ({ id: r.id, rule: r.rule, cite: r.cite })),
  ...Object.entries(wt).map(([id, [rule, cite]]) => ({ id, rule, cite })),
].map((r) => ({ ...r, step: run.covered[r.id] || null, why: run.covered[r.id] ? null : (TABLE_ONLY[r.id] || (narr.notReached || {})[r.id] || "Not reached on this seed.") }));
if (run.covered.fiction == null) { const f = rules.find((r) => r.id === "fiction"); if (f) { f.step = 0; f.why = null; } }

// Dice shown for a step: the app's own readings, then any rolls it journaled.
const diceOf = (s) => {
  const out = [];
  for (const r of s.readings || []) {
    if (r.name === "roll-result") out.push({ label: `${(r.attr || "").toUpperCase()} · pool ${r.pool}${r.pushes > 0 ? " · pushed" : ""}`, dice: r.dice, note: r.outcome });
    else if (r.name === "attack-roll") { out.push({ label: `${r.attacker} → ${r.target} (${r.kind})`, dice: r.dice, note: `${r.sixes} six(es)` }); if (r.defence) out.push({ label: `${r.target} ${r.defence}s`, dice: r.defdice, note: `${r.defsixes} cancelling` }); }
    else if (r.name === "timer-roll") out.push({ label: `Crisis timer ${r.from} → ${r.to}`, dice: r.faces, note: r.fired === "1" ? "fired" : "" });
    else if (r.name === "objective-roll") out.push({ label: `Objective ${r.from} → ${r.to}`, dice: r.faces, note: `${r.sixes} six(es), ${r.ones} one(s)` });
    else if (r.name === "event-check") out.push({ label: `Event check (2D6) = ${r.value}`, dice: "", note: `crisis ${r.levelbefore} → ${r.levelafter}` });
  }
  for (const j of s.journal || []) {
    const dd = j.detail;
    if (j.kind === "roll" && dd && Array.isArray(dd.dice) && dd.dice.length && !out.some((o) => String(o.dice) === dd.dice.join(","))) out.push({ label: dd.label, dice: dd.dice.join(","), note: dd.outcome || "" });
  }
  return out.slice(0, 4);
};
const steps = run.steps.map((s) => ({
  n: s.n, ch: s.chapter, title: s.title, story: (narr.steps || {})[s.n] || "", note: s.note || "",
  actions: s.actions.map((t) => t.replace(/^press “(.*)”$/, "$1").replace(/^pick “(.*)”$/, "picked $1")), rules: s.rules, shot: s.shot, dice: diceOf(s),
  record: (s.journal || []).filter((j) => j.kind !== "roll").map((j) => j.text).slice(0, 4),
}));

fs.rmSync(a.out, { recursive: true, force: true });
fs.mkdirSync(path.join(a.out, "shots"), { recursive: true });
for (const s of steps) if (s.shot) fs.copyFileSync(path.join(a.in, s.shot), path.join(a.out, s.shot));
fs.writeFileSync(path.join(a.out, "steps.json"), "[\n" + steps.map((s) => JSON.stringify(s)).join(",\n") + "\n]\n");
fs.writeFileSync(path.join(a.out, "rules.json"), "[\n" + rules.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n");
const meta = { seed: run.seed, steps: steps.length, covered: rules.filter((r) => r.step != null).length, total: rules.length, errors: run.errors.length, at: run.at, findings: narr.findings || [] };
fs.writeFileSync(path.join(a.out, "meta.json"), JSON.stringify(meta, null, 1));
const tpl = fs.readFileSync(path.join(__dirname, "walkthrough-page.html"), "utf8");
fs.writeFileSync(path.join(a.out, "index.html"), tpl);
console.log(`page: ${steps.length} steps, ${meta.covered}/${meta.total} rules → ${path.relative(process.cwd(), a.out)}`);
