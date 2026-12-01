/* Invincible referee — the rules worked out again from what the screen shows.
   Written from the rulebook as recorded in CLAUDE.md §3 (Ch.4 dice, Ch.9 Crisis Mode), never from
   the app's code. Every function returns findings: [{ type, message, detail }]. Readings come from
   the app's invisible data-bot-* tags (see bots/adapters/invincible/index.js for the tag list). */

const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
const list = (v) => (v === undefined || v === null || v === "" ? [] : String(v).split(",").map(Number));
const count = (a, f) => a.filter((x) => x === f).length;
const bad = (message, detail = "") => ({ type: "rules", message, detail });

/* ---------------------------------------------------------------- Ch.4: dice pools (§3.1) */

// Pool size = the attribute; ± dice modifiers; a pool never drops below 1 die.
function poolSize(r, hero) {
  const out = [];
  const base = num(r.base), mods = num(r.mods) || 0, pool = num(r.pool);
  if (base === null || pool === null) return out;
  const want = Math.max(1, base + mods);
  if (pool !== want) out.push(bad(`Pool ${pool} for ${r.attr || "a roll"}: the rules give max(1, ${base} ${mods >= 0 ? "+" : "−"} ${Math.abs(mods)}) = ${want}`));
  if (hero && r.attr && hero[r.attr] !== undefined && num(hero[r.attr]) !== base) {
    out.push({ type: "consistency", message: `The roll used ${r.attr.toUpperCase()} ${base}, the hero's sheet shows ${hero[r.attr]}` });
  }
  return out;
}

// D6 faces; one die per pool point (before any push); the count of 6s.
function diceFaces(r) {
  const out = [];
  const dice = list(r.dice);
  if (dice.some((d) => !(d >= 1 && d <= 6) || !Number.isInteger(d))) out.push(bad(`A D6 showed ${dice.join(",")}`));
  if (num(r.pool) !== null && dice.length !== num(r.pool)) out.push(bad(`Pool ${r.pool} but ${dice.length} dice were rolled (${dice.join(",")})`));
  if (num(r.sixes) !== count(dice, 6)) out.push(bad(`Dice ${dice.join(",")} hold ${count(dice, 6)} sixes; the app counts ${r.sixes}`));
  return out;
}

// One 6 = success; no 6s = failure.
function success(r) {
  const dice = list(r.dice);
  const want = count(dice, 6) > 0 ? "success" : "failure";
  return r.outcome && r.outcome !== want ? [bad(`Dice ${dice.join(",")}: the app says ${r.outcome}, the rules say ${want}`)] : [];
}

// Every 6 beyond the first buys a stunt.
function stunts(r) {
  const dice = list(r.dice);
  const want = Math.max(0, count(dice, 6) - 1);
  return num(r.stunts) !== want ? [bad(`Dice ${dice.join(",")}: ${want} stunt(s) by the rules, the app offers ${r.stunts}`)] : [];
}

// Push: re-roll every die showing neither 6 nor 1; all dice count; each 1 showing costs 1 stress.
function push(r) {
  const out = [];
  const before = list(r.predice), after = list(r.dice);
  if (!before.length) return out;
  if (after.length !== before.length) out.push(bad(`A push changed the pool from ${before.length} to ${after.length} dice`));
  for (const keep of [6, 1]) {
    if (count(after, keep) < count(before, keep)) out.push(bad(`A push re-rolled a ${keep}: before ${before.join(",")}, after ${after.join(",")}`));
  }
  if (num(r.pushes) === 1 && num(r.stress) !== count(after, 1)) {
    out.push(bad(`After the push the dice show ${count(after, 1)} one(s), so ${count(after, 1)} stress; the app charged ${r.stress}`, `dice ${after.join(",")}`));
  }
  return out;
}

// No push at 0 Resolve, on a passive roll, or as the defender.
function pushLegal(r, hero, pushOffered) {
  if (!pushOffered) return [];
  const why = num(hero && hero.resolve) === 0 ? "the hero has 0 Resolve" : r.passive ? "the roll is passive" : r.defending ? "the hero is the defender" : null;
  return why ? [bad(`A push was offered although ${why}`)] : [];
}

/* ---------------------------------------------------------------- Ch.4: damage (§3.10) */

// Armor subtracts from each damage instance; Health never drops below 0.
function damage(d) {
  const before = num(d.before), amount = num(d.amount), armor = num(d.armor) || 0, after = num(d.healthafter);
  if ([before, amount, after].some((x) => x === null)) return [];
  const want = Math.max(0, before - Math.max(0, amount - armor));
  return after !== want ? [bad(`${d.target}: ${before} Health, ${amount} damage vs Armor ${armor} → ${want} by the rules; the app shows ${after}`)] : [];
}

/* ---------------------------------------------------------------- Ch.9: Crisis Mode (§3.20) */

const CRISIS_LADDER = [["remote", 6], ["distant", 5], ["approaching", 4], ["soon", 3], ["looming", 2], ["imminent", 1], ["now", 0]];
const OBJECTIVE_LADDER = [["outOfReach", 1], ["farOff", 2], ["manageable", 3], ["near", 4], ["withinReach", 5], ["achievable", 6], ["reached", 0]];
const MODE_CRISIS_DICE = { alert: 0, cautious: 1, rushed: -1 };   // movement mode → crisis dice
const phasePenalty = (level) => (level >= 8 ? -2 : level >= 4 ? -1 : 0); // low 0–3 · medium 4–7 · high 8–10

// Event check, 2D6: 2 → two crisis events, crisis +2 · 3–4 → one event, +1 · 5–10 → nothing · 11–12 → opportunity.
function eventCheck(e) {
  const v = num(e.value), before = num(e.levelbefore), after = num(e.levelafter), events = num(e.events) || 0;
  const out = [];
  if (!(v >= 2 && v <= 12)) return [bad(`An event check (2D6) showed ${v}`)];
  const [rise, ev, opp] = v === 2 ? [2, 2, 0] : v <= 4 ? [1, 1, 0] : v <= 10 ? [0, 0, 0] : [0, 0, 1];
  if (after !== Math.min(10, before + rise)) out.push(bad(`Event check ${v}: crisis level ${before} → ${Math.min(10, before + rise)} by the rules; the app shows ${after}`));
  if (events !== ev) out.push(bad(`Event check ${v}: ${ev} crisis event(s) by the rules; the app added ${events}`));
  if (num(e.opportunity) !== opp) out.push(bad(`Event check ${v}: ${opp ? "an opportunity event is due" : "no opportunity is due"}; the app says otherwise`));
  return out;
}

// Crisis timer: threat dice by proximity (± movement mode, +1 a lengthy action), each 6 one step
// closer; reaching Now fires the event and raises the crisis level by 1.
function crisisTimer(t) {
  const out = [];
  const idx = CRISIS_LADDER.findIndex(([k]) => k === t.from);
  if (idx < 0) return [bad(`Unknown crisis-timer proximity ${t.from}`)];
  const faces = list(t.faces);
  const dice = Math.max(1, CRISIS_LADDER[idx][1] + (MODE_CRISIS_DICE[t.mode] ?? 0) + (num(t.pace) || 0));
  if (faces.length !== dice) out.push(bad(`Crisis timer at ${t.from} (${t.mode}, pace ${t.pace}): ${dice} threat dice by the rules; the app rolled ${faces.length}`));
  const sixes = count(faces, 6);
  const to = CRISIS_LADDER[Math.min(CRISIS_LADDER.length - 1, idx + sixes)][0];
  if (t.to !== to) out.push(bad(`Crisis timer ${t.from} + ${sixes} six(es) → ${to} by the rules; the app moved it to ${t.to}`));
  const fired = to === "now";
  if ((num(t.fired) === 1) !== fired) out.push(bad(`Crisis timer reached ${to}: it ${fired ? "fires" : "does not fire"} by the rules`));
  const want = fired ? Math.min(10, num(t.levelbefore) + 1) : num(t.levelbefore);
  if (num(t.levelafter) !== want) out.push(bad(`A ${fired ? "fired" : "quiet"} crisis timer: crisis level ${t.levelbefore} → ${want} by the rules; the app shows ${t.levelafter}`));
  return out;
}

// Objective timer: progress dice by status (−1 medium, −2 high crisis); 1s cancel 6s; a net
// positive moves it that many steps; a net negative pushes it one step back.
function objectiveTimer(o) {
  const out = [];
  const idx = OBJECTIVE_LADDER.findIndex(([k]) => k === o.from);
  if (idx < 0) return [bad(`Unknown objective status ${o.from}`)];
  const faces = list(o.faces);
  const dice = Math.max(1, OBJECTIVE_LADDER[idx][1] + phasePenalty(num(o.level)));
  if (faces.length !== dice) out.push(bad(`Objective at ${o.from}, crisis level ${o.level}: ${dice} progress dice by the rules; the app rolled ${faces.length}`));
  const net = count(faces, 6) - count(faces, 1);
  const toIdx = net > 0 ? Math.min(OBJECTIVE_LADDER.length - 1, idx + net) : net < 0 ? Math.max(0, idx - 1) : idx;
  const to = OBJECTIVE_LADDER[toIdx][0];
  if (o.to !== to) out.push(bad(`Objective ${o.from}, dice ${faces.join(",")} (net ${net}) → ${to} by the rules; the app moved it to ${o.to}`));
  return out;
}

/* ---------------------------------------------------------------- invariants (§3.5, §3.3) */

function vitals(h) {
  const out = [];
  const chk = (v, lo, hi, what) => { const n = num(v); if (n === null) return; if (n < lo || (hi !== null && n > hi)) out.push({ type: "invariant", message: `${what} is ${n} (allowed ${lo}–${hi ?? "∞"})` }); };
  chk(h.health, 0, num(h.healthmax), "Health");
  chk(h.resolve, 0, num(h.resolvemax), "Resolve");
  chk(h.level, 0, 10, "Crisis level");
  chk(h.karma, 0, null, "Karma");
  return out;
}


/* ---------------------------------------------------------------- table play (§3.2, §3.3, §3.11, §3.17) */

// Opposed (block / dodge): each defender 6 cancels one attacker 6; the attack needs one left over;
// a block with MORE 6s than the attack is a counterattack.
function opposed(a) {
  const out = [];
  const atk = num(a.sixes), def = num(a.defsixes), eff = num(a.effective);
  if ([atk, def, eff].some((x) => x === null)) return out;
  const want = Math.max(0, atk - def);
  if (eff !== want) out.push(bad(`${a.attacker} → ${a.target}: ${atk} six(es) against a ${a.defence} with ${def} → ${want} left by the rules; the app counts ${eff}`));
  const counter = a.defence === "block" && def > atk;
  if ((a.counter === "1") !== counter) out.push(bad(`${a.target} blocked with ${def} six(es) against ${atk}: ${counter ? "a counterattack is due" : "no counterattack"} by the rules; the app says otherwise`));
  return out;
}

// Initiative: a card 1–10 each, no two the same; the combatant up is the unacted, unbroken one
// (not losing the turn) with the lowest card.
function initiative(cards) {
  const out = [];
  const nums = cards.map((c) => num(c.card)).filter((n) => n !== null);
  if (nums.some((n) => !(n >= 1 && n <= 10))) out.push(bad(`An initiative card outside 1–10: ${nums.join(",")}`));
  if (cards.length <= 10 && new Set(nums).size !== nums.length) out.push(bad(`Two combatants hold the same initiative card: ${cards.map((c) => `${c.name} #${c.card}`).join(", ")}`));
  const ready = cards.filter((c) => !c.acted && num(c.health) > 0 && !c.losesturn && num(c.card) !== null).sort((a, b) => num(a.card) - num(b.card));
  const up = cards.find((c) => c.up === "1");
  const want = ready[0];
  if ((up && up.id) !== (want && want.id)) out.push(bad(`${want ? `${want.name} (card #${want.card})` : "Nobody"} should act now; the board says ${up ? `${up.name} (card #${up.card})` : "nobody"}`));
  return out;
}

// End of an action scene: Health + STRENGTH; end of a social scene: Resolve + PRESENCE; capped.
function recovery({ what, attr, rating, before, max, after, who }) {
  const r = num(rating), b = num(before), m = num(max), a = num(after);
  if ([r, b, m, a].some((x) => x === null)) return [];
  const want = Math.min(m, b + r);
  return a !== want ? [bad(`${who}: ${what} ${b} + ${attr} ${r} (max ${m}) → ${want} by the rules; the app shows ${a}`)] : [];
}

// End of session: +1 per earn "yes" (overcoming the flaw is 2, in place of the flaw's 1), −1 per bad
// "yes"; karma never below 0.
function karmaNet(qs, before, after, who) {
  const on = (k) => qs.some((q) => q.key === k && q.checked);
  const overcome = on("flawOvercome");
  const gained = qs.filter((q) => q.kind === "earn" && q.checked && !(overcome && q.key === "flaw")).length + (overcome ? 2 : 0);
  const lost = qs.filter((q) => q.kind === "bad" && q.checked).length;
  const want = Math.max(0, before + gained - lost);
  return after !== want ? [bad(`${who}: karma ${before} + ${gained} − ${lost} → ${want} by the rules; the app shows ${after}`, qs.filter((q) => q.checked).map((q) => q.key).join(","))] : [];
}

module.exports = { opposed, initiative, recovery, karmaNet, num, list, poolSize, diceFaces, success, stunts, push, pushLegal, damage, eventCheck, crisisTimer, objectiveTimer, vitals, CRISIS_LADDER, OBJECTIVE_LADDER };
