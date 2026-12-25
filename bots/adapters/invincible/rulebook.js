/* Rules checks for `play-bots rules` (adapter.rulebook) — written from the rulebook as recorded in
   CLAUDE.md §3 (Ch.2, Ch.3, Ch.4, Ch.9), never from src/. Every roll goes through the real screen:
   the Roll button → the attribute guide → "Roll <ATTRIBUTE>", the story's event-check card, the
   creation wizard's "Build one for me". The dice are set first through the one dice hook
   (src/core.js d6() takes faces from window.__pbDice; empty for every player).               */

const { PUSH_LABEL } = require("./flows");
const ATTRS = ["fighting", "agility", "strength", "reason", "intuition", "presence"];
// Ch.2 rank table (§3.4): points / start max / powers / reputation.
const RANKS = {
  teen: { points: 20, max: 6, powers: 2, rep: 0 },
  street: { points: 26, max: 8, powers: 3, rep: 1 },
  global: { points: 32, max: 10, powers: 4, rep: 2 },
  cosmic: { points: 38, max: 12, powers: 5, rep: 3 },
};
const RANK_ORDER = ["teen", "street", "global", "cosmic"];
// Ch.3 (§3.1): the talents that allow a second push on one attribute.
const DOUBLE_PUSH = { fighting: "Formidable", agility: "Coordinated", strength: "Mighty", reason: "Cunning", intuition: "Insightful", presence: "Compelling" };
const ceilHalf = (n) => Math.ceil(n / 2);

const go = async (u, route) => { await u.eval((h) => { location.hash = "#/" + h; }, route); await u.wait(300); };
const hero = (u) => u.eval(() => {
  const id = localStorage.getItem("invincible:activeCharacter");
  const all = JSON.parse(localStorage.getItem("invincible:characters") || "[]");
  const list = Array.isArray(all) ? all : Object.values(all);
  return list.find((c) => c.id === JSON.parse(id || "null") || c.id === id) || list[list.length - 1] || null;
});

/** Close whatever dialog is open (a roll result's Done, else the close control). */
async function closeAll(u) {
  for (let i = 0; i < 4; i++) {
    if (await u.has("dialog-action", { label: "Done" })) await u.tap("dialog-action", { where: { label: "Done" } });
    else if (await u.has("dialog-close")) await u.tap("dialog-close");
    else break;
    await u.wait(120);
  }
}

/** The pool the attribute guide shows for one attribute (it applies crits and conditions). */
async function poolOf(u, attr) {
  await go(u, "sheet"); await closeAll(u);
  await u.tap("roll-fab"); await u.waitFor("attr-pick", { attr }, 3000);
  const p = await u.read("attr-pick", { attr });
  await closeAll(u);
  return +p.pool;
}

/** Roll one attribute through the Roll button; dice (a list of faces) are set just before. */
async function rollAttr(u, attr, faces) {
  await go(u, "sheet"); await closeAll(u);
  await u.tap("roll-fab");
  await u.waitFor("attr-pick", { attr }, 3000);
  await u.tap("attr-pick", { where: { attr } });
  if (faces) await u.dice(faces.map((v) => [6, v]));
  await u.tap("attr-roll", { where: { attr } });
  if (!(await u.waitFor("roll-result", null, 3000))) throw new Error("no roll result after Roll");
  return u.read("roll-result");
}

async function push(u, faces) {
  if (!(await u.has("dialog-action", { label: PUSH_LABEL }))) return null;
  if (faces) await u.dice(faces.map((v) => [6, v]));
  await u.tap("dialog-action", { where: { label: PUSH_LABEL } });
  await u.wait(250);
  // Indomitable (a talent) may ask whether to ignore the stress: decline, the plain push is the rule under test.
  const take = (await u.all("dialog-action")).find((b) => /^Take \d+ stress$/.test(b.label || ""));
  if (take) await u.tap("dialog-action", { where: { label: take.label } });
  await u.wait(150);
  return u.read("roll-result");
}

// The attribute the cases roll: the hero's largest pool, so the faces lists are long enough to matter.
async function bigAttr(u) {
  const c = await hero(u);
  return ATTRS.slice().sort((a, b) => c.attributes[b] - c.attributes[a])[0];
}

const dice = (r) => String(r.dice || "").split(",").filter(Boolean).map(Number);

/* A pool of `n` with the given leading faces, the rest filled with `fill`. */
const faces = (n, lead, fill) => [...lead, ...Array(Math.max(0, n - lead.length)).fill(fill)].slice(0, Math.max(n, lead.length));

async function rollCase(u, lead, fill) {
  const a = await bigAttr(u); const n = await poolOf(u, a);
  return { n, a, r: await rollAttr(u, a, faces(n, lead, fill)) };
}

/* ------------------------------------------------------------ the story's event check (Ch.9) */
async function eventCheck(u, two) {
  // Issue #1 opens on the alert; the alert's own result ends in "Make the event check" (loop step 2).
  await go(u, "story"); await u.wait(300);
  if (await u.has("story-choice", { key: "alert" })) {
    await u.tap("story-choice", { where: { key: "alert" } }); await u.wait(250);
    if (await u.has("choice", { label: "Pick for me" })) { await u.tap("choice", { where: { label: "Pick for me" } }); await u.wait(400); }
  }
  const before = await u.eval(() => { try { return JSON.parse(localStorage.getItem("invincible:solo") || "{}").crisisLevel || 0; } catch (_) { return 0; } });
  await u.dice(two.map((v) => [6, v]));
  if (await u.has("dialog-action", { label: "Make the event check" })) await u.tap("dialog-action", { where: { label: "Make the event check" } });
  else await u.tap("story-choice", { where: { key: "event" } });
  if (!(await u.waitFor("event-check", null, 3000))) throw new Error("no event check result on screen");
  const r = await u.read("event-check");
  return { ...r, before };
}
const eventCase = (id, two, want) => ({
  id, kind: "edge", rule: "event-check", cite: "Rulebook — Ch.9, Crisis Mode: the event check", dice: null,
  run: (u) => eventCheck(u, two),
  expect: (r) => {
    const p = [];
    if (+r.value !== two[0] + two[1]) p.push(`the dice were ${two.join("+")}, the app read ${r.value}`);
    const rise = +r.levelafter - +r.levelbefore;
    if (rise !== want.rise) p.push(`2D6 = ${two[0] + two[1]} should raise the crisis level by ${want.rise}, it rose by ${rise}`);
    if (+r.events !== want.events) p.push(`2D6 = ${two[0] + two[1]} should add ${want.events} crisis event(s), the app added ${r.events}`);
    if (+r.opportunity !== want.opp) p.push(`2D6 = ${two[0] + two[1]} should ${want.opp ? "" : "not "}be an opportunity`);
    // What the screen says must match what happened (the book's table line for this total).
    const said = r.text || "";
    const line = want.events === 2 ? /two crisis events/i : want.events === 1 ? /one crisis event/i : want.opp ? /opportunity/i : /no event/i;
    if (!line.test(said)) p.push(`2D6 = ${two[0] + two[1]}: the screen says "${said}", the table says ${line.source.replace(/\\/g, "")}`);
    return p;
  },
});

/* ------------------------------------------------------------ creation (Ch.2 / Ch.3) */
let made = 0;
async function makeHero(u) {
  const rank = RANK_ORDER[made++ % 4];
  await go(u, "create"); await u.wait(200);
  await u.tap("rank-card", { index: RANK_ORDER.indexOf(rank) });
  await u.wait(150);
  await u.tap("wizard-quick");
  await u.wait(150);
  await u.tap("dialog-action", { where: { label: "Roll me a hero" } });
  await u.wait(250);
  await u.tap("wizard-create");
  await u.wait(300);
  if (await u.has("dialog-action", { label: "Save anyway" })) throw new Error("the quick build made an illegal hero (the wizard offered Save anyway)");
  await go(u, "sheet"); await u.wait(150);
  const hud = await u.read("hero-hud");
  return { rank, hud, c: await hero(u) };
}

function checkHero({ rank, hud, c }) {
  const p = []; const R = RANKS[rank];
  if (!c) return ["no hero was saved"];
  if (c.identity.rank !== rank) p.push(`picked ${rank}, the hero is ${c.identity.rank}`);
  const a = c.attributes;
  for (const k of ATTRS) if (!(a[k] >= 1 && a[k] <= R.max)) p.push(`${k} ${a[k]} is outside 1–${R.max} for ${rank}`);
  const count = (name) => (c.talents || []).filter((t) => (t.name || t) === name).length;
  const health = ceilHalf(a.fighting + a.agility + a.strength) + 2 * Math.min(5, count("Durable"));
  const resolve = ceilHalf(a.reason + a.intuition + a.presence) + 2 * Math.min(5, count("Determined"));
  if (+hud.healthmax !== health) p.push(`Health should be ceil((FTG+AGL+STR)/2) + 2 per Durable = ${health}, the sheet says ${hud.healthmax}`);
  if (+hud.resolvemax !== resolve) p.push(`Resolve should be ceil((RSN+ITN+PRS)/2) + 2 per Determined = ${resolve}, the sheet says ${hud.resolvemax}`);
  if (+hud.health !== health) p.push(`a new hero should start at full Health ${health}, has ${hud.health}`);
  const drawbacks = (c.drawbacks || []).length;
  if (drawbacks > 2) p.push(`${drawbacks} drawbacks — at most 2 at creation`);
  // Levels: 0 basic · 1 Major · 2 Massive · 3 Monstrous (each a power slot).
  const NAMES = ["basic", "major", "massive", "monstrous"];
  const levels = (c.powers || []).map((x) => (typeof x.level === "number" ? NAMES[x.level] : String(x.level || "basic").toLowerCase()));
  if (!levels.length) p.push("no powers — at least 1");
  if (levels.includes("monstrous")) p.push("a Monstrous power at creation");
  if (levels.includes("massive") && rank !== "cosmic") p.push(`a Massive power at ${rank} (Cosmic Champion only)`);
  // Points spent exactly: rank points (+2 solo) + 1 per drawback − 1 per extra talent − 1 per extra
  // power source ± 2 per power slot traded (a level, or a boost, is a slot; a limit pays one).
  const slots = (c.powers || []).reduce((n, x, i) => n + NAMES.indexOf(levels[i]) + 1 + (x.boosts || []).length - (x.limits || []).length, 0);
  const freeTalents = 2 + (c.identity.solo ? 1 : 0);
  const extraTalents = Math.max(0, (c.talents || []).length - freeTalents);
  const sources = Math.max(1, (c.identity.powerSources || []).length);
  const budget = R.points + (c.identity.solo ? 2 : 0) + drawbacks - extraTalents - (sources - 1) + 2 * (R.powers - slots);
  const spent = ATTRS.reduce((n, k) => n + a[k], 0);
  if (spent !== budget) p.push(`attributes total ${spent}; ${rank} with these trades gives ${budget}`);
  return p;
}

const rulebook = {
  mode: "solo",
  setDice: "(list) => { const q = (window.__pbDice = window.__pbDice || []); for (const [s, v] of list) { if (s === 66) q.push(Math.floor(v / 10), v % 10); else if (s === 3) q.push(v * 2); else q.push(v); } }",

  // One hero for every check: the title screen's Play rolls a legal one and opens Issue #1.
  async setup(u) {
    await u.tap("play-first-issue");
    await u.waitFor("story-choice", null, 4000);
    await go(u, "sheet");
  },

  dice: [
    { id: "d6-fair", rule: "d6-faces", rolls: 300, roll: async (u) => { const a = await bigAttr(u); const r = await rollAttr(u, a); await closeAll(u); return r; },
      value: (r) => dice(r), expect: { faces: 6 } },
    { id: "pool-success", rule: "success-one-six", from: "d6-fair",
      expect: { p: (r) => 1 - Math.pow(5 / 6, +r.pool), hit: (r) => r.outcome === "success" } },
  ],

  cases: [
    { id: "no-six-fails", kind: "edge", rule: "success-one-six", cite: "Rulebook — Ch.4, rolling dice", run: (u) => rollCase(u, [], 5),
      expect: ({ n, r }) => [...(+r.pool !== n ? [`the guide said ${n} dice, the roll used ${r.pool}`] : []), ...(r.outcome !== "failure" ? [`no 6 in ${r.dice} should fail, the app says ${r.outcome}`] : [])] },
    { id: "one-six-succeeds", kind: "edge", rule: "success-one-six", cite: "Rulebook — Ch.4, rolling dice", run: (u) => rollCase(u, [6], 5),
      expect: ({ r }) => [...(r.outcome !== "success" ? [`one 6 in ${r.dice} should succeed, the app says ${r.outcome}`] : []), ...(+r.stunts !== 0 ? [`one 6 buys no stunt, the app gives ${r.stunts}`] : [])] },
    { id: "all-sixes", kind: "edge", rule: "stunts", cite: "Rulebook — Ch.4, stunts", run: (u) => rollCase(u, [], 6),
      expect: ({ n, r }) => (+r.stunts !== n - 1 ? [`${n} sixes buy ${n - 1} stunts, the app gives ${r.stunts}`] : []) },
    { id: "all-ones", kind: "edge", rule: "success-one-six", cite: "Rulebook — Ch.4, rolling dice", run: (u) => rollCase(u, [], 1),
      expect: ({ r }) => (r.outcome !== "failure" || +r.ones !== dice(r).length ? [`all 1s should fail with every die a 1: ${r.dice} → ${r.outcome}, ${r.ones} ones`] : []) },
    { id: "push-keeps-6-and-1", kind: "edge", rule: "push", cite: "Rulebook — Ch.4, pushing",
      run: async (u) => { const { n, r } = await rollCase(u, [6, 1], 3); const after = await push(u, Array(Math.max(0, n - 2)).fill(2)); return { n, r, after }; },
      expect: ({ n, r, after }) => {
        if (!after) return [`a roll of ${r.dice} with Resolve left should be pushable`];
        const d = dice(after); const p = [];
        if (d.length !== n) p.push(`a push keeps the pool size ${n}, now ${d.length}`);
        if (d[0] !== 6 || d[1] !== 1) p.push(`the 6 and the 1 stay; after the push the dice read ${after.dice}`);
        if (d.slice(2).some((x) => x !== 2)) p.push(`the other dice are re-rolled (set to 2), now ${after.dice}`);
        if (+after.stress !== 1) p.push(`one 1 showing costs 1 stress, the app charged ${after.stress}`);
        if (after.outcome !== "success") p.push("a 6 is still a success after the push");
        return p;
      } },
    { id: "push-new-sixes-count", kind: "edge", rule: "push", cite: "Rulebook — Ch.4, pushing",
      run: async (u) => { const { n, r } = await rollCase(u, [], 4); const after = await push(u, Array(n).fill(6)); return { n, r, after }; },
      expect: ({ n, after }) => (!after ? ["a failed roll with Resolve left should be pushable"]
        : [...(+after.sixes !== n ? [`all ${n} re-rolled dice came up 6, the app counts ${after.sixes}`] : []), ...(+after.stress !== 0 ? [`no 1s showing costs no stress, the app charged ${after.stress}`] : []), ...(+after.stunts !== n - 1 ? [`${n} sixes after a push buy ${n - 1} stunts, the app gives ${after.stunts}`] : [])]) },
    { id: "one-push-only", kind: "edge", rule: "double-push", cite: "Rulebook — Ch.4, pushing; Ch.3, talents",
      run: async (u) => { const { n, a } = await rollCase(u, [], 3); await push(u, Array(n).fill(3)); const again = await u.has("dialog-action", { label: PUSH_LABEL }); const c = await hero(u); return { a, again, talent: (c.talents || []).some((t) => (t.name || t) === DOUBLE_PUSH[a]) }; },
      expect: ({ a, again, talent }) => (again === talent ? [] : [talent ? `${DOUBLE_PUSH[a]} allows a second push on ${a}; the app offers none` : `a ${a} roll is pushed once only (no ${DOUBLE_PUSH[a]}); the app offers a second push`]) },
    eventCase("event-2", [1, 1], { rise: 2, events: 2, opp: 0 }),
    eventCase("event-3", [1, 2], { rise: 1, events: 1, opp: 0 }),
    eventCase("event-4", [2, 2], { rise: 1, events: 1, opp: 0 }),
    eventCase("event-5", [2, 3], { rise: 0, events: 0, opp: 0 }),
    eventCase("event-10", [5, 5], { rise: 0, events: 0, opp: 0 }),
    eventCase("event-11", [5, 6], { rise: 0, events: 0, opp: 1 }),
    eventCase("event-12", [6, 6], { rise: 0, events: 0, opp: 1 }),
  ],

  random: [
    { id: "random-heroes", rule: "creation-budget", rules: ["attr-range", "creation-limits", "derived-maxima"], count: 40, make: makeHero, check: checkHero },
  ],

  data: [
    { file: "data.js", pattern: "points: (\\d+), attrMax" },
    { file: "data-solo.js", pattern: "range: \\[(\\d+), \\d+\\], text: \"(?:Roll for|No event|Opportunity)" },
    // Upper bounds — not the last row's 12, which no 2D6 can pass (an inert change).
    { file: "data-solo.js", pattern: "range: \\[\\d+, (\\d+)\\], text: \"(?:Roll for|No event)" },
  ],
};

module.exports = { rulebook, RANKS };
