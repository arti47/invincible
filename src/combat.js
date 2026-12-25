// combat.js — initiative, combatant cards, the generic progress/challenge tracker,
// and the scene / session / adventure lifecycle engine with confirmation + one-step undo.

import { el, clear, uid, clamp, d6, dieEl, tableLookup, pickOne } from "./core.js";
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
import { spendStress, askManualFaces, PUSH_LABEL, pushCost, pushNote } from "./power-automation.js";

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
    profile: p.name, talents: p.talents || [], powers: p.powers || [], drawbacks: p.drawbacks || [],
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

export function guessArmor(p) {
  const text = (p.powers || []).join(" ");
  const m = /Armor\s+(\d)/.exec(text);
  return m ? Number(m[1]) : 0;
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
async function openAttack(attacker, combat, mount, { power = null, auto = false } = {}) {
  // An attack power (SNARE, BLAST, STUN …) is an attack like any other: a target on the board, a
  // declared defence, a roll — and on a hit its damage and its printed condition land (§3.14).
  const pdef = power ? R.findPower(power.name) : null;
  const targets = combat.combatants.filter((c) => c.id !== attacker.id && c.health > 0);
  if (!targets.length) {
    // A fresh scene holds only the hero: "nobody left" would be false, and leaves no way on.
    const anyone = combat.combatants.some((c) => c.id !== attacker.id);
    showToast(anyone ? "Nobody left to attack." : "Nobody else is in the scene yet.", { variant: "warn",
      action: anyone ? undefined : { label: "Add an opponent", onClick: () => openAddCombatant(mount) } });
    return;
  }

  // "Let the app play their turn": the enemy uses whichever attack it is better at, on anyone on the
  // other side. Your own hero's defence is still asked — that choice is yours.
  const better = (attacker.attrs?.agility || 0) > (attacker.attrs?.fighting || 0) ? "shooting" : "slugfest";
  const kind = pdef ? pdef.attack : auto ? better : await chooseModal(`${attacker.name} attacks — how?`, [
    { label: "Slugfest", hint: "Punch or kick, up close. Rolls FIGHTING; they can try to block", value: "slugfest", icon: "attack" },
    { label: "Shooting", hint: "From a distance. Rolls AGILITY; they can try to dodge", value: "shooting", icon: "target" },
    { label: "Charge", hint: "Run straight into them. Rolls STRENGTH; no block, but they can dodge", value: "charge", icon: "movement" },
    { label: "Grapple", hint: "Grab and hold them. Rolls FIGHTING; they can try to block", value: "grapple", icon: "immobilised" },
  ]);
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

  // The defence is declared before any dice are rolled (§3.2).
  const defKind = conf.blockable ? "block" : conf.dodgeable ? "dodge" : null;
  const defAttr = defKind === "block" ? "fighting" : "agility";
  let defence = null;
  if (defKind && !target.huge) {
    const dice = target.attrs?.[defAttr] || 0;
    // With no GM, nobody decides what the enemy does — so in Crisis Mode the oracle can (Ch.9's
    // Binary Response Engine: 4+ on a D6 is yes).
    let declared = false;
    if (dice > 0) {
      const opts = [
        { label: target.side === "hero" ? `Yes, ${defKind} it` : `They ${defKind}`, hint: `Rolls ${dice} dice; each 6 cancels one of the attacker's`, value: "yes" },
        { label: "No defence", hint: target.side === "hero" ? "Keep your quick action for something else" : "They do nothing", value: "no" },
      ];
      if (Settings.soloMode() && target.side !== "hero") opts.unshift({ label: "Let the app choose what they do", hint: "Not sure? Pick this. One die: 4 or more and they defend", value: "oracle", icon: "oracle" });
      // Declared before the roll (§3.2); it costs the defender their quick action.
      const pick = await chooseModal(`Does ${target.name} ${defKind}?`, opts, { note: "Decided before the dice are rolled. Defending uses up a quick action." });
      if (!pick) return;
      if (pick === "oracle") {
        const v = d6();
        const entry = tableLookup(BINARY_ENGINE.entries, v);
        declared = v >= 4;
        showToast(`${target.name} ${declared ? `tries to ${defKind}` : `does not ${defKind}`}. (The app rolled ${v}: ${entry?.text || (declared ? "Yes" : "No")}.)`, { timeout: 5000 });
      } else declared = pick === "yes";
    }
    if (declared) { defence = { kind: defKind, dice }; spendDefence(target); }
  }

  const heroChar = attacker.refId ? Store.getCharacter(attacker.refId) : null;
  const weapon = heroChar && !pdef ? await pickWeapon(heroChar) : null;

  // Two printed modifiers the engine has always supported and nothing ever asked for: shooting
  // inside a weapon's minimum range is −3 dice, and an unaware or restrained target cannot block
  // and gives +2. A target losing its turn or unable to move is exactly that case, so it is
  // offered rather than asked blind.
  const flags = conditionFlags(target.conditions);
  const helpless = !!(flags.losesTurn || flags.noPhysicalActions);
  let situ = { unaware: false, underMinimumRange: false };
  if (!auto && (kind === "shooting" || helpless)) {
    const opts = [];
    if (helpless) opts.push({ label: `${target.name} is ${(flags.losesTurn || flags.noPhysicalActions).toLowerCase()} — unaware or restrained`, hint: "+2 dice, and they cannot block", value: "unaware" });
    if (kind === "shooting") opts.push({ label: "Closer than the weapon's minimum range", hint: "−3 dice", value: "min" });
    opts.push({ label: "Neither — a straight shot", value: "none" });
    const pick = await chooseModal("Anything modifying this attack?", opts);
    if (pick === "unaware") situ.unaware = true;
    if (pick === "min") situ.underMinimumRange = true;
  }

  const roll = heroChar
    ? Roller.makeAttack(heroChar, kind, { weapon, huge: target.huge, targetName: target.name, ...situ,
      ...(pdef ? { power: pdef.name, powerLevel: power.level || 0, meta: { power: pdef.name } } : {}) })
    : npcAttack(attacker, kind, target, situ);
  if (pdef) {
    roll.label = `${R.powerDisplayName(power)} → ${target.name}`;
    roll.meta.condition = pdef.condition || null;
    if (/no (shooting )?stunts/i.test(pdef.summary || "")) roll.meta.noStunts = true;
  }

  // The action is spent as soon as the dice hit the table, hit or miss.
  const upNext = spendAttackTurn(combat, attacker, kind);
  save(combat);

  let resolved = null;
  if (defence) {
    const dr = Roller.rollRaw(defence.dice, `${target.name} ${defence.kind}s`, { pushable: false });
    resolved = { ...defence, roll: dr,
      ...(defence.kind === "block" ? Roller.resolveBlock(roll, dr) : Roller.resolveDodge(roll, dr)) };
  }
  showAttack(attacker, target, kind, roll, resolved, combat, mount, upNext);
}

/** Weapons the hero could be swinging; skipped entirely when they have none. */
async function pickWeapon(hero) {
  const weapons = R.weaponItems(hero.inventory?.items);
  if (!weapons.length) return null;
  const pick = await chooseModal("Weapon?", [{ label: "Unarmed / powers", value: "__none" },
    ...weapons.map((w) => ({ label: w.name, hint: `Bonus +${w.bonus || 0}, Damage ${w.damage || "—"}`, value: w.name }))]);
  return weapons.find((w) => w.name === pick) || null;
}

/** An NPC attacking: the same arithmetic, rolled off the profile's attributes. */
function npcAttack(attacker, kind, target, situ = {}) {
  const attr = Roller.ATTACK_KINDS[kind].attr;
  const mod = (situ.unaware ? 2 : 0) + (situ.underMinimumRange ? -3 : 0);
  const dice = Math.max(1, (attacker.attrs?.[attr] || 1) + mod);
  const r = Roller.rollRaw(dice, `${attacker.name} — ${Roller.ATTACK_KINDS[kind].label} → ${target.name}`, { pushable: false });
  r.meta = { kind, damage: attacker.slugfest || 1, damageSource: "Slugfest Damage",
    stunts: Roller.stuntsFor(kind, { huge: target.huge }) };
  return r;
}

function showAttack(attacker, target, kind, roll, defence, combat, mount, upNext = null) {
  let burstShown = false;
  const effective = defence ? defence.remainingSixes : roll.sixes;
  // A block that cancels more 6s than the attack threw turns into a counterattack (audit A5).
  const counter = !!(defence && defence.kind === "block" && defence.counterattack);
  // It is a slugfest attack by the defender, so it deals THEIR Slugfest Damage. Surplus 6s beyond
  // the first buy stunts rather than more damage, which is what defence.note already explains.
  const counterDamage = () => target.slugfest || 1;
  const stunts = roll.meta.noStunts ? [] : Roller.stuntsFor(kind, { huge: target.huge });
  const available = stunts.length ? Math.max(0, effective - 1) : 0;
  const cond = roll.meta.condition ? R.findCondition(roll.meta.condition) : null;
  const chosen = new Set();
  const heroTarget = target.side === "hero";

  // Bot reading (play-bots): the attack and any declared defence, invisible.
  const body = el("div", { "data-bot": "attack-roll", "data-bot-kind": kind, "data-bot-attacker": attacker.name, "data-bot-target": target.name,
    "data-bot-dice": roll.dice.join(","), "data-bot-sixes": roll.sixes, "data-bot-defence": defence ? defence.kind : "",
    "data-bot-defdice": defence ? defence.roll.dice.join(",") : "", "data-bot-defsixes": defence ? defence.roll.sixes : "",
    "data-bot-effective": effective, "data-bot-counter": counter ? "1" : "" });
  const draw = () => {
    clear(body);
    body.append(el("div", { class: "dice-row" }, ...roll.dice.map((v, i) =>
      dieEl(v, i))));
    if (defence) {
      body.append(el("p", { class: "muted small", text: `${target.name} ${defence.kind}s: ${defence.roll.sixes} six${defence.roll.sixes === 1 ? "" : "es"} cancelling.` }),
        el("div", { class: "dice-row" }, ...defence.roll.dice.map((v, i) =>
          dieEl(v, i))));
    }
    const dmg = damageFor(), lost = net();
    // Green is good for YOUR side: a hit on the hero is never green, a block that holds never red.
    const good = heroTarget ? !effective || (!lost && !cond) : !!effective;
    body.append(el("p", { class: `outcome ${good ? "good" : "bad"}`,
      text: effective
        ? (lost && lost >= target.health ? `${heroTarget ? "" : "Hit! "}${target.name} goes down!`
          : lost ? `${heroTarget ? `${target.name} is hit` : "Hit!"}${heroTarget ? " and loses" : ` ${target.name} loses`} ${lost} Health${cond ? `, and is ${cond.name.toLowerCase()}` : ""}.`
          : cond ? `Hit! ${target.name} is ${cond.name.toLowerCase()}.`
            : heroTarget ? "Your armor stops it. You lose nothing." : `Hit, but ${target.name}'s armor stops it all.`)
        : defence && roll.sixes ? (defence.kind === "block" ? (heroTarget ? `Blocked! ${target.name} is unhurt.` : `Blocked: ${target.name} stops it.`)
          : (heroTarget ? `Dodged! ${target.name} is unhurt.` : `Dodged: ${target.name} gets out of the way.`))
          : heroTarget ? `Missed! ${target.name} is unhurt.` : "It misses." }));
    if (effective && dmg && target.armor) body.append(el("p", { class: "muted small fine", text: `${dmg} damage, less Armor ${target.armor}` }));
    const cost = pushCost(roll);
    if (cost) body.append(cost);
    if (defence?.note) body.append(el("p", { class: "warn", text: defence.note }));
    // One burst, on the first draw only — re-drawing for a stunt toggle should not replay it.
    if (!burstShown) { burstShown = true; sfx(body, effective ? "POW!" : defence?.kind === "dodge" ? "WHOOSH!" : defence ? "BLOCK!" : "WHIFF!", effective ? "" : "zap"); }

    if (effective && available) {
      body.append(el("p", { class: "muted small", text: `${available === 1 ? "An extra 6! Add one extra effect" : `Extra 6s! Add up to ${available} extra effects`} (a stunt), or none.` }));
      const row = el("div", { class: "chiprow" });
      for (const st of stunts) {
        row.append(el("button", {
          class: `chip selectable ${chosen.has(st.name) ? "selected" : ""}`, title: st.desc,
          onclick: () => {
            if (chosen.has(st.name)) chosen.delete(st.name);
            else if (chosen.size < available) chosen.add(st.name);
            else { showToast(`Only ${available} stunt${available === 1 ? "" : "s"} to spend.`, { variant: "warn" }); return; }
            draw();
            relabel();
          },
        }, st.name));
      }
      body.append(row);
      for (const name of chosen) {
        const st = stunts.find((x) => x.name === name);
        if (st) body.append(el("p", { class: "small" }, el("strong", { text: `${st.name}: ` }), st.desc));
      }
    }
    if (pushCheck.ok) body.append(pushNote(roll, heroChar.state.resolve));
    if (canIgnore) body.append(el("p", { class: "muted small", text: `${IGNORE_HIT} is only for when something in your story stops the blow. Then ${target.name} loses nothing.` }));
    body.append(el("p", { class: "cite" }, el("a", { href: "#/rules/stunts", class: "rules-link" }, "Rules: Stunts")));
    body.append(el("p", { class: "stage-label",
      text: upNext ? `After this: ${upNext.name}'s turn.` : "After this: everyone has had a turn, so a new round starts." }));
  };

  const heroChar = attacker.refId ? Store.getCharacter(attacker.refId) : null;
  const pushCheck = heroChar ? Roller.canPush(heroChar, roll) : { ok: false };
  const damageFor = () => {
    let d = roll.meta.damage || 0;
    if (chosen.has("Double Damage")) d *= 2;
    return d;
  };
  /** Health really lost: damage less Armor, and never more than is left. */
  const net = () => Math.min(target.health, Math.max(0, damageFor() - (target.armor || 0)));

  // With nothing to lose there is nothing to ignore: one button, not two that do the same.
  const canIgnore = !!effective && (net() > 0 || !!cond || (available > 0 && stunts.length > 0));

  draw();
  // A hit that is never applied is the worst outcome available here: the roll is already in the
  // journal, so the record says the blow landed while the board says the target is untouched.
  // The way out therefore has to NAME what it does — "Done" reads like a confirm.
  let applied = false, pushed = false;
  const applyLabel = () => [net() ? `${net()} damage` : null, cond ? cond.name : null].filter(Boolean).join(" + ") || "the hit";
  const applyText = () => (!net() && !cond && !chosen.size ? "Carry on"
    : heroTarget && net() ? `Lose ${net()} Health${cond ? ` + ${cond.name}` : ""}` : `Apply ${applyLabel()}`);
  let shown = null;
  // The button says what it will do, so choosing a stunt has to change it.
  const relabel = () => {
    const b = shown?.dialog.querySelector('[data-bot="dialog-action"][data-bot-primary]');
    if (b) { b.textContent = applyText(); b.setAttribute("data-bot-label", applyText()); }
  };
  const actions = effective ? (canIgnore ? [{ label: IGNORE_HIT, variant: "ghost" }] : []) : [{ label: "Done", variant: "ghost" }];
  if (effective) {
    actions.push({ label: applyText(), variant: "primary", onClick: () => {
      if (damageFor()) applyAttackDamage(target, damageFor(), combat, [...chosen]);
      else for (const st of chosen) applyStunt(target, st);
      if (cond) {
        target.conditions = { ...target.conditions, [cond.key]: true };
        Journal.record({ kind: "state", text: `${target.name} is ${cond.name.toLowerCase()} (${roll.meta.power || "attack"}).`, detail: { tag: heroTarget ? "heroHurt" : "foeHurt" } });
        showToast(`${target.name} is ${cond.name.toLowerCase()}.`, { variant: "good" });
      }
      save(combat);
      applied = true;
      return true;
    } });
  }
  // The attacker may push (§3.1, §3.2) — only a hero's roll, and never the defender's. The declared
  // defence stands and is re-resolved against the pushed dice, exactly as on the Hero tab.
  if (pushCheck.ok) {
    actions.unshift({ label: PUSH_LABEL, variant: "warn", keepOpen: true, onClick: async (close) => {
      const manual = Settings.manualDice() ? await askManualFaces() : null;
      const res = Roller.pushRoll(heroChar, roll, manual);
      if (!res.ok) { showToast(res.reason, { variant: "warn" }); return; }
      if (res.stress) spendStress(Store.getCharacter(attacker.refId), res.stress, "pushing the attack");
      pushed = true;
      close();
      const again = defence
        ? { ...defence, ...(defence.kind === "block" ? Roller.resolveBlock(roll, defence.roll) : Roller.resolveDodge(roll, defence.roll)) }
        : null;
      showAttack(attacker, target, kind, roll, again, combat, mount, upNext);
    } });
  }
  if (counter) {
    actions.push({ label: `Counterattack for ${counterDamage()}`, variant: "warn", onClick: () => {
      // §3.2: the counterattack hits automatically using the 6s beyond those needed to cancel,
      // and cannot itself be blocked. The app said it happened and gave no way to deal it.
      applyAttackDamage(attacker, counterDamage(), combat, []);
      applied = true;
      return true;
    } });
  }
  shown = modal({ title: `${attacker.name} → ${target.name}${roll.meta.power ? ` (${roll.meta.power})` : ""}`, body, actions, beat: true });
  shown.promise.then(() => {
    if (pushed) return;   // the pushed roll opens its own result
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

/**
 * Refresh every combatant backed by a real character from that character. Returns true when
 * anything moved, so the caller can persist it. The character is authoritative: the board is a
 * view of it, and any disagreement is the board being out of date.
 */
export function syncHeroCombatants(combat) {
  let changed = false;
  for (const cb of combat?.combatants || []) {
    if (!cb.refId) continue;
    const ch = Store.getCharacter(cb.refId);
    if (!ch) continue;
    const s = Derived.summary(ch);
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
export function applyAttackDamage(target, amount, combat, stunts = []) {
  const after = Math.max(0, amount - (target.armor || 0));
  const before = target.health;
  const own = target.side === "hero";
  // Every blow that lands is also a line in the record — the story screen reads the fight from it.
  // `detail.bot` carries the numbers for the play bots' referee (shown nowhere).
  const say = (text, tag, opts, small = null) => {
    showToast(text, opts);
    const bot = { name: "damage", target: target.name, before, amount, armor: target.armor || 0,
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
    Store.updateCharacter((ch) => { res = Roller.applyDamage(ch, amount, { armor: target.armor }); }, { id: target.refId });
    const updated = Store.getCharacter(target.refId);
    target.health = updated.state.health;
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
  for (const st of stunts) applyStunt(target, st);
  save(combat);
}

/** Stunts that change the board rather than the damage number. */
function applyStunt(target, name) {
  if (name === "Stun") target.conditions = { ...target.conditions, stunned: true };
  if (name === "Trap") target.conditions = { ...target.conditions, immobilised: true };
  if (name === "Suppressed") target.conditions = { ...target.conditions, suppressed: true };
  if (name === "Knockback") target.zone = (target.zone || 1) + 1;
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
        : el("strong", { text: cb.name + (isMinion ? ` (${cb.health} minions)` : "") }),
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
        class: "btn tiny primary", disabled: !!blocked, title: blocked || `${cb.name} attacks`, "data-bot": "combatant-attack", "data-bot-id": cb.id,
        onclick: () => openAttack(cb, combat, mount),
      }, "Attack"),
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
  const after = Math.max(0, v - (cb.armor || 0));
  if (cb.minionCount > 0) {
    // Minion group: Health equals the number of minions; each point removes one, no crits (audit A18).
    cb.health = Math.max(0, cb.health - after);
    showToast(`${after} minion(s) down. ${cb.health} remain.`);
  } else if (cb.refId) {
    const hero = Store.getCharacter(cb.refId);
    if (hero) {
      Store.updateCharacter((ch) => { Roller.applyDamage(ch, v, { armor: cb.armor }); }, { id: cb.refId });
      const updated = Store.getCharacter(cb.refId);
      cb.health = updated.state.health;
      showToast(`${cb.name} takes ${after} damage.`);
    }
  } else {
    cb.health = Math.max(0, cb.health - after);
    if (cb.health === 0) showToast(`${cb.name} is broken — the GM may declare them knocked out or killed.`, { timeout: 5000 });
  }
  save(combat);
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
  const options = [
    // The hero mirrors the sheet; a second copy would split one Health track in two.
    ...(Store.activeCharacter() && !combat.combatants.some((c) => c.refId === Store.activeCharacter().id)
      ? [{ label: "Your hero", value: "hero" }] : []),
    { label: "Name one myself", hint: "An opponent the book does not list — ordinary stats you can adjust", value: "own" },
    ...NPC_PROFILES.map((p) => ({ label: p.name + (p.minion ? " (minions)" : ""), hint: p.desc, value: `npc:${p.name}`, bot: { armor: guessArmor(p), minion: p.minion ? 1 : 0 } })),
    ...ADVERSARIES.map((a) => ({ label: a.name, hint: a.descriptor, value: `adv:${a.name}`, bot: { armor: guessArmor(a) } })),
    ...CREATURES.map((c) => ({ label: c.name, hint: "Creature", value: `crt:${c.name}` })),
  ];
  const pick = await chooseModal("Add a combatant", options);
  if (!pick) return;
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
    if (profile.minion) count = Number(await promptModal("How many minions in the group?", { title: profile.name, value: "5" })) || 1;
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
        cb.conditions = { ...cb.conditions, [cond.key]: !on };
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
  if (!(await openLifecycle("action", { decided }))) return false;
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
  nextRound: (mount) => { const c = getCombat(); return c ? advanceRound(c, mount) : null; },
  end: (mount, opts) => endFight(mount, opts),
  addOpponent: (mount) => openAddCombatant(mount),
};

async function advanceRound(combat, mount) {
  const burning = combat.combatants.filter((c) => c.health > 0 && conditionFlags(c.conditions).recurringDamage);
  for (const cb of burning) {
    const intensity = Number(await promptModal(`${cb.name} is on fire — what is the Intensity?`, {
      title: "Fire at the start of the round", value: String(cb.fireIntensity || 3),
      hints: ["Roll Intensity dice; every 6 deals 2 damage. Armor does not stop fire."],
    }));
    if (!intensity) continue;
    cb.fireIntensity = intensity;
    // The engine already owns this roll; combat must not re-implement the arithmetic.
    const { roll, damage: dmg } = Roller.fireAttack(intensity);
    cb.health = Math.max(0, cb.health - dmg);
    Journal.record({ kind: "state", text: `${cb.name} burns: ${roll.dice.join(" ")} — ${roll.sixes} six${roll.sixes === 1 ? "" : "es"}, ${dmg} damage.` });
    showToast(`${cb.name} takes ${dmg} fire damage (${roll.sixes} of ${intensity} dice).`, { variant: dmg ? "danger" : "", timeout: 6000 });
  }
  // A missed turn is spent once the round turns over.
  for (const cb of combat.combatants) {
    for (const [key, on] of Object.entries(cb.conditions || {})) {
      if (on && R.findCondition(key)?.effect?.losesTurn) cb.conditions[key] = false;
    }
  }
  combat.round += 1;
  save(drawInitiative(combat));
  renderCombat(mount);
}

async function openWreck(combat, mount) {
  const pick = await chooseModal("Wreck which terrain?", D.ZONE_TERRAIN.map((t) => ({
    label: t.name, hint: `Needs STRENGTH ${t.minStrength} · +${t.bonus} dice`, value: t.name })));
  if (!pick) return;
  const terrain = D.ZONE_TERRAIN.find((t) => t.name === pick);
  const hero = Store.activeCharacter();
  const str = hero ? Derived.effectiveAttributes(hero).strength : 0;
  if (hero && str < terrain.minStrength) {
    showToast(`${pick} needs STRENGTH ${terrain.minStrength}; you have ${str}.`, { variant: "warn" });
    return;
  }
  combat.wreckedZones.push(pick);
  save(combat);
  if (hero) Store.updateCharacter((ch) => { ch.state.scene.wreckedZones.push(pick); });
  showToast(`${pick} wrecked: +${terrain.bonus} dice, the attack reaches an adjacent zone, and you take bad karma at the end of the session.`, { timeout: 6000 });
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

export async function openLifecycle(kind, { decided = false } = {}) {
  const bundle = BUNDLES[kind];
  if (!bundle) return;
  const c = Store.activeCharacter();
  if (!c) { showToast("No active hero.", { variant: "warn" }); return; }

  if (kind === "session") return openSessionEnd(c);

  const preview = el("ul", {}, ...bundle.steps.map((s) => el("li", { text: s })));
  const plainFight = kind === "action" && Settings.soloMode();
  const ok = decided || await modal(plainFight ? {
    title: "End the fight?",
    body: el("div", {}, el("p", { class: "lede", text: "The fight stops here, whoever is still standing. Your hero gets their breath back." }), el("p", { class: "muted small", text: "You can undo this straight after." }),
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
      const heal = Derived.effectiveAttributes(ch).strength;
      const before = ch.state.health;
      ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + heal);
      ch.state.broken = ch.state.health <= 0;
      summaryLines.push(`Health ${before} → ${ch.state.health} (+${ch.state.health - before}).`);
      if (Settings.soloMode()) {
        const hurt = (ch.state.crits || []).filter((x) => !x.healed).map((x) => D.CRITICAL_INJURIES.find((e) => e.roll === x.roll)).filter(Boolean);
        const worst = hurt.sort((a, b) => b.roll - a.roll)[0];
        const got = ch.state.health - before;
        plain = `The fight is over. ${before <= 0 && ch.state.health > 0 ? "Your hero comes round and" : "Your hero"} ${got ? `gets back ${got} Health` : "needs no healing"} (${ch.state.health} of ${Derived.maxHealth(ch)}).`
          + (ch.state.health < Derived.maxHealth(ch) ? (crisisLive?.() ? " To heal the rest: close the crisis first, then play a quiet scene with a few hours' rest, or head home."
            : " To heal the rest: a quiet scene with a few hours' rest, or Head home.") : "")
          + (worst ? ` Injury: ${worst.name.replace(/!/g, "")}. It heals by itself${worst.healing && worst.healing !== "—" ? ` in ${worst.healing.toLowerCase()}` : ""}.` : "");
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
      Store.canUndo() ? el("button", { class: "btn warn", onclick: () => { Store.undo(); showToast("Last lifecycle change undone."); } }, `Undo ${Store.undoLabel()}`) : null));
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
