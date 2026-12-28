// combat.js — initiative, combatant cards, the generic progress/challenge tracker,
// and the scene / session / adventure lifecycle engine with confirmation + one-step undo.

import { el, clear, uid, clamp, d6, dieEl, tableLookup, pickOne, ceilHalf } from "./core.js";
import { modal, showToast, confirmModal, promptModal, chooseModal, announce, helpPanel, sfx } from "./ui.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import * as Store from "./store.js";
import * as Roller from "./roller.js";
import { Settings } from "./settings.js";
import * as Journal from "./journal.js";
import { NPC_PROFILES, CREATURES } from "../data-npcs.js";
import { icon } from "./icons.js";
import { ADVERSARIES } from "../data-monsters.js";
import { BINARY_ENGINE } from "../data-solo.js";
import { undoButton } from "./undo.js";
import { spendStress, chargePush, showRollResult, whenRolled, askManualFaces, PUSH_LABEL, pushCost, pushNote } from "./power-automation.js";

/* ---------------------------------------------------------------- state */

export function newCombat() {
  return { active: true, round: 1, combatants: [], wreckedZones: [], log: [], startedAt: Date.now() };
}

function getCombat() { return Store.getCombat(); }
function save(c) { return Store.saveCombat(c); }

/* ---------------------------------------------------------------- initiative */

export function drawInitiative(combat) {
  // One deck of ten cards, shuffled (§3.17). Every card drawn leaves the deck, so no two
  // combatants ever hold the same number while there are ten or fewer of them.
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  let deck = shuffle(Array.from({ length: 10 }, (_, i) => i + 1));
  const surprised = combat.combatants.filter((c) => c.surprised);
  const others = combat.combatants.filter((c) => !c.surprised);
  // Surprised defenders take the WORST cards (the highest numbers), handed out randomly — first
  // round only. (Previously this took random cards from the shuffled deck.)
  const worst = shuffle(Array.from({ length: 10 }, (_, i) => 10 - i).slice(0, Math.min(10, surprised.length)));
  deck = deck.filter((n) => !worst.includes(n));
  const draw = () => (deck.length ? deck.pop() : 1 + Math.floor(Math.random() * 10));
  // Heroes draw before NPCs; Fast Reflexes draws two, keeps one and shuffles the other back.
  const order = [...others.filter((c) => c.side !== "adversary"), ...others.filter((c) => c.side === "adversary")];
  for (const c of order) {
    let card = draw();
    if (c.fastReflexes && deck.length) {
      const second = deck.pop();
      deck.push(Math.max(card, second));
      card = Math.min(card, second);
      shuffle(deck);
    }
    c.card = card;
  }
  surprised.forEach((c, i) => { c.card = worst[i] ?? draw(); c.surprised = false; });
  combat.combatants.forEach((c) => { c.acted = false; c.held = false; c.actions = { full: true, quick: true }; });
  combat.combatants.sort((a, b) => (a.card || 99) - (b.card || 99));
  return combat;
}

/**
 * A combatant joining a round in progress draws one card; everyone else keeps theirs and keeps
 * whether they have acted. A full redraw belongs to the start of a round, not to reinforcements.
 */
export function dealCard(combat, cb) {
  const taken = new Set(combat.combatants.map((c) => c.card).filter(Boolean));
  const free = Array.from({ length: 10 }, (_, i) => i + 1).filter((n) => !taken.has(n));
  cb.card = free.length ? pickOne(free) : 1 + Math.floor(Math.random() * 10);
  cb.acted = false;
  cb.held = false;
  cb.actions = { full: true, quick: true };
  combat.combatants.sort((a, b) => (a.card || 99) - (b.card || 99));
  return combat;
}

/**
 * Spend what an attack costs and end the attacker's turn (§3.17). Every attack kind is a full
 * action; a charge is full + quick. With the full action gone the turn is over, so `acted` is set
 * and `currentTurn` moves on to the next card.
 */
export function spendAttackTurn(combat, attacker, kind) {
  attacker.actions = attacker.actions || { full: true, quick: true };
  attacker.actions.full = false;
  if (kind === "charge") attacker.actions.quick = false;
  attacker.acted = true;
  return currentTurn(combat);
}

/** Blocking and dodging are quick actions taken out of turn — they cost the action, not the turn. */
export function spendDefence(target) {
  target.actions = target.actions || { full: true, quick: true };
  target.actions.quick = false;
  return target;
}

/** Whose turn it is: lowest card first, skipping anyone who has already acted (§3.17). */
/**
 * The mechanical flags CONDITIONS carries (§3.9) — losesTurn, noPhysicalActions, outOfAction,
 * noPush, recurringDamage. They were extracted at Phase 0 and read by nothing, so a stunned
 * combatant still took their turn and an immobilised one still threw punches.
 */
export function conditionFlags(conditions = {}) {
  const out = { losesTurn: null, noPhysicalActions: null, outOfAction: null, noPush: null, recurringDamage: null };
  for (const [key, on] of Object.entries(conditions)) {
    if (!on) continue;
    const def = R.findCondition(key);
    if (!def?.effect) continue;
    for (const flag of Object.keys(out)) if (def.effect[flag] && !out[flag]) out[flag] = def.name;
  }
  return out;
}

export function currentTurn(combat) {
  // A combatant who loses their turn is skipped, exactly as if they had acted.
  return combat.combatants.find((c) => !c.acted && c.health > 0 && !conditionFlags(c.conditions).losesTurn) || null;
}

export function combatantFromCharacter(c) {
  const s = Derived.summary(c);
  return {
    id: uid("cbt"), refId: c.id, name: c.identity.heroName || c.identity.realName || "Hero",
    side: "hero", attrs: s.attributes, health: c.state.health, maxHealth: s.maxHealth,
    resolve: c.state.resolve, maxResolve: s.maxResolve, armor: s.armor.value,
    slugfest: s.slugfest, conditions: {}, altitude: "ground", zone: 1,
    minionCount: 0, huge: false, card: null, acted: false,
    fastReflexes: R.hasTalent(c, "Fast Reflexes"),
    actions: { full: true, quick: true },
  };
}

export function combatantFromProfile(p, { count = 1 } = {}) {
  const isMinion = !!p.minion;
  return {
    id: uid("cbt"), refId: null, name: p.name, side: "adversary",
    attrs: p.attrs, health: isMinion ? count : (p.health || 1), maxHealth: isMinion ? count : (p.health || 1),
    resolve: p.resolve || 1, maxResolve: p.resolve || 1,
    armor: guessArmor(p), slugfest: p.slugfest || 1, conditions: {},
    altitude: "ground", zone: 1, minionCount: isMinion ? count : 0, huge: !!p.huge,
    card: null, acted: false, actions: { full: true, quick: true },
    profile: p.name, talents: p.talents || [], powers: p.powers || [], gear: p.gear || [], drawbacks: p.drawbacks || [],
    // The book prints a second block for profiles with an alternate form, and a separate
    // emanation damage where EMANATION replaces the Slugfest bonus (§3.5). Both were dropped
    // here, so a Werewolf could never be in human form and Furnace could never emanate.
    slugfestEmanation: p.slugfestEmanation ?? null,
    alt: (p.altAttrs || p.altHealth != null || p.altSlugfest != null || p.altResolve != null)
      ? { attrs: p.altAttrs || null, health: p.altHealth ?? null, resolve: p.altResolve ?? null, slugfest: p.altSlugfest ?? null }
      : null,
    altActive: false,
  };
}

/**
 * Swap a combatant between its printed forms. Only what the book prints is applied; anything it
 * does not print for the alternate form keeps the base value.
 */
export function toggleCombatantForm(cbt) {
  if (!cbt.alt) return cbt;
  const base = cbt.baseForm || { attrs: cbt.attrs, maxHealth: cbt.maxHealth, maxResolve: cbt.maxResolve, slugfest: cbt.slugfest };
  if (cbt.altActive) {
    cbt.attrs = base.attrs; cbt.maxHealth = base.maxHealth; cbt.maxResolve = base.maxResolve; cbt.slugfest = base.slugfest;
  } else {
    cbt.baseForm = base;
    if (cbt.alt.attrs) cbt.attrs = cbt.alt.attrs;
    if (cbt.alt.health != null) cbt.maxHealth = cbt.alt.health;
    if (cbt.alt.resolve != null) cbt.maxResolve = cbt.alt.resolve;
    if (cbt.alt.slugfest != null) cbt.slugfest = cbt.alt.slugfest;
  }
  cbt.altActive = !cbt.altActive;
  cbt.health = Math.min(cbt.health, cbt.maxHealth);
  cbt.resolve = Math.min(cbt.resolve, cbt.maxResolve);
  return cbt;
}

/** The best Armor a printed block wears, from its powers or its gear (a vest counts as much as a shell). */
export function guessArmor(p) {
  let best = 0;
  for (const text of [...(p.powers || []), ...(p.gear || [])].map(String)) {
    for (const m of text.matchAll(/Armor\s+(\d)(?!\s*vs)/g)) best = Math.max(best, Number(m[1]));
  }
  return best;
}

/* ---------------------------------------------------------------- where you are in the session */

/**
 * The one thing the whole app can agree on: which beat of §3.12 is live, and the single control
 * that carries it forward. Every surface reads this rather than guessing from its own state, so
 * "what do I do next" has the same answer on Home, the Sheet and the Action screen.
 */
/**
 * Solo play has its own spine (the Ch.9 loop), and running both at once is what made "what do I do
 * now" ambiguous: Home said "Start session" while the Solo screen said "Generate crisis alert". The
 * Solo module registers itself here at boot, so there is one answer wherever you are looking.
 * A hook rather than an import, because solo.js already imports this module.
 */
let stageProvider = null;
export function setStageProvider(fn) { stageProvider = fn; }
/** Crisis Mode also says whether a crisis is still open: a hero cannot rest until it is closed. */
let crisisLive = null;
export function setCrisisLive(fn) { crisisLive = fn; }

export function sessionStage(c = Store.activeCharacter()) {
  if (!c) return { key: "create", title: "Make a hero", why: "Nothing to play yet. Build a hero or take a published one.", label: "Create your hero", href: "#/create" };
  if (Settings.soloMode() && stageProvider) { const solo = stageProvider(c); if (solo) return solo; }
  const combat = getCombat();
  if (combat?.active) {
    const up = currentTurn(combat);
    return { key: "inAction", title: `Action scene — round ${combat.round}`,
      why: up ? `${up.name} acts now. Work down the initiative cards, then draw the next round.` : "Everyone has acted. Draw the next round or end the scene.",
      label: "Go to the action scene", href: "#/combat" };
  }
  const st = c.state.session || {};
  if (st.spendUnlocked || st.stage === "idle") {
    return { key: "start", title: "Not playing yet", why: "Karma can be spent now, in a safe location. When you sit down to play, start the session — that closes karma spending and opens the record.",
      label: "Start session", run: () => openLifecycle("start") };
  }
  const finish = { label: "Finish for now", run: () => openLifecycle("session") };
  if (st.stage === "afterAction") {
    return { key: "social", title: "The action scene is over", why: "Alternate scenes: a social scene now restores Resolve equal to your PRESENCE.",
      label: "End social scene", run: () => openLifecycle("social"), end: finish };
  }
  if (st.stage === "afterSocial") {
    return { key: "next", title: "Between scenes", why: "Back to the story: start the next action scene, or close the session if the issue is done.",
      label: "Start action scene", run: () => { startActionScene(); location.hash = "#/combat"; }, end: finish };
  }
  return { key: "open", title: "Session open", why: "Open with a briefing, then alternate action and social scenes.",
    label: "Start action scene", run: () => { startActionScene(); location.hash = "#/combat"; }, end: finish };
}

/** The stage rendered as the same "do this next" card the Solo screen uses. */
export function stageCard() {
  const s = sessionStage();
  const action = s.href
    ? el("a", { class: "btn primary big", href: s.href }, s.label)
    : el("button", { class: "btn primary big", onclick: () => s.run() }, s.label);
  // Home only: a compact bar. The full "what now" belongs to the Play screen; repeating the whole
  // card on Home and the Hero tab read as three different engines with three sets of buttons.
  return el("section", { class: "card next-step play-bar", id: "session-stage" },
    el("p", { class: "next-step-eyebrow", text: "Now" }),
    el("h2", { text: s.title }),
    el("div", { class: "row-actions" }, action,
      // Every stage that is mid-play can be finished from here. Not knowing how to stop is as
      // bad as not knowing how to start.
      s.end ? el("button", { class: "btn", onclick: () => s.end.run() }, s.end.label) : null,
      el("button", { class: "btn ghost", onclick: () => howToPlay() }, "How do I play?")));
}

/**
 * The whole game in three beats, with the buttons attached. Written for someone who has not read
 * the rulebook and does not intend to: start, keep going, finish.
 */
export function howToPlay() {
  const solo = Settings.soloMode();
  const s = sessionStage();
  const beat = (n, title, lines, action) => el("div", { class: "howto-beat" },
    el("p", { class: "next-step-eyebrow", text: `Part ${n}` }),
    el("h4", { text: title }),
    ...lines.map((t) => el("p", { class: "small", text: t })),
    action || null);

  const body = el("div", {},
    el("p", { class: "lede", text: solo
      ? "The app rolls the dice and throws trouble at you. You say what happens and what your hero does. There is no wrong answer."
      : "You play one hero. Someone describes a situation, you say what your hero does, and dice settle anything risky." }),
    el("p", { class: "muted small", text: `Right now you are at: ${s.title}.` }));

  body.append(beat(1, "Starting",
    solo
      ? ["Press Sound the crisis alert. The app rolls tonight's trouble.",
         "Make an event check to see if it gets worse, then take on the crisis. From then on the danger gets closer as time passes. Give your hero a goal."]
      : ["Press Start session. That closes karma spending and opens the record.",
         "Then start an action scene when trouble arrives, or just play out a social scene first."],
    solo && /^#\/story/.test(location.hash) ? null : el("button", { class: "btn tiny primary", onclick: () => { location.hash = solo ? "#/story" : "#/home"; if (!solo) openLifecycle("start"); } },
      solo ? "Go to the story" : "Start session")));

  body.append(beat(2, "Keeping it going",
    solo
      ? ["Decide what your hero does and press the big card that fits. The app rolls what it needs and tells you what changed.",
         "One 6 on the dice and it works. No 6 and it fails, but the story goes on. Write or tap a line whenever you like; you can always skip it.",
         "When the story brings your hero closer to the goal, press I got closer to my goal."]
      : ["Alternate action scenes and social scenes. Action costs Health; social scenes give Resolve back.",
         "Tap an attribute on your Sheet to roll it. One 6 succeeds; extra 6s buy stunts.",
         "This card always names the single next thing to do — you never have to work it out."],
    null));

  body.append(beat(3, "Finishing well",
    solo
      ? ["When you decide the danger is dealt with, press The danger is dealt with, under the big cards.",
         "Play a quiet scene, then Head home: all Health and Resolve come back, and goals you reached pay karma, the points that make your hero better.",
         "To stop part way, press Menu, then Stop for tonight. Everything is saved."]
      : ["Press Finish for now — that is End session.",
         "It runs the ten karma questions, applies Reputation, and unlocks karma spending until you start the next session.",
         "Everything you rolled and wrote is already in the Journal."],
    s.end && !solo ? el("button", { class: "btn tiny", onclick: () => s.end.run() }, s.end.label) : null));

  body.append(el("p", { class: "cite" },
    el("a", { href: "#/learn", class: "rules-link" }, "Longer walkthrough with worked examples")));

  return modal({ title: "How do I play?", body, size: "wide", actions: [{ label: "Got it", variant: "primary" }] });
}

/* ---------------------------------------------------------------- attacking from the board */

/**
 * The whole attack, resolved against a combatant already on the board: pick a kind, pick a target
 * off the initiative list, let the defender declare a block or dodge (rolled from their own
 * attributes, not typed in), roll, then APPLY the damage. Nothing is copied by hand.
 */
/* ---------------------------------------------------------------- what an attack is made with */

const profileOf = (cb) => [...NPC_PROFILES, ...ADVERSARIES].find((p) => p.name === cb.profile) || null;
const heroOf = (cb) => (cb.refId ? Store.getCharacter(cb.refId) : null);

/** A weapon with everything the book prints for it: older saves kept only its damage and bonus. */
function weaponData(item) {
  const lib = D.WEAPONS.find((w) => w.name.toLowerCase() === String(item.name).toLowerCase());
  return { ...item, range: item.range ?? lib?.range ?? null, features: item.features?.length ? item.features : lib?.features || [],
    bonus: item.bonus ?? lib?.bonus ?? 0, damage: item.damage || lib?.damage || 0, own: !lib };
}

/** What a printed foe can shoot with, read off its own gear and powers. Someone you named yourself can always shoot. */
export function foeShots(cb) {
  const gear = cb.disarmed ? [] : cb.gear || profileOf(cb)?.gear || [];
  const out = [];
  for (const [list, isPower] of [[gear, false], [cb.powers || [], true]]) {
    for (const text of list.map(String)) {
      const m = /^(.*?)\s*(?:\(|—)(.*?Range\s+(\d+)\/(\d+).*)$/.exec(text);
      if (!m) continue;
      const name = m[1].replace(/^(Major|Massive|Monstrous)\s+/, "");
      const boosts = ["Deadly Blast", "Potent Affliction", "Potent Stun"].filter((b) => text.includes(b));
      const rules = isPower ? Roller.powerAttackRules({ name, boosts }) : {};
      out.push({ name: m[1], range: [Number(m[3]), Number(m[4])], bonus: Number(/Bonus \+(\d)/.exec(m[2])?.[1] || 0),
        damage: Number(/Damage (\d+)/.exec(m[2])?.[1] || /inflicting (\d+) stress/.exec(m[2])?.[1] || cb.slugfest || 1),
        rules: { ...rules, sharp: /\bsharp\b/.test(m[2]) || boosts.includes("Deadly Blast"),
          ...(/\bSTUN\b/.test(m[2]) && !isPower ? { condition: "stunned", resist: { penalty: 0 } } : {}) } });
    }
  }
  if (!out.length && !cb.profile && !cb.disarmed) out.push({ name: "", damage: cb.slugfest || 1, bonus: 0, rules: {} });
  return out;
}

/** Everything this combatant can shoot with. A hero needs a ranged weapon or a power that shoots. */
function shotsOf(cb) {
  const hero = heroOf(cb);
  if (!hero) return foeShots(cb).map((w) => ({ label: w.name || "Shooting", weapon: w }));
  return [
    ...R.weaponItems(hero.inventory?.items).map(weaponData).filter((w) => (Roller.shoots(w) || w.own) && (w.damage || Roller.isStunWeapon(w)))
      .map((w) => ({ label: w.name, weapon: w })),
    ...(hero.powers || []).filter((p) => Roller.powerAttackKind(p) === "shooting").map((p) => ({ label: R.powerDisplayName(p), power: p })),
  ];
}
const swingsOf = (hero) => R.weaponItems(hero.inventory?.items).map(weaponData).filter((w) => !Roller.shoots(w));

/**
 * The dice a combatant rolls on the board. Injuries and conditions count here exactly as they do on
 * the Hero tab: a hurt or afflicted fighter defends and attacks with fewer dice, whoever they are.
 */
export function boardDice(cb, attr, { kind = null, dodge = false } = {}) {
  const hero = heroOf(cb);
  let dice;
  if (hero) dice = Derived.attributePool(hero, attr);
  else {
    dice = cb.attrs?.[attr] || 1;
    if (cb.conditions?.afflicted) dice += cb.conditions.afflictedPotent ? -4 : -3;
    // The worst injury counts, never the sum (§3.9).
    dice += Math.min(0, ...(cb.injuries || []).map((roll) => {
      const pen = D.CRITICAL_INJURIES.find((e) => e.roll === roll)?.penalty;
      return pen && pen.attrs.includes(attr) ? pen.dice : 0;
    }));
  }
  if (kind) dice += Derived.attackConditionMods(cb.conditions, kind).reduce((n, m) => n + m.value, 0);
  if (dodge && (hero ? R.hasTalent(hero, "Evasive") : (cb.talents || []).some((t) => /^Evasive/.test(t.name || t)))) dice += 2;
  return Math.max(1, dice);
}

/** Put a condition on a combatant, or take it off. A hero's conditions live on their own sheet. */
export function setCondition(cb, key, on = true, extra = {}) {
  cb.conditions = { ...cb.conditions, [key]: on, ...extra };
  if (cb.refId) Store.updateCharacter((ch) => { ch.state.conditions = { ...ch.state.conditions, [key]: on, ...extra }; }, { id: cb.refId });
  return cb;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * An attack, asked in the order that lets every question be backed out of: how, whom, with what,
 * the defence — and only then are actions spent and dice rolled.
 */
async function openAttack(attacker, combat, mount, { power = null, auto = false } = {}) {
  // An attack power (SNARE, BLAST, STUN …) is an attack like any other: a target on the board, a
  // declared defence, a roll — and on a hit its damage and its printed condition land (§3.14).
  const pdef = power ? R.findPower(power.name) : null;
  const heroChar = heroOf(attacker);
  if (auto && !(await foeStartsTurn(attacker, combat, mount))) return;
  const targets = combat.combatants.filter((c) => c.id !== attacker.id && c.health > 0);
  if (!targets.length) {
    // A fresh scene holds only the hero: "nobody left" would be false, and leaves no way on.
    const anyone = combat.combatants.some((c) => c.id !== attacker.id);
    showToast(anyone ? "Nobody left to attack." : "Nobody else is in the scene yet.", { variant: "warn",
      action: anyone ? undefined : { label: "Add an opponent", onClick: () => openAddCombatant(mount) } });
    return;
  }

  // A power is no way round being held: its punch or shot needs the body, unless it works by the mind alone.
  const stuck = pdef && stuckFor(attacker, power);
  if (stuck) { showToast(`${attacker.name} is stuck, and ${pdef.name} is an attack that needs room to move. Break free first.`, { variant: "warn" }); return; }

  // "Let the app play their turn": the enemy uses whichever attack it is better at — shooting only
  // with something to shoot — on anyone on the other side. Your own hero's defence is still asked.
  const shots = shotsOf(attacker);
  const better = shots.length && (attacker.attrs?.agility || 0) > (attacker.attrs?.fighting || 0) ? "shooting" : "slugfest";
  const n = (attr, kind) => plural(boardDice(attacker, attr, { kind }), "die", "dice");
  const with_ = shots.map((x) => x.label).filter((x) => x !== "Shooting").join(" or ");
  const kind = pdef ? Roller.powerAttackKind(power) : auto ? better : await chooseModal(`${attacker.name} attacks — how?`, [
    { label: "Slugfest", hint: `Punch or kick, up close: ${n("fighting", "slugfest")} (FIGHTING). They can try to block`, value: "slugfest", icon: "attack" },
    ...(shots.length ? [{ label: "Shooting", hint: `From a distance${with_ ? `, with ${with_}` : ""}: ${n("agility", "shooting")} (AGILITY). They can try to dodge`, value: "shooting", icon: "target" }] : []),
    { label: "Charge", hint: `Run straight into them: ${n("strength")} (STRENGTH). They cannot block, but they can dodge`, value: "charge", icon: "movement" },
    { label: "Grapple", hint: `Grab and hold them: ${n("fighting")} (FIGHTING). They can try to block`, value: "grapple", icon: "immobilised" },
  ], shots.length ? {} : { note: `${attacker.name} has nothing to shoot with, so shooting is not in the list.` });
  if (!kind) return;

  const others = targets.filter((t) => (t.side === "adversary") !== (attacker.side === "adversary"));
  const targetId = targets.length === 1 ? targets[0].id : auto && others.length ? pickOne(others).id : await chooseModal(pdef ? `${R.powerDisplayName(power)} — at whom?` : "Attack whom?", targets.map((t) => ({
    label: t.name + (t.minionCount > 0 ? ` (${t.health} left)` : ""),
    hint: `${t.altitude} · Health ${t.health}/${t.maxHealth}${t.armor ? ` · Armor ${t.armor}` : ""}${t.huge ? " · Huge" : ""}`,
    value: t.id, bot: { side: t.side, armor: t.armor || 0 } })));
  const target = targets.find((t) => t.id === targetId);
  if (!target) return;

  const conf = Roller.ATTACK_KINDS[kind];
  if (kind === "grapple" && target.huge) { showToast("Huge creatures cannot be grappled.", { variant: "warn" }); return; }
  if (pdef && target.huge && /useless against huge/i.test(pdef.summary || "")) { showToast(`${pdef.name} is useless against huge creatures.`, { variant: "warn" }); return; }

  // What it is made with. Backing out here backs out of the whole attack.
  let weapon = null;
  if (!pdef && kind === "shooting") {
    let shot = shots[0];
    if (shots.length > 1) {
      const i = auto ? shots.indexOf(pickOne(shots)) : await chooseModal("Shoot with what?", shots.map((x, k) => ({ label: x.label, value: k,
        hint: x.weapon ? weaponHint(x.weapon) : "A power" })));
      if (i === null || i === undefined) return;
      shot = shots[i];
    }
    if (shot.power) return openAttack(attacker, combat, mount, { power: shot.power });
    weapon = shot.weapon;
  } else if (!pdef && heroChar && (kind === "slugfest" || kind === "charge")) {
    const list = swingsOf(heroChar);
    if (list.length) {
      const pick = await chooseModal("Weapon?", [{ label: "Unarmed / powers", value: "__none" },
        ...list.map((w) => ({ label: w.name, hint: weaponHint(w), value: w.name }))]);
      if (!pick) return;
      weapon = list.find((w) => w.name === pick) || null;
    }
  }

  // Two printed modifiers: shooting inside a weapon's minimum range is −3 dice, and an unaware or
  // restrained target cannot block and gives +2. Each is asked only when it could be true.
  const flags = conditionFlags(target.conditions);
  const helpless = !!(flags.losesTurn || flags.noPhysicalActions);
  const situ = { unaware: false, underMinimumRange: false };
  const minRange = kind === "shooting" && Array.isArray(weapon?.range) && weapon.range[0] > 0;
  if (auto) situ.unaware = helpless;
  else if (minRange || helpless) {
    const opts = [];
    if (helpless) opts.push({ label: `${target.name} is ${(flags.losesTurn || flags.noPhysicalActions).toLowerCase()} — unaware or restrained`, hint: "+2 dice, and they cannot block", value: "unaware" });
    if (minRange) opts.push({ label: `Too close for the ${weapon.name.toLowerCase()}`, hint: "−3 dice", value: "min" });
    opts.push({ label: "Neither — a straight attack", value: "none" });
    const pick = await chooseModal("Anything modifying this attack?", opts);
    if (!pick) return;
    if (pick === "unaware") situ.unaware = true;
    if (pick === "min") situ.underMinimumRange = true;
  }

  // The defence is declared before any dice are rolled (§3.2). Someone who has lost their turn or
  // cannot move has no quick action to defend with.
  const defKind = conf.blockable ? "block" : conf.dodgeable ? "dodge" : null;
  let defence = null;
  if (defKind && !target.huge && !helpless && target.attrs?.[defKind === "block" ? "fighting" : "agility"]) {
    const dice = boardDice(target, defKind === "block" ? "fighting" : "agility", { dodge: defKind === "dodge" });
    // With no GM, nobody decides what the enemy does — so in Crisis Mode the oracle can (Ch.9's
    // Binary Response Engine: 4+ on a D6 is yes).
    const opts = [
      { label: target.side === "hero" ? `Yes, ${defKind} it` : `They ${defKind}`, hint: `Rolls ${plural(dice, "die", "dice")}; each 6 cancels one of the attacker's`, value: "yes" },
      { label: "No defence", hint: target.side === "hero" ? "Keep the second, smaller move of your turn for something else" : "They do nothing", value: "no" },
    ];
    if (Settings.soloMode() && target.side !== "hero") opts.unshift({ label: "Let the app choose what they do", hint: "Not sure? Pick this. One die: 4 or more and they defend", value: "oracle", icon: "oracle" });
    const pick = await chooseModal(`Does ${target.name} ${defKind}?`, opts, { note: "Decided before the dice are rolled. It uses up their quick action: the small, extra move everyone gets each round." });
    if (!pick) return;
    let declared = pick === "yes";
    if (pick === "oracle") {
      const v = d6();
      const entry = tableLookup(BINARY_ENGINE.entries, v);
      declared = v >= 4;
      showToast(`${target.name} ${declared ? `tries to ${defKind}` : `does not ${defKind}`}. (The app rolled ${v}: ${entry?.text || (declared ? "Yes" : "No")}.)`, { timeout: 5000 });
    }
    if (declared) defence = { kind: defKind, dice };
  }

  // ---- everything is decided: actions are spent and the dice hit the table.
  const rules = pdef ? Roller.powerAttackRules(power) : weapon?.rules || {};
  const wreckBonus = (kind === "slugfest" || kind === "charge") && attacker.wreckBonus ? attacker.wreckBonus : 0;
  const deadlyStrike = heroChar ? (heroChar.powers || []).some((p) => /^strike$/i.test(p.name) && (p.boosts || []).some((b) => /deadly strike/i.test(b)))
    : (attacker.powers || []).some((p) => /Deadly Strike/i.test(p));
  const meta = { ...rules, power: pdef ? pdef.name : null, condition: rules.condition || null,
    sharp: !!(rules.sharp || (weapon?.features || []).includes("sharp") || (pdef && (power.boosts || []).some((b) => /deadly blast/i.test(b)))
      || (!pdef && !weapon && kind === "slugfest" && deadlyStrike)),
    ...(!rules.condition && weapon && Roller.isStunWeapon(weapon) ? { condition: "stunned", resist: { penalty: 0 } } : {}) };
  const roll = heroChar
    ? Roller.makeAttack(heroChar, kind, { weapon, huge: target.huge, targetName: target.name, ...situ, wreckBonus,
      mental: pdef && rules.mental, meta, ...(pdef ? { power: pdef.name, powerLevel: power.level || 0 } : {}) })
    : npcAttack(attacker, kind, target, { ...situ, wreckBonus, weapon, meta });
  if (pdef) roll.label = `${R.powerDisplayName(power)} → ${target.name}`;
  if (wreckBonus) attacker.wreckBonus = 0;

  if (defence) spendDefence(target);
  // The action is spent as soon as the dice hit the table, hit or miss.
  const upNext = spendAttackTurn(combat, attacker, kind);

  let resolved = null;
  if (defence) {
    const dr = Roller.rollRaw(defence.dice, `${target.name} ${defence.kind}s`, { pushable: false });
    resolved = { ...defence, roll: dr,
      ...(defence.kind === "block" ? Roller.resolveBlock(roll, dr) : Roller.resolveDodge(roll, dr)) };
  }
  // Kept until it is settled, so closing the app between the roll and the button loses nothing.
  combat.pendingAttack = { id: uid("atk"), attackerId: attacker.id, targetId: target.id, kind, roll, defence: resolved, upNextId: upNext?.id || null };
  save(combat);
  showAttack(attacker, target, kind, roll, resolved, combat, mount, upNext);
}

const weaponHint = (w) => `${w.bonus ? `+${plural(w.bonus, "die", "dice")}, ` : ""}Damage ${w.damage || "—"}${(w.features || []).includes("sharp") ? ", sharp" : ""}`;

function npcAttack(attacker, kind, target, { unaware = false, underMinimumRange = false, wreckBonus = 0, weapon = null, meta = {} } = {}) {
  const mod = (unaware ? 2 : 0) + (underMinimumRange ? -3 : 0) + (weapon?.bonus || 0) + wreckBonus;
  const dice = Math.max(1, boardDice(attacker, Roller.ATTACK_KINDS[kind].attr, { kind }) + mod);
  const r = Roller.rollRaw(dice, `${attacker.name} — ${weapon?.name || Roller.ATTACK_KINDS[kind].label} → ${target.name}`, { pushable: false });
  r.meta = { ...meta, kind, damage: weapon?.damage || attacker.slugfest || 1, damageSource: weapon?.name || "Slugfest Damage",
    stunts: Roller.stuntsFor(kind, { huge: target.huge }) };
  return r;
}

/** The attack result on screen, so a redraw does not open a second copy of it. */
let shownAttack = null;
/** Show again an attack whose dice were rolled but whose result was never settled (the app was closed). */
function resumeAttack(mount) {
  const combat = getCombat();
  const p = combat?.pendingAttack;
  if (!p || shownAttack === p.id) return false;
  const by = (id) => combat.combatants.find((c) => c.id === id);
  const attacker = by(p.attackerId), target = by(p.targetId);
  if (!attacker || !target) { combat.pendingAttack = null; save(combat); return false; }
  showAttack(attacker, target, p.kind, p.roll, p.defence, combat, mount, by(p.upNextId) || null);
  return true;
}

/** An extra effect in one line anyone can follow; the book's own wording is one tap further. */
const STUNT_PLAIN = {
  "Double Damage": () => "The hit does twice the damage.",
  Knockback: (a) => `They fly ${plural(knockZones(a), "zone")} back (a zone is about a street block).`,
  Stun: () => "If the hit hurt them, they must shake it off or lose their next turn.",
  Suppressed: () => "If the hit hurt them, they must shake it off or lose their next turn.",
  "Bang Heads": (a) => `You throw them into someone else, who takes ${stuntDamageOf(a)} damage too.`,
  Trap: () => "They are stuck under rubble and cannot attack until they break free.",
  Disarm: () => "They lose what they are holding.",
  "Deadly Hit": () => "If the hit hurt them, it also leaves a real injury.",
  "Trick Shot": () => "The same shot hits someone else as well.",
  Slam: (a) => `You push them ahead of you. If they hit something solid they take ${stuntDamageOf(a)} more damage.`,
};
const stuntDamageOf = (cb) => { const h = heroOf(cb); return h ? Roller.stuntDamage(h) : ceilHalf(cb.attrs?.strength || 1); };
const knockZones = (cb) => stuntDamageOf(cb);

function showAttack(attacker, target, kind, roll, defence, combat, mount, upNext = null) {
  shownAttack = combat.pendingAttack?.id || null;
  let burstShown = false;
  const meta = roll.meta;
  const effective = defence ? defence.remainingSixes : roll.sixes;
  // A block that cancels more 6s than the attack threw turns into a counterattack (audit A5).
  const counter = !!(defence && defence.kind === "block" && defence.counterattack && !meta.noCounter);
  // It is a slugfest attack by the defender, so it deals THEIR Slugfest Damage. Surplus 6s beyond
  // the first buy stunts rather than more damage, which is what defence.note already explains.
  const counterDamage = () => target.slugfest || 1;
  // Someone else a thrown body or a second bullet could hit: the other side first, never the attacker.
  const bystanders = combat.combatants.filter((c) => c.id !== target.id && c.id !== attacker.id && c.health > 0 && (c.side === "adversary") === (target.side === "adversary"));
  const stunts = Roller.stuntsAllowed(kind, meta, { huge: target.huge, minion: target.minionCount > 0, others: bystanders.length })
    .flatMap((st) => (st.name === "Bang Heads" || st.name === "Trick Shot"
      ? bystanders.map((b) => ({ ...st, key: `${st.name}:${b.id}`, label: `${st.name}: ${b.name}` })) : [{ ...st, key: st.name, label: st.name }]));
  const available = stunts.length ? Math.max(0, effective - 1) : 0;
  const cond = meta.condition ? R.findCondition(meta.condition) : null;
  const chosen = new Set();
  const heroTarget = target.side === "hero";
  const heroChar = heroOf(attacker);
  const pushCheck = heroChar ? Roller.canPush(heroChar, roll) : { ok: false };

  const armor = () => (meta.mental ? 0 : meta.halvesArmor ? ceilHalf(target.armor || 0) : target.armor || 0);
  const damageFor = () => (meta.damage || 0) * (chosen.has("Double Damage") ? 2 : 1);
  /** What gets through the armor. */
  const through = () => Math.max(0, damageFor() - armor());
  /** Health really lost, and never more than is left. Some powers hurt no one; some hurt their nerve. */
  const net = () => (meta.noDamage || meta.asStress ? 0 : Math.min(target.health, through()));
  const stress = () => (meta.asStress ? Math.min(target.resolve || 0, through()) : 0);
  /** Does the power's condition land? AFFLICTION and STUN must beat the armor first; the rest only hit. */
  const lands = () => !!cond && (!meta.beatArmor || through() > 0);
  const condWord = () => (meta.resist ? "a daze to shake off" : cond.name.toLowerCase());

  // Bot reading (play-bots): the attack and any declared defence, invisible.
  const body = el("div", { "data-bot": "attack-roll", "data-bot-kind": kind, "data-bot-attacker": attacker.name, "data-bot-target": target.name,
    "data-bot-dice": roll.dice.join(","), "data-bot-sixes": roll.sixes, "data-bot-defence": defence ? defence.kind : "",
    "data-bot-defdice": defence ? defence.roll.dice.join(",") : "", "data-bot-defsixes": defence ? defence.roll.sixes : "",
    "data-bot-effective": effective, "data-bot-counter": counter ? "1" : "" });

  const outcomeText = () => {
    const who = target.name, lost = net(), nerve = stress();
    if (effective) {
      if (lost && lost >= target.health) return `${heroTarget ? "" : "Hit! "}${who} goes down!`;
      const bits = [lost ? `${lost} Health` : null, nerve ? `${nerve} Resolve` : null].filter(Boolean).join(" and ");
      const and = lands() ? (meta.resist ? `They must shake it off or lose their next turn.` : `${who} is ${cond.name.toLowerCase()}.`) : "";
      if (bits) return `${heroTarget ? `${who} is hit and loses` : `Hit! ${who} loses`} ${bits}.${and ? ` ${and}` : ""}`;
      if (and) return `${heroTarget ? `${who} is hit.` : "Hit!"} ${and}`;
      return heroTarget ? "Your armor stops it. You lose nothing." : `Hit, but ${who}'s armor stops it all.`;
    }
    if (defence && roll.sixes) return defence.kind === "block" ? (heroTarget ? `Blocked! ${who} is unhurt.` : `Blocked: ${who} stops it.`)
      : heroTarget ? `Dodged! ${who} is unhurt.` : `Dodged: ${who} gets out of the way.`;
    return heroTarget ? `Missed! ${who} is unhurt.` : "It misses.";
  };

  const draw = () => {
    clear(body);
    body.append(el("div", { class: "dice-row" }, ...roll.dice.map((v, i) => dieEl(v, i))));
    if (defence) {
      body.append(el("p", { class: "muted small", text: `${target.name} ${defence.kind}s: ${defence.roll.sixes} six${defence.roll.sixes === 1 ? "" : "es"}, and each one cancels one of the attacker's.` }),
        el("div", { class: "dice-row" }, ...defence.roll.dice.map((v, i) => dieEl(v, i))));
    }
    // Green is good for YOUR side: a hit on the hero is never green, a block that holds never red.
    const good = heroTarget ? !effective || (!net() && !stress() && !lands()) : !!effective;
    body.append(el("p", { class: `outcome ${good ? "good" : "bad"}`, text: outcomeText() }));
    if (effective && damageFor() && armor()) body.append(el("p", { class: "muted small fine", text: `${damageFor()} damage, less Armor ${armor()}${armor() !== target.armor ? " (half of theirs)" : ""}` }));
    const cost = pushCost(roll);
    if (cost) body.append(cost);
    if (defence?.note && (counter || defence.kind === "dodge")) body.append(el("p", { class: "warn", text: defence.note }));
    // One burst, on the first draw only — re-drawing for a stunt toggle should not replay it.
    if (!burstShown) { burstShown = true; sfx(body, effective ? "POW!" : defence?.kind === "dodge" ? "WHOOSH!" : defence ? "BLOCK!" : "WHIFF!", effective ? "" : "zap"); }

    if (effective && available) {
      body.append(el("p", { class: "muted small", text: `${available === 1 ? "An extra 6! Tap one extra effect to add it" : `Extra 6s! Tap up to ${available} extra effects to add them`} (a stunt), or add none.` }));
      const list = el("div", { class: "stunt-list" });
      for (const st of stunts) {
        list.append(el("button", {
          class: `choice stunt ${chosen.has(st.key) ? "selected" : ""}`, "aria-pressed": chosen.has(st.key) ? "true" : "false", "data-stunt": st.name,
          onclick: () => {
            const picked = (name) => [...chosen].some((k) => k.split(":")[0] === name);
            const clash = st.name === "Deadly Hit" ? picked("Knockback") || picked("Bang Heads") : (st.name === "Knockback" || st.name === "Bang Heads") && picked("Deadly Hit");
            if (chosen.has(st.key)) chosen.delete(st.key);
            else if (clash) { showToast("A Deadly Hit cannot be mixed with Knockback or Bang Heads.", { variant: "warn" }); return; }
            else if (chosen.size < available) chosen.add(st.key);
            else { showToast(`Only ${plural(available, "extra effect")} to add. Tap a chosen one to take it off.`, { variant: "warn" }); return; }
            draw();
            relabel();
          },
        }, el("span", { class: "choice-label", text: st.label }), el("span", { class: "choice-hint", text: STUNT_PLAIN[st.name]?.(attacker) || st.desc })));
      }
      body.append(list);
    }
    if (pushCheck.ok) body.append(pushNote(roll, heroChar.state.resolve));
    if (canIgnore) body.append(el("p", { class: "muted small", text: `${IGNORE_HIT} is only for when something in your story stops the blow. Then ${target.name} loses nothing.` }));
    body.append(el("p", { class: "cite" }, el("a", { href: "#/rules/stunts", class: "rules-link" }, "Rules: Stunts")));
    body.append(el("p", { class: "stage-label",
      text: upNext ? `After this: ${upNext.name}'s turn.` : "After this: everyone has had a turn, so a new round starts." }));
  };

  // With nothing to lose there is nothing to ignore: one button, not two that do the same.
  const canIgnore = !!effective && (net() > 0 || stress() > 0 || lands() || (available > 0 && stunts.length > 0));

  // A hit that is never applied is the worst outcome available here: the roll is already in the
  // journal, so the record says the blow landed while the board says the target is untouched.
  // The way out therefore has to NAME what it does — "Done" reads like a confirm.
  let applied = false, pushed = false;
  const parts = () => [net() ? (heroTarget ? `Lose ${net()} Health` : `${net()} damage`) : null, stress() ? (heroTarget ? `Lose ${stress()} Resolve` : `${stress()} stress`) : null,
    lands() ? (meta.resist ? "Stun" : cond.name) : null].filter(Boolean).join(" + ");
  const applyText = () => (!parts() && !chosen.size ? "Carry on" : heroTarget && (net() || stress()) ? parts() : `Apply ${parts() || "the hit"}`);
  draw();
  let shown = null;
  // The button says what it will do, so choosing a stunt has to change it.
  const relabel = () => {
    const b = shown?.dialog.querySelector('[data-bot="dialog-action"][data-bot-primary]');
    if (b) { b.textContent = applyText(); b.setAttribute("data-bot-label", applyText()); }
  };
  /** Settle it on the board as it is NOW: other cards may have changed while the result waited. */
  const settle = (fn) => {
    applied = true;
    const now = getCombat();
    const live = now?.combatants.some((c) => c.id === target.id) ? now : combat;
    const by = (id) => live.combatants.find((c) => c.id === id);
    live.pendingAttack = null;
    fn(live, by(target.id) || target, by(attacker.id) || attacker, by);
    save(live);
    return true;
  };
  const actions = effective ? (canIgnore ? [{ label: IGNORE_HIT, variant: "ghost" }] : []) : [{ label: "Done", variant: "ghost" }];
  if (effective) {
    actions.push({ label: applyText(), variant: "primary", onClick: () => settle((live, tgt, atk, by) => landAttack(live, tgt, atk, by,
      { meta, kind, damage: damageFor(), armor: armor(), stress: stress(), lands: lands(), cond, stunts: [...chosen] })) });
  }
  // The attacker may push (§3.1, §3.2) — only a hero's roll, and never the defender's. The declared
  // defence stands and is re-resolved against the pushed dice, exactly as on the Hero tab.
  if (pushCheck.ok) {
    let busy = false;
    actions.unshift({ label: PUSH_LABEL, variant: "warn", keepOpen: true, onClick: async (close) => {
      if (busy) return;
      busy = true;
      const manual = Settings.manualDice() ? await askManualFaces() : null;
      const res = Roller.pushRoll(heroOf(attacker), roll, manual);
      if (!res.ok) { showToast(res.reason, { variant: "warn" }); busy = false; return; }
      const again = defence
        ? { ...defence, ...(defence.kind === "block" ? Roller.resolveBlock(roll, defence.roll) : Roller.resolveDodge(roll, defence.roll)) }
        : null;
      const live = getCombat() || combat;
      if (live.pendingAttack) { live.pendingAttack = { ...live.pendingAttack, roll, defence: again }; save(live); }
      await chargePush(heroOf(attacker), res.stress, "pushing the attack");
      pushed = true;
      close();
      const by = (c) => live.combatants.find((x) => x.id === c?.id) || c;
      showAttack(by(attacker), by(target), kind, roll, again, live, mount, upNext && by(upNext));
    } });
  }
  if (counter) {
    // §3.2: the counterattack hits automatically using the 6s beyond those needed to cancel,
    // and cannot itself be blocked. The app said it happened and gave no way to deal it.
    actions.push({ label: `Counterattack for ${counterDamage()}`, variant: "warn",
      onClick: () => settle((live, tgt, atk) => applyAttackDamage(atk, counterDamage(), live)) });
  }
  shown = modal({ title: `${attacker.name} → ${target.name}${meta.power ? ` (${meta.power})` : ""}`, body, actions, beat: true });
  shown.promise.then(() => {
    if (pushed) return;   // the pushed roll opens its own result
    shownAttack = null;
    // Leaving the screen (Back, a tab) is not an answer: the result waits and is shown again.
    if (shown.left && !applied) return;
    if (!applied) settle(() => { applied = false; });
    // A miss is a moment too: without a line of its own the story ended on the defender's dice.
    if (!effective && !applied) {
      const how = roll.sixes && defence ? (defence.kind === "block" ? "but it is blocked" : "but it is dodged") : "and misses";
      Journal.record({ kind: "state", text: `${attacker.name} attacks ${target.name}, ${how}.`, detail: { tag: heroTarget ? "foeMiss" : "heroMiss" } });
    }
    if (effective && !applied) {
      showToast(`Hit ignored: ${target.name} loses nothing. If that was a mistake, use Damage on their card (Menu, The fight board).`,
        { variant: "warn", timeout: 7000 });
    }
    announce(upNext ? `${upNext.name} acts next.` : "Everyone has acted.");
    renderCombat(mount);
  });
}

/* ---------------------------------------------------------------- a hit landing: damage, then what comes with it */

/** One line about what a hit did beyond damage: a toast now, and the story's record. */
function tell(target, text, { fine = null } = {}) {
  showToast(text, { variant: target.side === "hero" ? "warn" : "good", timeout: 5000 });
  Journal.record({ kind: "state", text, detail: { tag: target.side === "hero" ? "heroHurt" : "foeHurt", fine } });
}

function landAttack(combat, target, attacker, by, { meta, kind, damage, armor, stress, lands, cond, stunts }) {
  const name = target.name;
  const res = meta.noDamage || meta.asStress ? { taken: 0 } : applyAttackDamage(target, damage, combat, [], { armor });
  if (stress) {
    if (target.refId) { spendStress(Store.getCharacter(target.refId), stress, "an attack on their nerve"); target.resolve = Store.getCharacter(target.refId).state.resolve; }
    else target.resolve = Math.max(0, (target.resolve || 0) - stress);
    tell(target, `${name} is shaken and loses ${stress} Resolve. ${target.resolve} left.`);
  }
  for (const key of stunts) {
    const [st, id] = key.split(":");
    if (st === "Bang Heads" || st === "Trick Shot") {
      const other = by(id);
      if (other) applyAttackDamage(other, st === "Bang Heads" ? stuntDamageOf(attacker) : meta.damage || 0, combat);
    } else applyStunt(target, st, { attacker, dealt: res.taken, damage });
  }
  if (target.health <= 0) return;
  if (lands && cond) {
    if (meta.resist) resistOrStun(target, meta.resist.penalty);
    else {
      setCondition(target, cond.key, true, cond.key === "afflicted" ? { afflictedPotent: !!meta.potent } : {});
      if (cond.key === "immobilised") target.trap = { quick: false, penalty: meta.breakFree || 0 };
      tell(target, `${name} is ${cond.name.toLowerCase()}. ${cond.key === "immobilised" ? "They cannot attack until they break free." : cond.key === "afflicted" ? `${meta.potent ? 4 : 3} dice less on everything, until they shake it off.` : ""}`.trim());
    }
  }
  if (kind === "grapple") {
    setCondition(target, "immobilised");
    target.trap = { quick: true, penalty: 0, by: attacker.id };
    tell(target, `${attacker.name} holds ${name}, who cannot attack until they break free.`);
  }
  if (meta.setsFire && res.taken > 0 && !fireproof(target)) {
    setCondition(target, "onFire");
    target.fireIntensity = meta.damage;
    tell(target, `${name} catches fire. It burns at the start of every round until someone puts it out.`);
  }
}

const fireproof = (cb) => (heroOf(cb)?.powers || cb.powers || []).some((p) => /FIRE CONTROL/i.test(p.name || p));

/** A PRESENCE roll, or the next turn is lost (the Stun and Suppressed stunts, STUN, LIGHT and SOUND CONTROL). */
export function resistOrStun(target, penalty = 0) {
  const dice = Math.max(1, boardDice(target, "presence") + penalty);
  const r = Roller.rollRaw(dice, `${target.name} shakes it off (PRESENCE)`, { pushable: false, log: false });
  const fine = `PRESENCE, ${plural(dice, "die", "dice")}: ${r.dice.join(" ")}`;
  if (r.sixes) { tell(target, `${target.name} shakes it off and stays in the fight.`, { fine }); return false; }
  setCondition(target, "stunned");
  tell(target, `${target.name} is stunned and loses their next turn.`, { fine });
  return true;
}

/** Stunts that change the board rather than the damage number. */
function applyStunt(target, name, { attacker = null, dealt = 0, damage = 0 } = {}) {
  if (target.health <= 0) return;
  if (name === "Stun" || name === "Suppressed") {
    if (dealt > 0) resistOrStun(target);
    else tell(target, `The hit did not hurt ${target.name}, so it does not stun them.`);
  } else if (name === "Trap") {
    setCondition(target, "immobilised");
    target.trap = { quick: true, penalty: 0 };
    tell(target, `${target.name} is stuck under the rubble and cannot attack until they break free.`);
  } else if (name === "Knockback" || name === "Slam") {
    const far = attacker ? knockZones(attacker) : 1;
    target.zone = (target.zone || 1) + far;
    tell(target, `${target.name} is sent flying ${plural(far, "zone")} away.`, { fine: `If they hit something solid, they take ${far} more damage, less their armor: use Damage on their card.` });
  } else if (name === "Disarm") {
    if (!target.refId) target.disarmed = true;
    tell(target, `${target.name} loses what they were holding.`, { fine: target.refId ? "If it was your own gear, take it off on the hero page." : null });
  } else if (name === "Deadly Hit") {
    if (dealt > 0) deadlyHit(target, dealt);
    else tell(target, `The hit did not get through ${target.name}'s armor, so it leaves no injury.`);
  }
}

/** An injury although they are still standing: D6 plus the damage dealt, at most +6 (Ch.4). */
function deadlyHit(target, dealt) {
  let entry = null;
  if (target.refId) Store.updateCharacter((ch) => { entry = Roller.rollCriticalInjury(ch, dealt, { deadlyHit: true }).entry; }, { id: target.refId });
  else {
    entry = R.critEntry(d6() + Math.min(6, dealt), Settings.familyFriendly());
    target.injuries = [...(target.injuries || []), entry.roll];
    // Unconscious, dying or dead: whichever it is, they are out of this fight.
    if (entry.roll >= 9) target.health = 0;
  }
  const what = entry.name.replace(/!/g, "");
  tell(target, target.health <= 0 ? `A deadly hit: ${target.name} is out of the fight. Injury: ${what}.` : `A deadly hit leaves ${target.name} injured: ${what}.`, { fine: entry.desc });
}

/* ---------------------------------------------------------------- getting out of it */

/** Held fast: no punching and no shooting, powers included. Only an attack of the mind still works. */
export const stuckFor = (cb, power) => !!conditionFlags(cb.conditions).noPhysicalActions
  && !!Roller.powerAttackKind(power) && !Roller.powerAttackRules(power).mental;

const ESCAPES = {
  immobilised: { attr: "strength", title: "Break free", done: (n) => `${n} breaks free!`, fail: (n) => `${n} is still stuck.` },
  afflicted: { attr: "presence", title: "Shake it off", done: (n) => `${n} shakes it off and is back to full dice.`, fail: (n) => `${n} cannot shake it off yet.` },
  onFire: { attr: "agility", title: "Put the fire out", done: (n) => `${n} puts the fire out.`, fail: (n) => `${n} is still burning.` },
};

/** What this combatant could try to get out of on their own turn: STRENGTH, PRESENCE or AGILITY. */
export function escapesFor(combat, cb) {
  if (cb.health <= 0 || cb.acted || currentTurn(combat)?.id !== cb.id) return [];
  return Object.keys(ESCAPES).filter((k) => cb.conditions?.[k] && !(k === "afflicted" && cb.shookRound === combat.round)
    && !(k === "immobilised" && cb.triedRound === combat.round) && !(k === "onFire" && cb.conditions.immobilised))
    .map((key) => ({ key, title: ESCAPES[key].title, dice: escapeDice(cb, key), attr: ESCAPES[key].attr,
      holder: key === "immobilised" ? combat.combatants.find((c) => c.id === cb.trap?.by && c.health > 0)?.name || null : null,
      turn: !(key === "afflicted" || (key === "immobilised" && cb.trap?.quick && cb.actions?.quick !== false)) }));
}
const escapeDice = (cb, key) => Math.max(1, boardDice(cb, ESCAPES[key].attr) + (key === "immobilised" ? cb.trap?.penalty || 0 : 0));

/** Try to get out. Shaking off costs no action; a hold or rubble a quick one; the rest the whole turn. */
async function tryEscape(id, key, mount) {
  const combat = getCombat();
  const cb = combat?.combatants.find((c) => c.id === id);
  const how = ESCAPES[key];
  if (!cb || !how) return false;
  const quick = key === "immobilised" && cb.trap?.quick && cb.actions?.quick !== false;
  if (key === "afflicted") cb.shookRound = combat.round;
  else if (quick) { cb.triedRound = combat.round; cb.actions = { ...cb.actions, quick: false }; }
  else spendAttackTurn(combat, cb, key);
  const penalty = key === "immobilised" ? cb.trap?.penalty || 0 : 0;
  const holder = key === "immobilised" ? combat.combatants.find((c) => c.id === cb.trap?.by && c.health > 0) : null;
  save(combat);
  const hero = heroOf(cb);
  if (hero) {
    // The player may still push; the hold is settled when they are done, even after a reload.
    const r = Roller.roll(hero, how.attr, `${how.title} — ${cb.name}`, { situational: penalty ? [{ label: "How tightly they are held", value: penalty }] : [] });
    showRollResult(hero, r, { after: { name: "escape", id, key, holderId: holder?.id || null } });
    return null;
  }
  const r = Roller.rollRaw(escapeDice(cb, key), `${cb.name} — ${how.title}`, { pushable: false, log: false });
  const free = settleEscape(id, key, r.sixes, holder?.id, `${how.attr.toUpperCase()}: ${r.dice.join(" ")}`);
  if (mount?.isConnected) renderCombat(mount);
  return free;
}
whenRolled("escape", (r, { id, key, holderId }) => settleEscape(id, key, r.sixes, holderId));

function settleEscape(id, key, sixes, holderId, fine = null) {
  const how = ESCAPES[key];
  const combat = getCombat();
  const cb = combat?.combatants.find((c) => c.id === id);
  if (!cb) return false;
  const holder = holderId ? combat.combatants.find((c) => c.id === holderId) : null;
  const against = holder ? Roller.rollRaw(boardDice(holder, "strength"), `${holder.name} holds on`, { pushable: false }).sixes : 0;
  const free = sixes > 0 && sixes > against;
  if (free) { setCondition(cb, key, false, key === "afflicted" ? { afflictedPotent: false } : {}); if (key === "immobilised") cb.trap = null; }
  save(combat);
  const text = free ? how.done(cb.name) : `${how.fail(cb.name)}${holder && sixes ? ` ${holder.name} holds on.` : ""}`;
  showToast(text, { variant: free === (cb.side === "hero") ? "good" : "warn", timeout: 5000 });
  Journal.record({ kind: "state", text, detail: { tag: free ? "free" : "held", fine } });
  return free;
}

/** Before a foe the app plays can attack, it deals with what holds it. Returns whether it can still attack. */
async function foeStartsTurn(cb, combat, mount) {
  for (const key of ["afflicted", "immobilised"]) {
    if (cb.conditions?.[key]) await tryEscape(cb.id, key, null);
    Object.assign(combat, getCombat());
    Object.assign(cb, combat.combatants.find((c) => c.id === cb.id));
    combat.combatants = combat.combatants.map((c) => (c.id === cb.id ? cb : c));
  }
  if (attackBlockedReason(combat, cb)) {
    if (!cb.acted) { spendAttackTurn(combat, cb, "slugfest"); save(combat); }
    renderCombat(mount);
    return false;
  }
  return true;
}

/** A power that is not an attack still takes its printed action: the whole turn, or the quick part of it. */
function spendPower(id, name, mount) {
  const combat = getCombat();
  const cb = combat?.combatants.find((c) => c.id === id);
  const action = R.findPower(name)?.action;
  if (!cb || cb.acted || (action !== "full" && action !== "quick")) return;
  cb.actions = cb.actions || { full: true, quick: true };
  if (action === "quick" && cb.actions.quick) cb.actions.quick = false;
  else spendAttackTurn(combat, cb, "power");
  save(combat);
  if (mount?.isConnected) renderCombat(mount);
}

/**
 * Refresh every combatant backed by a real character from that character. Returns true when
 * anything moved, so the caller can persist it. The character is authoritative: the board is a
 * view of it, and any disagreement is the board being out of date.
 */
export function syncHeroCombatants(combat) {
  let changed = false;
  for (const cb of [...(combat?.combatants || [])]) {
    if (!cb.refId) continue;
    const ch = Store.getCharacter(cb.refId);
    // A card whose hero has been deleted would sit in the order for ever, taking turns nobody can play.
    if (!ch) { combat.combatants = combat.combatants.filter((x) => x !== cb); changed = true; continue; }
    const s = Derived.summary(ch);
    // Conditions are the hero's own: put on or taken off on either screen, both show the same.
    const on = Object.fromEntries(Object.entries(ch.state.conditions || {}).filter(([, v]) => v));
    if (JSON.stringify(on) !== JSON.stringify(Object.fromEntries(Object.entries(cb.conditions || {}).filter(([, v]) => v)))) { cb.conditions = on; changed = true; }
    const next = { health: ch.state.health, maxHealth: s.maxHealth,
      resolve: ch.state.resolve, maxResolve: s.maxResolve, armor: s.armor.value, slugfest: s.slugfest };
    for (const [k, v] of Object.entries(next)) {
      if (cb[k] !== v) { cb[k] = v; changed = true; }
    }
  }
  return changed;
}

/** The way out of a hit, named for what it does. Exported: the ally-damage dialog offers it too. */
export const IGNORE_HIT = "Ignore this hit";

/** Damage lands on the board: minions drop one per point, heroes route through the crit engine. */
let lastBotDamage = null;   // the last blow's numbers, read off the board by the play bots
export function applyAttackDamage(target, amount, combat, stunts = [], { armor = target.armor || 0 } = {}) {
  const after = Math.max(0, amount - armor);
  const before = target.health;
  const own = target.side === "hero";
  // Every blow that lands is also a line in the record — the story screen reads the fight from it.
  // `detail.bot` carries the numbers for the play bots' referee (shown nowhere).
  const say = (text, tag, opts, small = null) => {
    showToast(text, opts);
    const bot = { name: "damage", target: target.name, before, amount, armor,
      healthafter: target.health, minion: target.minionCount > 0 ? 1 : 0, hero: target.refId ? 1 : 0 };
    lastBotDamage = { ...bot, seq: (lastBotDamage?.seq || 0) + 1 };
    Journal.record({ kind: "state", text, detail: { bot, tag, fine: small } });
  };
  if (target.minionCount > 0) {
    target.health = Math.max(0, target.health - after);
    say(after ? `${target.name}: ${Math.min(after, before)} down, ${target.health} still standing.` : `${target.name}: their armor stops it.`,
      target.health ? "foeHurt" : "foeDown", { variant: own ? "" : "good" });
  } else if (target.refId) {
    let res = null;
    Store.updateCharacter((ch) => { res = Roller.applyDamage(ch, amount, { armor }); }, { id: target.refId });
    const updated = Store.getCharacter(target.refId);
    target.health = updated.state.health;
    target.armor = Derived.armorRating(updated).value;   // a shield that was got through is gone
    if (updated.state.broken) {
      const e = res?.crit?.entry;
      const hurt = e ? ` Injury: ${e.name.replace(/!/g, "")}.` : "";
      // "Broken" read as dead. Say which it is — and when it really is death, say that.
      const what = e?.dead ? `${target.name} is killed.${hurt}`
        : e?.dying ? `${target.name} is knocked out and badly hurt.${hurt} Without help within ${e.dying.toLowerCase()}, they die.`
          : `${target.name} is knocked out, not dead. The story goes on.${hurt}`;
      say(what, "heroDown", { variant: "danger", timeout: 6000 }, e ? `Broken (0 Health). ${e.desc}${e.healing && e.healing !== "—" ? ` Heals in: ${e.healing.toLowerCase()}.` : ""}` : "Broken (0 Health)");
    } else say(after ? `${target.name} is hit and loses ${after} Health. ${target.health} left.` : `The armor stops it. ${target.name} loses nothing.`,
      after ? "heroHurt" : "heroSafe", { variant: after ? "danger" : "good" });
  } else {
    target.health = Math.max(0, target.health - after);
    say(target.health === 0
      ? `${target.name} is out of the fight.`
      : after ? `${target.name} loses ${after} Health. ${target.health} left.` : `${target.name}'s armor stops it all.`,
    target.health === 0 ? "foeDown" : "foeHurt", { variant: "good", timeout: 5000 }, target.health === 0 ? "Broken: knocked out or killed, you decide which fits" : null);
  }
  const taken = Math.min(after, before);
  for (const st of stunts) applyStunt(target, st, { dealt: taken, damage: amount });
  save(combat);
  return { taken, after };
}

/* ---------------------------------------------------------------- rendering */

export function renderCombat(mount) {
  clear(mount);
  let combat = getCombat();
  if (!combat || !combat.active) {
    mount.append(el("div", { class: "empty" },
      el("h2", { text: "No action scene running" }),
      el("p", { text: "This page is only for fights. Start a scene when one breaks out; the app keeps track of whose turn it is and who is hurt." }),
      el("button", { class: "btn primary", "data-bot": "board", "data-bot-do": "start", onclick: () => { startActionScene(); renderCombat(mount); } }, "Start action scene"),
      // In Crisis Mode a fight is one beat of the solo loop; the way back must be on this screen.
      Settings.soloMode() ? el("a", { class: "btn ghost", href: "#/story" }, "Back to the story") : null,
      // Between scenes, not next steps: these close stages you have already played.
      el("p", { class: "stage-label", text: "Between scenes" }),
      el("div", { class: "row-actions" },
        el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "social", onclick: () => openLifecycle("social") }, "End social scene"),
        el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "session", onclick: () => openLifecycle("session") }, "End session"))));
    renderTasks(mount);
    return;
  }

  // A hero on the board is a MIRROR of their character, not a second copy. applyAttackDamage
  // synced card-from-character after damage, but nothing synced the other way — so healing on the
  // Sheet (a Rally, a rest, the end-of-scene bundle) left the card stale, and the board went on
  // believing a hero at full health was still broken and could not act. One source of truth.
  if (syncHeroCombatants(combat)) save(combat);

  // A result still waiting for its button comes back on its own (after a reload, or coming back here).
  if (combat.pendingAttack) setTimeout(() => { if (mount.isConnected) resumeAttack(mount); }, 0);

  const up = currentTurn(combat);
  const roundDone = !up;
  const dmgReading = lastBotDamage ? Object.fromEntries(Object.entries(lastBotDamage).filter(([k]) => k !== "name").map(([k, v]) => [`data-bot-${k}`, v])) : {};
  mount.append(el("div", { class: "combat-head", ...(lastBotDamage ? { "data-bot": "board-damage", ...dmgReading } : {}) },
    el("h2", { text: `Round ${combat.round}` }),
    el("p", { class: "stage-label", text: roundDone ? "Everyone has acted — draw the next round" : `${up.name} acts now (card #${up.card || "—"})` }),
    // Round order: set the board, take actions (wrecking is one), then advance, then finish.
    el("div", { class: "row-actions" },
      el("button", { class: "btn ghost", "data-bot": "board", "data-bot-do": "add", onclick: () => openAddCombatant(mount) }, "Add combatant"),
      el("button", { class: "btn ghost", onclick: () => openWreck(combat, mount) }, "Wreck a zone"),
      el("button", { class: roundDone ? "btn primary" : "btn", "data-bot": "board", "data-bot-do": "next-round", onclick: () => advanceRound(combat, mount) }, "Next round"),
      // One confirmation, not two: the bundle dialog already lists what ending does and is undoable.
      el("button", { class: "btn danger", "data-bot": "board", "data-bot-do": "end", onclick: () => endFight(mount) }, "End scene"))));

  // The initiative order at a glance: one playing card per combatant, the one acting lifted out.
  // Laid out as a fanned hand: each card tilts by its place in the order.
  const fanMid = (combat.combatants.length - 1) / 2;
  mount.append(el("div", { class: "init-rail fan", role: "list", "aria-label": "Initiative order" },
    ...combat.combatants.map((cb, i) => el("div", {
      class: `init-card ${cb.side} ${cb === up ? "up" : ""} ${cb.acted ? "acted" : ""} ${cb.health <= 0 ? "down" : ""}`,
      role: "listitem", "data-n": cb.card || "—", title: cb.name, style: `--f:${(i - fanMid).toFixed(1)}`,
    }, el("span", { class: "n", text: cb.card ? String(cb.card) : "—" }), el("span", { class: "who", text: cb.name })))));

  mount.append(altitudeBands(combat));

  // A scene started from Home holds only the hero. Say so, and put the one fix first.
  if (!combat.combatants.some((cb) => cb.side === "adversary")) {
    mount.append(el("div", { class: "card next-step", id: "no-opponent" },
      el("h3", { text: "Nobody to fight yet" }),
      el("p", { text: "Add who the heroes are up against — a profile from the book, a group of minions, or one you name yourself." }),
      el("button", { class: "btn primary", "data-bot": "board", "data-bot-do": "add-opponent", onclick: () => openAddCombatant(mount) }, "Add an opponent")));
  }

  const list = el("div", { class: "combatants" });
  for (const cb of combat.combatants) list.append(combatantCard(cb, combat, mount, cb === up));
  mount.append(list);

  if (Settings.soloMode()) mount.append(el("p", { class: "small" }, el("a", { href: "#/story" }, "← Back to the story"), " — the crisis timers keep their place while you fight."));
  if (combat.wreckedZones.length) {
    mount.append(el("p", { class: "warn small", text: `Wrecked zones this scene: ${combat.wreckedZones.join(", ")} — wrecking costs bad karma at the end of the session.` }));
  }
  renderTasks(mount);
}

/**
 * Why this combatant cannot attack right now, or null if they can. Turn order is the rule
 * (§3.17: work down the initiative cards); acting out of order is done by holding off, which
 * swaps cards, not by tapping another card's Attack button.
 */
export function attackBlockedReason(combat, cb) {
  if (cb.health <= 0) return "Broken — cannot move, roll attributes or use powers.";
  if (cb.acted) return `${cb.name} has already acted this round.`;
  const flags = conditionFlags(cb.conditions);
  if (flags.outOfAction) return `${flags.outOfAction} — cannot move, roll attributes or use powers.`;
  if (flags.losesTurn) return `${flags.losesTurn} — misses this turn and cannot interrupt.`;
  if (flags.noPhysicalActions) return `${flags.noPhysicalActions} — no actions needing physical movement, slugfest and shooting included.`;
  const up = currentTurn(combat);
  if (up && up.id !== cb.id) return `It is ${up.name}'s turn (card #${up.card || "—"}). Use Hold off to change the order.`;
  if (combat.pendingAttack) return "Settle the last attack first.";
  if (!up) return "Everyone has acted — draw the next round.";
  return null;
}

/**
 * Who is where, as a cross-section: orbit at the top, ground at the bottom, one token per
 * combatant in its band (side-coloured, initials). Labelled with the same facts as text.
 */
function altitudeBands(combat) {
  const initials = (n) => n.replace(/\(.*?\)/g, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  const bands = D.ALTITUDES.slice().reverse();
  const label = "Altitude: " + bands.map((a) => {
    const who = combat.combatants.filter((cb) => (cb.altitude || "ground") === a.key);
    return `${a.name} — ${who.length ? who.map((cb) => cb.name).join(", ") : "nobody"}`;
  }).join("; ");
  return el("div", { class: "alt-bands", role: "img", "aria-label": label },
    ...bands.map((a) => el("div", { class: `alt-band band-${a.key}`, "aria-hidden": "true" },
      el("span", { class: "alt-band-name" }, icon(ALT_ICONS[a.key] || "ground", { size: 14 }), a.name),
      el("span", { class: "alt-band-who" },
        ...combat.combatants.filter((cb) => (cb.altitude || "ground") === a.key).map((cb) =>
          el("span", { class: `alt-tok ${cb.side} ${cb.health <= 0 ? "down" : ""}`, title: cb.name, text: initials(cb.name) || "?" }))))));
}

const ALT_ICONS = { ground: "ground", elevated: "building", sky: "cloud", orbit: "planet" };
const SIDE_ICONS = { hero: "hero", ally: "hero", adversary: "adversary" };

function healthBar(cb) {
  const pct = cb.maxHealth ? Math.max(0, Math.min(100, Math.round((100 * cb.health) / cb.maxHealth))) : 0;
  // One tick per point of Health (up to 30), so the bar reads as a track, not a gauge.
  const ticks = cb.maxHealth > 1 && cb.maxHealth <= 30 ? `--hp:${cb.maxHealth}` : "--hp:1";
  return el("div", { class: `cbt-bar ${pct <= 25 ? "low" : pct <= 55 ? "mid" : ""}`, style: ticks, "aria-hidden": "true" }, el("span", { style: `width:${pct}%` }));
}

/** A minion group as a row of tokens, one per minion, the fallen struck out (Health = minions). */
function minionTokens(cb) {
  const total = Math.min(cb.maxHealth, 30);
  return el("div", { class: "minion-tokens", "aria-hidden": "true" },
    ...Array.from({ length: total }, (_, i) => el("span", { class: `mtok ${i < cb.health ? "up" : "out"}` })),
    cb.maxHealth > 30 ? el("span", { class: "muted small", text: `+${cb.maxHealth - 30}` }) : null);
}

function combatantCard(cb, combat, mount, isUp = false) {
  const isMinion = cb.minionCount > 0;
  const blocked = attackBlockedReason(combat, cb);
  // Bot reading (play-bots, table modes): the card's numbers, invisible.
  return el("div", { class: `combatant ${cb.side} ${cb.acted ? "acted" : ""} ${cb.health <= 0 ? "down" : ""} ${isUp ? "current" : ""}`,
    "data-bot": "combatant", "data-bot-id": cb.id, "data-bot-name": cb.name, "data-bot-side": cb.side, "data-bot-ref": cb.refId || "",
    "data-bot-health": cb.health, "data-bot-max": cb.maxHealth, "data-bot-armor": cb.armor || 0, "data-bot-card": cb.card || "",
    "data-bot-acted": cb.acted ? "1" : "", "data-bot-up": isUp ? "1" : "", "data-bot-minion": isMinion ? "1" : "", "data-bot-round": combat.round,
    "data-bot-blocked": blocked ? "1" : "", "data-bot-losesturn": conditionFlags(cb.conditions).losesTurn ? "1" : "" },
    el("div", { class: "cbt-head" },
      el("span", { class: `cbt-side side-${cb.side}`, "aria-hidden": "true" }, icon(SIDE_ICONS[cb.side] || "npcs", { size: 18 })),
      el("span", { class: "cbt-card", text: cb.card ? `#${cb.card}` : "—" }),
      // A hero's card is a view of their character, so its name opens the sheet it mirrors.
      cb.side === "hero" && cb.refId
        ? el("a", { class: "cbt-name", href: "#/sheet", title: `Open ${cb.name}'s sheet`,
            onclick: () => Store.setActiveCharacter(cb.refId) }, el("strong", { text: cb.name }))
        : el("strong", { text: cb.name + (isMinion ? ` (${plural(cb.health, "minion")})` : "") }),
      isUp ? el("span", { class: "chip", text: "Acts now" }) : null,
      cb.acted ? el("span", { class: "chip muted", text: "Acted" }) : null,
      cb.huge ? el("span", { class: "chip warn", text: "Huge" }) : null),
    healthBar(cb),
    isMinion ? minionTokens(cb) : null,
    el("div", { class: "cbt-stats" },
      el("span", { text: isMinion ? `Minions ${cb.health}/${cb.maxHealth}` : `Health ${cb.health}/${cb.maxHealth}` }),
      el("span", { text: `Resolve ${cb.resolve}/${cb.maxResolve}` }),
      cb.armor ? el("span", { text: `Armor ${cb.armor}` }) : null,
      el("span", { text: `Slugfest ${cb.slugfest}` }),
      cb.slugfestEmanation ? el("span", { text: `Emanation ${cb.slugfestEmanation}` }) : null,
      cb.altActive ? el("span", { class: "chip warn", text: "Alternate form" }) : null,
      el("span", { class: `alt-badge alt-${cb.altitude}`, title: "Altitude" }, icon(ALT_ICONS[cb.altitude] || "ground", { size: 14 }), cb.altitude)),
    activeConditionChips(cb),
    // A turn in order: pass your place, move, resolve what hits you, then mark the turn spent.
    el("div", { class: "cbt-actions" },
      el("button", {
        class: `btn tiny ${isUp ? "primary" : ""}`, disabled: !!blocked, title: blocked || `${cb.name} attacks`, "data-bot": "combatant-attack", "data-bot-id": cb.id,
        onclick: () => openAttack(cb, combat, mount),
      }, "Attack"),
      ...escapesFor(combat, cb).map((x) => el("button", { class: "btn tiny warn", title: `${x.attr.toUpperCase()}, ${plural(x.dice, "die", "dice")}`, onclick: () => tryEscape(cb.id, x.key, mount) }, x.title)),
      el("button", {
        class: "btn tiny ghost", disabled: cb.acted || cb.health <= 0,
        title: cb.acted ? "Only before you act." : "Swap initiative cards with someone later in the order.",
        onclick: () => holdOff(cb, combat, mount),
      }, "Hold off"),
      el("button", { class: "btn tiny ghost", onclick: () => cycleAltitude(cb, combat, mount) }, "Altitude"),
      // Only three stunts ever wrote to a combatant's conditions and nothing could read or clear
      // them, so an enemy set on fire or afflicted by a power had nowhere to live on the board.
      el("button", { class: "btn tiny ghost", onclick: () => openCombatantConditions(cb, combat, mount) }, "Conditions"),
      cb.alt ? el("button", {
        class: "btn tiny ghost",
        title: "Switch to the profile's other printed stat block.",
        onclick: () => { toggleCombatantForm(cb); save(combat); renderCombat(mount); },
      }, cb.altActive ? "Base form" : "Change form") : null,
      // Damage arrives out of turn, so this one stays live whatever the initiative says.
      el("button", { class: "btn tiny ghost", "data-bot": "combatant-damage", "data-bot-id": cb.id, onclick: () => damageCombatant(cb, combat, mount) }, "Damage"),
      el("button", { class: "btn tiny", "data-bot": "combatant-acted", "data-bot-id": cb.id, onclick: () => { cb.acted = !cb.acted; save(combat); renderCombat(mount); } }, cb.acted ? "Un-act" : "Acted"),
      el("button", { class: "btn tiny ghost", onclick: () => {
        const before = JSON.parse(JSON.stringify(combat));
        combat.combatants = combat.combatants.filter((x) => x.id !== cb.id); save(combat); renderCombat(mount);
        showToast(`${cb.name} removed.`, { action: { label: "Undo", onClick: () => { save(before); renderCombat(mount); } } });
      } }, "Remove")));
}

async function damageCombatant(cb, combat, mount) {
  const v = Number(await promptModal(`Damage to ${cb.name}? Armor ${cb.armor} is applied automatically.`, { title: "Damage", value: "1" }));
  if (!v) return;
  // The same path as a blow in the fight: the same rules, and a line in the story.
  applyAttackDamage(cb, v, combat);
  renderCombat(mount);
}

function cycleAltitude(cb, combat, mount) {
  const order = D.ALTITUDES.map((a) => a.key);
  cb.altitude = order[(order.indexOf(cb.altitude) + 1) % order.length];
  save(combat); renderCombat(mount);
}

async function holdOff(cb, combat, mount) {
  const later = combat.combatants.filter((x) => x.id !== cb.id && !x.acted && !x.held && (x.card || 99) > (cb.card || 0));
  if (!later.length) { showToast("Nobody later in the order to swap with.", { variant: "warn" }); return; }
  const pick = await chooseModal("Swap initiative with…", later.map((x) => ({ label: `${x.name} (#${x.card})`, value: x.id })));
  if (!pick) return;
  const other = combat.combatants.find((x) => x.id === pick);
  [cb.card, other.card] = [other.card, cb.card];
  cb.held = true;
  combat.combatants.sort((a, b) => (a.card || 99) - (b.card || 99));
  save(combat); renderCombat(mount);
  showToast("Cards swapped. Spent quick actions stay spent.");
}

async function openAddCombatant(mount) {
  const combat = getCombat() || newCombat();
  const rated = (p) => toughness(p)?.word || null;
  const options = [
    // The hero mirrors the sheet; a second copy would split one Health track in two.
    ...(Store.activeCharacter() && !combat.combatants.some((c) => c.refId === Store.activeCharacter().id)
      ? [{ label: "Your hero", value: "hero" }] : []),
    { label: "Name one myself", hint: "An opponent the book does not list — ordinary stats you can adjust", value: "own" },
    ...(Store.activeCharacter() ? [{ label: "Pick for me", hint: "Not sure? Pick this: someone your hero can take", value: "fair", icon: "die" }] : []),
    ...NPC_PROFILES.map((p) => ({ label: p.name + (p.minion ? " (minions)" : ""), hint: [rated(p), p.desc].filter(Boolean).join(". "), value: `npc:${p.name}`, bot: { armor: guessArmor(p), minion: p.minion ? 1 : 0 } })),
    ...ADVERSARIES.map((a) => ({ label: a.name, hint: [rated(a), a.descriptor].filter(Boolean).join(". "), value: `adv:${a.name}`, bot: { armor: guessArmor(a) } })),
    ...CREATURES.map((c) => ({ label: c.name, hint: "Creature", value: `crt:${c.name}` })),
  ];
  let pick = await chooseModal("Add a combatant", options, { note: Store.activeCharacter() ? "Easy or hard is a guess for your hero alone, from everybody's numbers. A minion group is counted as five." : "" });
  if (!pick) return;
  if (pick === "fair") pick = `npc:${pickFair(NPC_PROFILES).name}`;
  if (pick === "hero") {
    const hero = Store.activeCharacter();
    if (hero) combat.combatants.push(combatantFromCharacter(hero));
  } else if (pick === "own") {
    const name = await promptModal("What are they called?", { title: "Name an opponent", value: "" });
    if (!name) return;
    combat.combatants.push(blankCombatant(name));
  } else {
    const [kind, name] = pick.split(/:(.+)/);
    let profile = null;
    if (kind === "npc") profile = NPC_PROFILES.find((p) => p.name === name);
    else if (kind === "adv") profile = ADVERSARIES.find((p) => p.name === name);
    else profile = { ...CREATURES.find((p) => p.name === name), slugfest: 2 };
    if (!profile) return;
    let count = 1;
    if (profile.minion) {
      const n = await promptModal("How many minions in the group?", { title: profile.name, value: "5" });
      if (n === null) return;
      count = Math.max(1, Number(n) || 1);
    }
    combat.combatants.push(combatantFromProfile(profile, { count }));
  }
  combat.active = true;
  const added = combat.combatants[combat.combatants.length - 1];
  if (combat.round > 1 || combat.combatants.some((c) => c.acted)) dealCard(combat, added);
  else drawInitiative(combat);
  save(combat);
  renderCombat(mount);
}

/**
 * Advance the round. Two things the rules say happen here and nothing did: a combatant who was
 * losing their turn has now lost it (§3.9 — "ends after you miss the turn"), and anyone on fire
 * takes a fire attack at the start of each round (Intensity dice, 2 damage per 6).
 */
function activeConditionChips(cb) {
  const on = Object.keys(cb.conditions || {}).filter((k) => cb.conditions[k]);
  if (!on.length) return null;
  return el("div", { class: "cbt-conditions" }, ...on.map((k) => {
    const def = R.findCondition(k);
    return el("span", { class: "chip warn tiny", title: def?.desc || "", text: def?.name || k });
  }));
}

async function openCombatantConditions(cb, combat, mount) {
  const body = el("div", {});
  body.append(el("p", { class: "muted small", text: "Temporary states from powers, stunts and hazards. Anything that costs a turn or blocks movement is enforced on this combatant's turn." }));
  const grid = el("div", { class: "chiprow" });
  const draw = () => {
    clear(grid);
    for (const cond of D.CONDITIONS) {
      if (cond.key === "broken" || cond.key === "stressedOut") continue; // both follow from the tracks
      const on = !!cb.conditions?.[cond.key];
      grid.append(el("button", { class: `chip selectable ${on ? "selected warn" : ""}`, title: cond.desc, onclick: () => {
        setCondition(cb, cond.key, !on);
        save(combat); draw();
      } }, cond.name));
    }
  };
  draw();
  body.append(grid);
  await modal({ title: `${cb.name} — conditions`, body, size: "wide", actions: [{ label: "Done", variant: "primary" }] }).promise;
  renderCombat(mount);
}

/** End the action scene through its lifecycle bundle. In Crisis Mode a fight is one beat of the
 *  solo loop, so play goes straight back to the story and says which move to report. */
async function endFight(mount, { decided = false } = {}) {
  // Stopping early asks first; a fight that is already won or lost has nothing left to ask.
  // In solo play it is the hero in the fight who gets their breath back, whoever is picked now.
  const fighter = Settings.soloMode() ? getCombat()?.combatants.find((x) => x.refId)?.refId : null;
  if (!(await openLifecycle("action", { decided, id: fighter }))) return false;
  Store.clearCombat();
  if (Settings.soloMode()) {
    // The story then offers "See what the danger did meanwhile" as its first card.
    const Solo = await import("./solo.js");
    Solo.markFightOver();
    if (!/^#\/story/.test(location.hash)) location.hash = "#/story";
  } else if (mount) renderCombat(mount);
  return true;
}

/** What the story screen drives during a fight: the same functions the board's buttons run. */
export const combatActions = {
  combat: () => getCombat(),
  attack: (id, mount) => { const c = getCombat(); const cb = c?.combatants.find((x) => x.id === id); return cb ? openAttack(cb, c, mount) : null; },
  // An attack power used in a fight: resolved against a board target like any attack.
  power: (id, mount, entry) => { const c = getCombat(); const cb = c?.combatants.find((x) => x.id === id); return cb ? openAttack(cb, c, mount, { power: entry }) : null; },
  // Nobody runs the enemies in solo play, so the app can take their whole turn.
  auto: (id, mount) => { const c = getCombat(); const cb = c?.combatants.find((x) => x.id === id); return cb ? openAttack(cb, c, mount, { auto: true }) : null; },
  /** A non-attack power was used: it costs its printed action. */
  spendPower: (id, name, mount) => spendPower(id, name, mount),
  escapes: (id) => { const c = getCombat(); const cb = c?.combatants.find((x) => x.id === id); return cb ? escapesFor(c, cb) : []; },
  escape: (id, key, mount) => tryEscape(id, key, mount),
  resume: (mount) => resumeAttack(mount),
  nextRound: (mount) => { const c = getCombat(); return c ? advanceRound(c, mount) : null; },
  end: (mount, opts) => endFight(mount, opts),
  addOpponent: (mount) => openAddCombatant(mount),
};

async function advanceRound(combat, mount) {
  const burning = combat.combatants.filter((c) => c.health > 0 && conditionFlags(c.conditions).recurringDamage);
  for (const cb of burning) {
    if (!cb.fireIntensity) {
      const asked = await promptModal(`${cb.name} is on fire. How fierce is the fire?`, {
        title: "Fire at the start of the round", value: "6",
        hints: ["The app rolls that many dice, and every 6 does 2 damage. Armor helps as usual. Most fires are 6 to 9 (the rules call this Intensity).",
          "It goes out when it does no damage, or when someone puts it out."],
      });
      cb.fireIntensity = Number(asked) || 6;
    }
    // The engine already owns this roll; combat must not re-implement the arithmetic.
    const { roll, damage: dmg } = Roller.fireAttack(cb.fireIntensity);
    const res = dmg && !fireproof(cb) ? applyAttackDamage(cb, dmg, combat) : { taken: 0 };
    if (!res.taken) {
      setCondition(cb, "onFire", false);
      cb.fireIntensity = 0;
    }
    Journal.record({ kind: "state", text: res.taken ? `The fire burns ${cb.name}.` : `The fire on ${cb.name} goes out.`,
      detail: { tag: "burning", fine: `Fire, ${plural(roll.dice.length, "die", "dice")}: ${roll.dice.join(" ")} — ${dmg} damage before armor` } });
  }
  for (const cb of combat.combatants) {
    // A missed turn is spent once the round turns over — but only if it was THIS round's turn. Someone
    // stunned after acting still owes the next one.
    if (!cb.acted) for (const [key, on] of Object.entries(cb.conditions || {})) {
      if (on && R.findCondition(key)?.effect?.losesTurn) setCondition(cb, key, false);
    }
    if (cb.trap?.by && !combat.combatants.some((c) => c.id === cb.trap.by && c.health > 0)) { cb.trap = null; setCondition(cb, "immobilised", false); }
  }
  combat.round += 1;
  save(drawInitiative(combat));
  renderCombat(mount);
}

/** Wrecking is part of a slugfest attack (§3.17): the bonus waits for the wrecker's next one, once. */
async function openWreck(combat, mount) {
  const hero = Store.activeCharacter();
  const cb = currentTurn(combat) || combat.combatants.find((c) => c.refId === hero?.id);
  if (!cb) { showToast("Everyone has acted. Draw the next round first.", { variant: "warn" }); return; }
  const own = heroOf(cb);
  const str = own ? Derived.effectiveAttributes(own).strength : cb.attrs?.strength || 1;
  const pick = await chooseModal("Wreck which terrain?", D.ZONE_TERRAIN.map((t) => ({
    label: t.name, hint: `Needs STRENGTH ${t.minStrength} · +${t.bonus} dice`, value: t.name })), { note: `${cb.name} smashes the place up as part of their next punch.${own ? " Wrecking costs karma at the end of the session." : ""}` });
  if (!pick) return;
  const terrain = D.ZONE_TERRAIN.find((t) => t.name === pick);
  if (str < terrain.minStrength) {
    showToast(`${pick} needs STRENGTH ${terrain.minStrength}; ${cb.name} has ${str}.`, { variant: "warn" });
    return;
  }
  combat.wreckedZones.push(pick);
  cb.wreckBonus = terrain.bonus;
  save(combat);
  if (own) Store.updateCharacter((ch) => { ch.state.scene.wreckedZones.push(pick); }, { id: own.id });
  Journal.record({ kind: "state", text: `${cb.name} wrecks the place: ${pick.toLowerCase()}.`, detail: { tag: "wrecked", fine: `+${terrain.bonus} dice on their next slugfest or charge` } });
  showToast(`${pick} wrecked: +${plural(terrain.bonus, "die", "dice")} on ${cb.name}'s next slugfest or charge, which also reaches the next zone.${own ? " It costs karma at the end of the session." : ""}`, { timeout: 6000 });
  renderCombat(mount);
}

/* ---------------------------------------------------------------- challenges / progress tasks */

export function renderTasks(mount) {
  const tasks = Store.getTasks();
  const section = el("section", { class: "card" },
    el("h3", { text: "Challenges & progress" }),
    helpPanel(["A challenge is an obstacle with a rating and a time limit rather than an enemy to hit.", "Every 6 anyone rolls removes 1 point from the rating. Clear it to 0 inside the limit and you succeed; run out of time and the stated failure happens.", "Handling an objective always needs a roll, even if a power would obviously solve it."]),
    el("p", { class: "muted small", text: "Every 6 rolled removes 1 point from the Challenge rating. Handling an objective always needs a roll, even with a power." }));
  for (const t of tasks) {
    // Say where the challenge stands — a bare "0 of 6 remaining" or "4 spent" against a limit of
    // 3 left the player to notice it was over (§3.13: clear it inside the limit, or the failure).
    const limit = parseInt(t.timeLimit, 10);
    const done = t.remaining === 0;
    const outOfTime = !done && Number.isFinite(limit) && t.timeSpent >= limit;
    section.append(el("div", { class: `task ${done ? "done" : ""} ${outOfTime ? "late" : ""}` },
      el("div", {},
        el("strong", { text: t.name }),
        done ? el("span", { class: "chip tiny good task-state", text: "Overcome" }) : null,
        outOfTime ? el("span", { class: "chip tiny warn task-state", text: "Out of time — the failure happens" }) : null,
        t.retry && t.attempts ? el("span", { class: "chip tiny warn task-state", text: `−${t.retry.penalty * t.attempts} dice (attempt ${t.attempts + 1})` }) : null,
        el("p", { class: "muted small", text: `${t.remaining} of ${t.rating} remaining · limit ${t.timeLimit} · ${t.timeSpent} spent` }),
        t.detail ? el("p", { class: "small", text: t.detail }) : null,
        (t.objectives || []).length ? el("details", {}, el("summary", { text: "Objectives" }),
          ...t.objectives.map((o) => el("p", { class: "small" }, el("strong", { text: `${o.name}: ` }), o.desc))) : null),
      el("div", { class: "chosen-actions" },
        done ? null : el("button", { class: "btn tiny primary", onclick: () => contributeToTask(t, mount) }, "Roll"),
        done ? null : el("button", { class: "btn tiny ghost", onclick: () => { t.timeSpent += 1; Store.saveTasks(tasks); renderRefresh(mount); } }, "Advance time"),
        // A challenge that publishes a retry rule (Magical Ward): failing the limit resets the
        // rating and every later attempt rolls at a cumulative penalty until it is left alone.
        outOfTime && t.retry ? el("button", { class: "btn tiny", onclick: () => {
          t.attempts = (t.attempts || 0) + 1;
          t.rating = t.retry.rating; t.remaining = t.retry.rating; t.timeSpent = 0;
          Store.saveTasks(tasks); renderRefresh(mount);
          showToast(`${t.name} resets to ${t.retry.rating}. Rolls against it now take −${t.retry.penalty * t.attempts} dice.`, { variant: "warn", timeout: 6000 });
        } }, `Try again (resets to ${t.retry.rating}, −${t.retry.penalty * ((t.attempts || 0) + 1)} dice)`) : null,
        t.retry && t.attempts && !outOfTime ? el("button", { class: "btn tiny ghost", onclick: () => {
          t.attempts = 0; Store.saveTasks(tasks); renderRefresh(mount);
          showToast("Left alone for a few hours — the penalty is gone.", { variant: "good" });
        } }, "Left alone for a few hours") : null,
        // Dropping was instant and permanent; it now keeps a copy the toast can put back.
        el("button", { class: "btn tiny danger", onclick: () => {
          const before = Store.getTasks();
          Store.saveTasks(tasks.filter((x) => x.id !== t.id));
          renderRefresh(mount);
          showToast(`${t.name} dropped.`, { action: { label: "Undo", onClick: () => { Store.saveTasks(before); renderRefresh(mount); } } });
        } }, done ? "Clear" : "Drop"))));
  }
  section.append(el("div", { class: "row-actions" },
    el("button", { class: "btn", onclick: () => openChallengePicker(mount) }, "Add a challenge"),
    el("button", { class: "btn ghost", onclick: () => openCustomTask(mount) }, "Custom progress task")));
  mount.append(section);
}

function renderRefresh(mount) {
  const scroll = window.scrollY;
  renderCombat(mount);
  window.scrollTo(0, scroll);
}

async function openChallengePicker(mount) {
  const pick = await chooseModal("Published challenges", D.CHALLENGES.map((c) => ({
    label: c.name, hint: `Rating ${c.rating} · ${c.limit}`, value: c.name })));
  if (!pick) return;
  const src = D.CHALLENGES.find((c) => c.name === pick);
  const tasks = Store.getTasks();
  tasks.push({ id: uid("task"), name: src.name, detail: `${src.tagline} ${src.detail}`, rating: src.rating, remaining: src.rating, timeLimit: src.limit, timeSpent: 0, objectives: src.objectives, contributors: [], retry: src.retry || null, attempts: 0 });
  Store.saveTasks(tasks);
  renderRefresh(mount);
}

async function openCustomTask(mount) {
  const name = await promptModal("What are you up against?", { title: "Custom challenge",
    hints: ["A challenge is anything too big for one roll — a burning building, a bomb to defuse, an investigation.",
      "Pick one from the list above instead if you would rather not invent one."] });
  if (!name) return;
  const rating = Number(await promptModal("How big is it?", { title: name, value: "6",
    hints: ["The rating is how many 6s the group has to roll in total to beat it. Every 6 anyone rolls takes one off.",
      "The book's guide: simple ≈ the same number as the time limit. Serious ≈ double it. A major crisis ≈ triple or more.",
      "If you have no idea, 6 over 3 rounds is a solid, tense default."] })) || 6;
  const limit = await promptModal("How long have you got?", { title: name, value: "3 rounds",
    hints: ["In your own words — '3 rounds', '2 days', 'before the tide turns'. The app tracks it; you decide when it has run out.",
      "Fail to clear the rating in that time and the stated failure happens."] });
  const tasks = Store.getTasks();
  tasks.push({ id: uid("task"), name, rating, remaining: rating, timeLimit: limit || "—", timeSpent: 0, objectives: [], contributors: [] });
  Store.saveTasks(tasks);
  renderRefresh(mount);
}

async function contributeToTask(task, mount) {
  const hero = Store.activeCharacter();
  if (!hero) { showToast("No active hero.", { variant: "warn" }); return; }
  const attr = await chooseModal("Which attribute?", D.ATTRIBUTES.map((a) => ({ label: a.name, hint: a.desc, value: a.key })));
  if (!attr) return;
  const penalty = task.retry && task.attempts ? task.retry.penalty * task.attempts : 0;
  const res = Roller.challengeContribution(hero, attr, task,
    { situational: penalty ? [{ label: "Earlier failed attempts", value: -penalty }] : [] });
  const tasks = Store.getTasks();
  const t = tasks.find((x) => x.id === task.id);
  t.remaining = Math.max(0, t.remaining - res.progress);
  t.contributors = t.contributors || [];
  t.contributors.push({ name: hero.identity.heroName, progress: res.progress, at: Date.now() });
  Store.saveTasks(tasks);
  announce(`${res.progress} progress. ${t.remaining} remaining.`);
  modal({ title: task.name,
    body: el("div", {},
      el("div", { class: "dice-row" }, ...res.roll.dice.map((v, i) => dieEl(v, i))),
      el("p", { class: res.progress ? "good" : "bad", text: res.progress ? `${res.progress} point(s) removed from the Challenge rating.` : "No progress this attempt." }),
      el("p", { text: `${t.remaining} of ${t.rating} remaining.` }),
      t.remaining === 0 ? el("p", { class: "good", text: "Challenge overcome!" }) : null,
      el("p", { class: "cite" }, el("a", { href: "#/rules/challenges", class: "rules-link" }, "Rules: Challenges"))),
    actions: [{ label: "Done", variant: "primary" }] });
  renderRefresh(mount);
}

/* ---------------------------------------------------------------- lifecycle engine */

const BUNDLES = {
  start: { title: "Start session", steps: D.LIFECYCLE.startSession },
  action: { title: "End action scene", steps: D.LIFECYCLE.endActionScene },
  social: { title: "End social scene", steps: D.LIFECYCLE.endSocialScene },
  session: { title: "End session", steps: D.LIFECYCLE.endSession },
  adventure: { title: "End adventure", steps: D.LIFECYCLE.endAdventure },
};

export async function openLifecycle(kind, { decided = false, id = null } = {}) {
  const bundle = BUNDLES[kind];
  if (!bundle) return;
  const c = (id && Store.getCharacter(id)) || Store.activeCharacter();
  if (!c) { showToast("No active hero.", { variant: "warn" }); return; }

  if (kind === "session") return openSessionEnd(c);

  const preview = el("ul", {}, ...bundle.steps.map((s) => el("li", { text: s })));
  const plainFight = kind === "action" && Settings.soloMode();
  const ok = decided || await modal(plainFight ? {
    title: "End the fight?",
    body: el("div", {}, el("p", { class: "lede", text: "It stops here: somebody runs, gives up or is stopped. You say which." }),
      el("details", {}, el("summary", { text: "What happens" }), preview)),
    actions: [{ label: "Keep fighting", value: false, variant: "ghost" }, { label: "End the fight", value: true, variant: "primary" }],
  } : {
    title: bundle.title,
    body: el("div", {}, el("p", { class: "muted", text: "All of the steps below happen at once. You can undo them in one step." }), preview),
    actions: [{ label: "Cancel", value: false, variant: "ghost" }, { label: "Apply", value: true, variant: "primary" }],
  }).promise;
  if (!ok) return;

  const summaryLines = await applyBundle(kind, { id: c.id });
  // In the story the scene itself says what happened; the toast only holds the way back.
  if (plainFight) {
    showToast("The fight is over.", { variant: "good", timeout: 7000, action: { label: "Undo", onClick: () => { Store.undo(); showToast("Undone."); } } });
    return true;
  }

  // A boundary is where people want to write, but it must never block play: the entry has already
  // landed, and the toast simply offers to annotate it.
  const landed = kind === "start" ? null : Journal.lastOfKind("lifecycle");
  showToast(`${bundle.title} applied. ${summaryLines.join(" ")}`, {
    variant: "good", timeout: 9000,
    action: landed
      ? { label: "Add a note", onClick: async () => {
          const written = await promptModal("What happened, in your words?",
            { title: bundle.title, multiline: true });
          if (written && written.trim()) {
            Journal.annotate(landed.id, written.trim());
            showToast("Written to the journal.", { variant: "good" });
          }
        } }
      : { label: "Undo", onClick: () => { Store.undo(); showToast("Undone."); } },
  });
  announce(`${bundle.title} applied.`);
  return true;
}

/**
 * Apply a lifecycle bundle's state changes. Split out of openLifecycle so the flow is testable
 * headlessly and so nothing but the confirmation UI lives in the dialog path.
 * Snapshots first, so every bundle is undoable in one step (audit A23).
 */
export async function applyBundle(kind, { id } = {}) {
  const bundle = BUNDLES[kind];
  if (!bundle) return [];
  Store.snapshot(bundle.title);
  const summaryLines = [];
  let socialScenePlayed = false;
  let plain = null, small = null, tag = null;
  Store.updateCharacter((ch) => {
    if (kind === "start") {
      ch.state.session.spendUnlocked = false;   // karma is spent only BETWEEN sessions (§3.3)
      ch.state.session.karmaAnswers = {};
      ch.state.session.badKarmaAnswers = {};
      ch.state.session.wreckedZones = [];
      ch.state.scene = { wreckedZones: [], usedOncePerScene: [], energyDice: 0, barriers: [] };
      ch.state.indomitableUsed = false;
      ch.state.session.stage = "open";
      summaryLines.push("Session open; karma spending is locked until it ends.");
    } else if (kind === "action") {
      // Someone dead, or dying of an injury, does not get their breath back.
      const fate = Derived.fate(ch);
      const heal = fate ? 0 : Derived.effectiveAttributes(ch).strength;
      const before = ch.state.health;
      ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + heal);
      ch.state.broken = ch.state.health <= 0;
      summaryLines.push(`Health ${before} → ${ch.state.health} (+${ch.state.health - before}).`);
      if (Settings.soloMode()) {
        const hurt = (ch.state.crits || []).filter((x) => !x.healed).map((x) => D.CRITICAL_INJURIES.find((e) => e.roll === x.roll)).filter(Boolean);
        const worst = hurt.sort((a, b) => b.roll - a.roll)[0];
        const got = ch.state.health - before;
        const name = ch.identity.heroName || "Your hero";
        // The book's worst injuries put a hero out for days or weeks: the story picks up after that.
        const away = before <= 0 && worst?.roll === 9 ? "a few days" : before <= 0 && (worst?.roll === 10 || worst?.roll === 11) ? "a few weeks" : null;
        if (fate) plain = fate === "dead" ? `The fight is over. ${name} did not make it.` : `The fight is over, but ${name} is dying.`;
        else plain = `The fight is over. ${away ? `Your hero is laid up for ${away}, and the story picks up after that. They get` : before <= 0 && ch.state.health > 0 ? "Your hero comes round and gets" : "Your hero gets"} ${got ? `back ${got} Health` : "no Health back: they lost none"} (${ch.state.health} of ${Derived.maxHealth(ch)}).`
          + (ch.state.health < Derived.maxHealth(ch) ? (crisisLive?.() ? " To heal the rest: close the crisis first, then play a quiet scene with a few hours' rest, or head home."
            : " To heal the rest: a quiet scene with a few hours' rest, or Head home.") : "")
          + (worst ? ` Injury: ${worst.name.replace(/!/g, "")}. ${worst.healing && worst.healing !== "—" ? `It lasts ${worst.healing.toLowerCase()} of story time. When that much time has passed, press Healed on the hero page.` : "It needs no healing."}` : "");
        small = worst ? worst.desc : null;
        tag = before <= 0 ? "fightLost" : "fightWon";
      }
      const cleared = Object.keys(ch.state.conditions).filter((k) => ch.state.conditions[k]);
      ch.state.conditions = {};
      // Wrecking is scene-scoped for play but SESSION-scoped for bad karma: carry it over before
      // clearing the scene markers, or the end-of-session question can never fire.
      const wrecked = ch.state.scene.wreckedZones || [];
      if (wrecked.length) {
        ch.state.session.wreckedZones = [...(ch.state.session.wreckedZones || []), ...wrecked];
        summaryLines.push(`${wrecked.length} wrecked zone(s) noted for bad karma.`);
      }
      ch.state.scene = { wreckedZones: [], usedOncePerScene: [], energyDice: 0, barriers: [] };
      ch.state.session.stage = "afterAction";
      if (cleared.length) summaryLines.push(`Cleared: ${cleared.join(", ")}.`);
    } else if (kind === "social") {
      const before = ch.state.resolve;
      ch.state.resolve = Math.min(Derived.maxResolve(ch), ch.state.resolve + Derived.effectiveAttributes(ch).presence);
      summaryLines.push(`Resolve ${before} → ${ch.state.resolve} (+${ch.state.resolve - before}).`);
      ch.state.session.karmaAnswers.social = true;
      ch.state.session.stage = "afterSocial";
      if (Settings.soloMode()) socialScenePlayed = true;
    } else if (kind === "adventure") {
      ch.state.session.spendUnlocked = true;
      ch.state.session.karmaAnswers = {};
      ch.state.session.badKarmaAnswers = {};
      ch.state.scene = { wreckedZones: [], usedOncePerScene: [], energyDice: 0, barriers: [] };
      ch.advancementLog.push({ at: Date.now(), kind: "adventure", label: "Adventure closed", cost: 0 });
      ch.state.session.stage = "idle";
      summaryLines.push("Adventure logged and session flags cleared; karma spending unlocked.");
    }
  }, { id });

  // The journal's sessions are the app's sessions, so entries land under the right heading.
  if (kind === "start") Journal.startSession("", id || Store.activeCharacterId());
  Journal.record({ kind: "lifecycle", text: plain || `${bundle.title}${summaryLines.length ? ` — ${summaryLines.join(" ")}` : ""}`,
    detail: plain ? { tag, fine: small } : null,
    characterId: id || Store.activeCharacterId() });
  if (kind === "session" || kind === "adventure") Journal.endSession();

  if (socialScenePlayed) {
    const Solo = await import("./solo.js");
    Solo.markSocialScenePlayed();
  }
  return summaryLines;
}

async function openSessionEnd(c) {
  const answers = {};
  const bad = {};
  // Solo heroes earn karma from objective timers, not the session questions (§3.20) — asking both
  // would double-count.
  const solo = Settings.soloMode();
  const body = el("div", { class: "session-end" });
  const total = el("p", { class: "stat-line", "aria-live": "polite" });

  const update = () => {
    const gained = solo ? 0 : D.KARMA.earnQuestions.reduce((n, q) => n + (answers[q.key] ? (q.key === "flaw" && answers.flawOvercome ? D.KARMA.overcomeFlawBonus : 1) : 0), 0);
    const lost = solo ? 0 : D.KARMA.badQuestions.reduce((n, q) => n + (bad[q.key] ? 1 : 0), 0);
    total.textContent = solo
      ? `Solo play: karma comes from completed objectives on the Solo screen (current total ${c.state.karma}).`
      : `Karma this session: +${gained} − ${lost} = ${Math.max(0, gained - lost)} (current total ${c.state.karma})`;
  };

  if (solo) {
    body.append(el("p", { class: "muted", text: "Crisis Mode is on. In solo play karma is earned by reaching objectives on the objective timer, so the ten session questions do not apply — claim objective karma on the Solo screen instead." }));
    body.append(el("p", { class: "cite" }, el("a", { href: "#/solo", class: "rules-link" }, "Open the Solo screen")));
  }

  if (!solo) body.append(el("h4", { class: "section", text: "Karma questions" }));
  for (const q of solo ? [] : D.KARMA.earnQuestions) {
    // Pre-tick anything the scene bundles already answered during play (§3.12).
    answers[q.key] = !!c.state.session.karmaAnswers?.[q.key];
    const cb = el("input", { type: "checkbox", checked: answers[q.key], "data-bot": "karma-q", "data-bot-kind": "earn", "data-bot-key": q.key, onchange: (e) => { answers[q.key] = e.target.checked; update(); } });
    body.append(el("label", { class: "check" }, cb, ` ${q.text}`));
    if (q.key === "flaw") {
      const oc = el("input", { type: "checkbox", "data-bot": "karma-q", "data-bot-kind": "overcome", "data-bot-key": "flawOvercome", onchange: (e) => { answers.flawOvercome = e.target.checked; if (e.target.checked) { answers.flaw = true; } update(); } });
      body.append(el("label", { class: "check indent" }, oc, " I overcame my flaw instead (2 karma, and the flaw is removed)"));
    }
  }
  if (!solo) body.append(el("h4", { class: "section", text: "Bad karma" }));
  for (const q of solo ? [] : D.KARMA.badQuestions) {
    const pre = q.key === "wrecked" && ((c.state.session.wreckedZones || []).length > 0 || (c.state.scene.wreckedZones || []).length > 0);
    const cb = el("input", { type: "checkbox", checked: pre, "data-bot": "karma-q", "data-bot-kind": "bad", "data-bot-key": q.key, onchange: (e) => { bad[q.key] = e.target.checked; update(); } });
    if (pre) bad[q.key] = true;
    body.append(el("label", { class: "check" }, cb, ` ${q.text}`));
  }
  body.append(el("h4", { class: "section", text: "Reputation" }));
  const repUp = el("input", { type: "checkbox" });
  body.append(el("label", { class: "check" }, repUp, " A great or terrible deed became publicly known (+1 Reputation)"));
  // The book gives examples of what counts; without them the question is a judgement call in a void.
  body.append(el("details", { class: "hint" }, el("summary", { text: "What counts as a great or terrible deed?" }),
    el("ul", { class: "muted small" }, ...D.REPUTATION.greatDeedExamples.map((t) => el("li", { text: t })))));
  const repDown = el("input", { type: "checkbox" });
  body.append(el("label", { class: "check" }, repDown, " A few months have passed with no increase (−1 Reputation)"));
  body.append(total);
  body.append(el("p", { class: "cite" }, el("a", { href: "#/rules/karma", class: "rules-link" }, "Rules: Karma")));
  update();

  const go = await modal({ title: "End session", body, size: "wide",
    actions: [{ label: "Cancel", value: false, variant: "ghost" }, { label: "Apply", value: true, variant: "primary" }] }).promise;
  if (!go) return;

  Store.snapshot("End session");
  let msg = "";
  Store.updateCharacter((ch) => {
    const gained = solo ? 0 : D.KARMA.earnQuestions.reduce((n, q) => n + (answers[q.key] ? (q.key === "flaw" && answers.flawOvercome ? D.KARMA.overcomeFlawBonus : 1) : 0), 0);
    const lost = solo ? 0 : D.KARMA.badQuestions.reduce((n, q) => n + (bad[q.key] ? 1 : 0), 0);
    const before = ch.state.karma;
    ch.state.karma = Math.max(D.KARMA.floor, ch.state.karma + gained - lost);
    if (repUp.checked) ch.state.reputationGained = (ch.state.reputationGained || 0) + 1;
    if (repDown.checked) ch.state.reputationGained = (ch.state.reputationGained || 0) - 1;
    if (answers.flawOvercome) {
      ch.identity.flaw = "";
      ch.state.session.flawState = "removed";
      ch.state.session.flawlessSessions = 0;
    } else if (ch.state.session.flawState === "removed") {
      ch.state.session.flawlessSessions = (ch.state.session.flawlessSessions || 0) + 1;
      if (ch.state.session.flawlessSessions >= 1) ch.state.session.flawState = "chooseNew";
    }
    ch.state.session.spendUnlocked = true;
    ch.state.session.stage = "idle";
    ch.state.session.karmaAnswers = {};
    ch.state.session.badKarmaAnswers = {};
    ch.state.indomitableUsed = false;
    ch.state.scene.wreckedZones = [];
    ch.state.session.wreckedZones = [];
    msg = `Karma ${before} → ${ch.state.karma}. Spending is now unlocked.`;
  }, { id: c.id });

  const updated = Store.activeCharacter();
  if (updated.state.session.flawState === "chooseNew") {
    showToast("You played a full session without a flaw — choose a new one, preferably based on what happened in play.", { timeout: 8000 });
  }
  showToast(`Session ended. ${msg}`, { variant: "good", timeout: 8000,
    action: { label: "Undo", onClick: () => { Store.undo(); showToast("Undone."); } } });
  announce(`Session ended. ${msg}`);

  // Base event roll if a team exists.
  const team = Store.getTeam();
  if (team) {
    const wantsEvent = await confirmModal("Has a week of play passed? Roll on the base events table?", { title: "Base events", confirmLabel: "Roll" });
    if (wantsEvent) {
      const res = R.rollNamedTable({ die: "D66", entries: D.BASE_EVENTS });
      modal({ title: `Base event (${res.value})`,
        body: el("div", {}, el("h4", { text: res.entry.name }), el("p", { text: res.entry.desc })),
        actions: [{ label: "OK", variant: "primary" }] });
    }
  }
}

/**
 * The session in the order it is played (§3.12): open the session, then alternate scenes, then
 * close out. The scene bundles are all "end" bundles in the book, so the only start control the
 * rules give us is the action scene itself — it is here so the row never asks you to end a scene
 * you were never offered a way to begin.
 */
export function lifecycleButtons() {
  const c = Store.activeCharacter();
  const running = !!(c && !c.state.session.spendUnlocked);
  const inScene = !!getCombat()?.active;
  return el("div", { class: "lifecycle" },
    el("p", { class: "stage-label", text: "1 · Open the session" }),
    el("div", { class: "row-actions" },
      el("button", { class: running ? "btn ghost" : "btn primary", "data-bot": "lifecycle", "data-bot-kind": "start", onclick: () => openLifecycle("start") }, "Start session")),
    el("p", { class: "stage-label", text: "2 · Alternate scenes — briefing, action, social" }),
    el("div", { class: "row-actions" },
      inScene
        ? el("a", { class: "btn", href: "#/combat", "data-bot": "lifecycle", "data-bot-kind": "goto-action" }, "Go to the action scene")
        : el("button", { class: "btn", "data-bot": "lifecycle", "data-bot-kind": "start-action", onclick: () => { startActionScene(); location.hash = "#/combat"; } }, "Start action scene"),
      el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "action", onclick: () => openLifecycle("action") }, "End action scene"),
      el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "social", onclick: () => openLifecycle("social") }, "End social scene")),
    el("p", { class: "stage-label", text: "3 · Close out" }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "session", onclick: () => openLifecycle("session") }, "End session"),
      el("button", { class: "btn ghost", "data-bot": "lifecycle", "data-bot-kind": "adventure", onclick: () => openLifecycle("adventure") }, "End adventure"),
      undoButton("btn warn")));
}

/**
 * Start an action scene: new combat, the active hero in it, initiative drawn. A scene that is
 * already running is returned untouched — starting one must never wipe a fight in progress.
 */
export function startActionScene() {
  const running = getCombat();
  if (running?.active) return running;
  const c = newCombat();
  const hero = Store.activeCharacter();
  if (hero) c.combatants.push(combatantFromCharacter(hero));
  save(drawInitiative(c));
  return c;
}

/** Put a combatant into a running scene without disturbing anyone else's card or turn. */
export function joinCombat(combat, combatant) {
  combat.combatants.push(combatant);
  dealCard(combat, combatant);
  save(combat);
  return combatant;
}

/**
 * How hard a foe is for this hero, by the odds: how long each needs to put the other down, from
 * their own dice, damage, Health and Armor. A guide for choosing, nothing more; no rule uses it.
 */
export function toughness(profile, hero = Store.activeCharacter(), count = 5) {
  if (!hero) return null;
  const s = Derived.summary(hero);
  const hits = (dice) => 1 - (5 / 6) ** Math.max(1, dice);
  const a = s.attributes;
  const foe = combatantFromProfile(profile, { count });
  // Minions fall one for each point of damage, and a group helps itself: up to +9 dice.
  const mine = hits(Math.max(a.fighting, a.agility)) * Math.max(0.3, s.slugfest - foe.armor);
  const theirs = hits(Math.max(foe.attrs?.fighting || 1, foe.attrs?.agility || 1)) * Math.max(0.3, foe.slugfest - s.armor.value);
  const edge = (s.maxHealth / theirs) / (foe.health / mine);
  return { edge, fair: edge >= 0.9 && edge <= 4, word: edge > 4 ? "Easy" : edge >= 1.6 ? "You should win" : edge >= 0.9 ? "An even fight" : edge >= 0.45 ? "Hard" : "Very hard" };
}
/** One a new player can beat, or the closest there is: "Pick for me" should not end the game. */
export function pickFair(pool, hero = Store.activeCharacter()) {
  const rated = pool.map((p) => ({ p, t: toughness(p, hero) })).filter((x) => x.t);
  if (!rated.length) return pickOne(pool);
  const fair = rated.filter((x) => x.t.fair);
  return fair.length ? pickOne(fair).p : rated.sort((x, y) => y.t.edge - x.t.edge)[0].p;
}

/** A combatant with nothing but a name — for an enemy the player is inventing on the spot. */
export function blankCombatant(name, { health = 4, slugfest = 2 } = {}) {
  return {
    id: uid("cbt"), refId: null, name: name || "Enemy", side: "adversary",
    attrs: { fighting: 3, agility: 3, strength: 3, reason: 2, intuition: 2, presence: 2 },
    health, maxHealth: health, resolve: 3, maxResolve: 3, armor: 0, slugfest,
    conditions: {}, altitude: "ground", zone: 1, minionCount: 0, huge: false,
    card: null, acted: false, actions: { full: true, quick: true },
  };
}
