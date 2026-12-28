// solo.js — Crisis Mode assistant (Ch.9): event checks, response engines, and the four timers.

import { el, clear, uid, clamp, d6, d66, roll2d6, tableLookup, pickOne, putItem, STORAGE_PREFIX } from "./core.js";
import { modal, showToast, promptModal, chooseModal, announce, helpPanel, sfx } from "./ui.js";
import * as S from "../data-solo.js";
import { NPC_PROFILES } from "../data-npcs.js";
import { ADVERSARIES } from "../data-monsters.js";
import { D } from "./rules.js";
import * as R from "./rules.js";
import * as Derived from "./derived.js";
import * as Store from "./store.js";
import * as Journal from "./journal.js";
import { setLearnTab } from "./learn.js";
import { openAttributeGuide, askAttributeScore, openKarma, canRest } from "./sheet.js";
import * as Combat from "./combat.js";
import { ideaChips } from "./plain.js";
import { undoButton } from "./undo.js";

import { icon } from "./icons.js";
import { crisisDial, bomb, road, squad, radar } from "./art.js";

/** append, skipping the null/false children a conditional leaves behind (DOM append prints "null"). */
const put = (node, ...kids) => node.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));

const KEY = `${STORAGE_PREFIX}solo`;

/** Bot readings (play-bots): data-bot="name" plus data-bot-* numbers on an element already shown.
 *  Attributes only — nothing a player sees or does changes. */
function botRead(node, name, data) {
  if (!node) return node;
  node.setAttribute("data-bot", name);
  for (const [k, v] of Object.entries(data || {})) if (v !== undefined && v !== null) node.setAttribute(`data-bot-${k}`, Array.isArray(v) ? v.join(",") : String(v));
  return node;
}

/** Dice arithmetic goes in small print under the plain sentence, never in front of it. */
const fine = (text) => el("p", { class: "muted small fine", text });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const lower = (s) => String(s).toLowerCase();
/** A table line used as a name inside a sentence: no full stop of its own. */
const asName = (s) => String(s || "").trim().replace(/\.$/, "");

function load() {
  try { return { ...defaults(), ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; } catch { return defaults(); }
}
function save(state) {
  putItem(KEY, JSON.stringify(state));
  document.dispatchEvent(new CustomEvent("solo-changed"));
  return state;
}
function defaults() {
  return { crisisLevel: 0, alert: "", crises: [], timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log: [],
    eventChecks: 0, awaitingSocial: false, lastOracle: null, place: null, resolved: 0, alertParts: null,
    showAllLog: false, closed: false };
}

/**
 * The last oracle answer, kept on the tab instead of vanishing with its modal. Location rolls in
 * particular describe the place you are standing in for the rest of the scene, so the answer has
 * to stay legible after the dialog closes.
 */
/** Whose crisis this is: the hero who sounded the alert, even when another is picked right now. */
const ownerOf = (state) => (state.heroId && Store.getCharacter(state.heroId)) || Store.activeCharacter();
/** A session left open by another hero's game ends before this one writes into the journal. */
function endOthersSession(heroId) {
  const s = Journal.openSession();
  if (s?.characterId && heroId && s.characterId !== heroId) Journal.endSession();
}

function setOracle(state, kind, text, detail = "") {
  state.lastOracle = { kind, text, detail, at: Date.now() };
}

/* ---------------------------------------------------------------- sequence of play (SOLO_SETUP.loop) */

// One undo for the whole app (store.js), kept across a reload; the board has no copy of its own.
const snapshot = (state, label) => Store.snapshot(label);
/**
 * Every "remove this" on the board (ignore a crisis, stop a timer, drop an objective or an ally
 * group, stop the encounter) was instant and permanent — one mis-tap lost a timer's progress or an
 * objective's karma. One path: snapshot, apply, and offer Undo in the toast.
 */
function discard(state, mount, message, mutate) {
  snapshot(state, message);
  mutate();
  save(state);
  renderSolo(mount);
  showToast(message, { action: { label: "Undo", onClick: () => undoSolo(mount) } });
}

function undoSolo(mount) {
  if (!Store.undo()) return false;
  showToast("Undone.");
  renderSolo(mount);
  return true;
}

/** Which of the six loop steps the player is on. Guidance only — nothing is ever blocked. */
/**
 * The front door for solo play, rendered on Home so there is ONE thread through a session.
 *
 * The problem this solves: Home showed the group lifecycle stage card ("Start session" ->
 * "Start action scene") to a solo player, while the actual solo spine lived on a separate tab.
 * Two parallel engines with nothing saying which one is the game, and neither opening by telling
 * you what tonight is about. This card is the answer to all three of "how do I start, keep
 * going, and finish" — and it reads the same state the Solo screen does, so they never disagree.
 */
/**
 * Is a sitting in progress? Not just "is a crisis live" — resolving one clears the alert and the
 * timers while still owing a social scene, and the player is very much still mid-session then.
 * Gating on alert-or-timers alone made the session vanish at the exact moment it was won.
 */
export function inSession(state) {
  // Closing is explicit. Inferring it from leftover counters is wrong in both directions:
  // "Stop for tonight" deliberately KEEPS the timers and event checks so the crisis can be
  // resumed, so a closed sitting still carries them and would otherwise read as still open.
  if (state.closed) return false;
  return !!state.alert
    || (state.timers || []).length > 0
    || (state.crises || []).length > 0
    || !!state.awaitingSocial
    || (state.resolved || 0) > 0
    || (state.eventChecks || 0) > 0;
}

/** The crisis level and phase for other screens' dressing (Home's cover price box). */
export function crisisNow() {
  const state = load();
  return { level: state.crisisLevel || 0, phase: phaseFor(state.crisisLevel || 0), live: !!state.alert };
}

export function soloStageCard() {
  const state = load();
  const running = inSession(state);
  const phase = phaseFor(state.crisisLevel);
  // Home's compact bar: where you are and the button into Play. The step card itself — the reason,
  // the tools, the moves — lives only on the Play screen, so the two never read as duplicates.
  const card = el("section", { class: "card next-step play-bar", id: "solo-stage" });

  // The issue number: issues played so far, plus this one if it is not open yet.
  // A sitting that carries on a crisis is still the same issue.
  const paused = !running && unfinished(state);
  const issue = Journal.issueNumber(Journal.openSession()?.id || null, { carryOn: paused });
  if (paused) {
    const what = asName(state.alertParts?.headline || state.alert) || "your hero gets home";
    put(card,
      el("h2", { class: "sr-only", text: `Issue #${issue} — part way through` }),
      el("a", { class: "btn primary big title-play", href: "#/story", "data-bot": "play-issue" }, `Carry on: ${what.length > 44 ? `${what.slice(0, 42)}…` : what}`),
      el("p", { class: "muted small", text: `You stopped part way through issue #${issue}. Everything is saved, and ${state.alert ? "the crisis is still waiting for you" : "only a quiet scene and the way home are left"}.` }),
      el("div", { class: "row-actions" },
        el("button", { class: "btn ghost", onclick: () => Combat.howToPlay() }, "How do I play?")));
    return card;
  }
  if (!running) {
    // Cold, or between sessions. Say what carried over, then offer the one control that starts play.
    const last = lastClosing(state);
    put(card,
      el("h2", { class: "sr-only", text: `Issue #${issue} — ready to play` }),
      el("a", { class: "btn primary big title-play", href: "#/story", "data-bot": "play-issue" }, `Start issue #${issue}`),
      el("p", { class: "muted small", text: last ? `Last time: ${last}` : "The app rolls the dice and throws trouble at you. You say what happens." }),
      state.crisisLevel > 0
        ? el("p", { class: "muted small", text: `Crisis level ${state.crisisLevel} — ${phase.name} — carries into tonight.` })
        : null,
      el("div", { class: "row-actions" },
        Journal.listSessions().length ? null
          : el("button", { class: "btn ghost", onclick: () => { setLearnTab("walkthrough"); location.hash = "#/learn"; } }, "Show me a whole session first"),
        el("button", { class: "btn ghost", onclick: () => Combat.howToPlay() }, "How do I play?")));
    return card;
  }

  // Mid-session, or returning days later. Say where you are and what is owed.
  const step = currentStep(state);
  const live = (state.timers || []).length;
  const headline = state.alertParts?.headline || state.alert;
  put(card,
    el("h2", { class: "sr-only", text: `Issue #${issue} — in play` }),
    el("a", { class: "btn primary big title-play", href: "#/story", "data-bot": "play-issue" }, `Continue issue #${issue}`),
    el("p", { class: "muted small", text: `In play — step ${step + 1} of 6${headline ? ` · ${headline}` : ""} · crisis level ${state.crisisLevel} (${phase.name}) · ${live} timer${live === 1 ? "" : "s"} running` }),
    el("div", { class: "row-actions" },
      // Knowing how to stop matters as much as knowing how to continue.
      el("button", { class: "btn ghost", onclick: () => stopForTonight(load(), document.querySelector("#screen")) }, "Stop for tonight"),
      el("button", { class: "btn ghost", onclick: () => Combat.howToPlay() }, "How do I play?")));
  return card;
}

/** The closing line of the last session, so returning after a week has a foothold. */
function lastClosing(state) {
  // state.log is newest first (logEvent unshifts), so the first match is the latest closing line.
  const entry = (state.log || []).find((e) => /^Session closed:/.test(e.text || ""));
  return entry ? String(entry.text).replace(/^Session closed:\s*/, "") : null;
}

export function currentStep(state) {
  // Step 5 outranks step 1: resolving a crisis clears the alert, and the social scene comes first.
  if (state.awaitingSocial) return 4;      // 5. play a social scene

  // 6. Something has been resolved and nothing is left running or pending: go home.
  //
  // This MUST be tested before the no-alert case. resolveCrisis() increments `resolved` and
  // clears `alert` and `eventChecks` in the same call, so a step 6 gated on a live alert could
  // never be reached by playing — and Head home is the only thing that sets spendUnlocked, which
  // under §3.20 is the whole solo karma economy. Every karma a solo player earned was permanently
  // unspendable. Found by playing; the old check asserted currentStep() against a hand-built
  // state the app can never actually produce.
  if ((state.resolved || 0) > 0
      && !(state.timers || []).length
      && !(state.crises || []).length) return 5;

  if (!state.alert) return 0;              // 1. generate a crisis alert
  if (!state.eventChecks) return 1;        // 2. crisis level 0, begin event checks
  // A danger that has struck leaves no timer running, but play does not go back a step: with no
  // other crisis waiting to be taken on, the hero is still in the middle of this one.
  if (!state.timers.length && state.struck && !(state.crises || []).length) return 3;
  if (!state.timers.length) return 2;      // 3. choose a crisis, start timers
  return 3;                                // 4. make checks, track timers
}

function stepStrip(state) {
  const cur = currentStep(state);
  return el("ol", { class: "solo-steps", "aria-label": "Sequence of play" },
    ...S.SOLO_SETUP.loop.map((text, i) => el("li", {
      class: `solo-step ${i === cur ? "current" : ""} ${i < cur ? "done" : ""}`,
      "aria-current": i === cur ? "step" : null,
    }, el("span", { class: "solo-step-n", "aria-hidden": "true", text: String(i + 1) }), el("span", { class: "solo-step-t", text }))));
}

/** The dot strip shows where you are; the current step's words sit under it at full width. */
function stepNow(state) {
  const cur = currentStep(state);
  return el("p", { class: "solo-current-text", "aria-hidden": "true", text: `${cur + 1}. ${S.SOLO_SETUP.loop[cur]}` });
}

/** The crisis level as a dial: the three Ch.9 phase bands and a needle on the level. */
function crisisGauge(level) {
  return el("span", { class: "crisis-gauge" }, crisisDial(level, `Crisis level ${level} of 10`));
}

/** Oracles live in a drawer: one tap away from anywhere on the tab, never in the way. */
let oracleOpen = false;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && oracleOpen && !document.querySelector(".modal-backdrop")) setOracleOpen(false);
});
function setOracleOpen(open) {
  oracleOpen = open;
  const d = document.querySelector("#solo-oracles");
  const scrim = document.querySelector("#oracle-scrim");
  if (d) {
    d.classList.toggle("open", open);
    d.setAttribute("aria-hidden", open ? "false" : "true");
    d.setAttribute("role", open ? "dialog" : "region");
    if (open) d.setAttribute("aria-modal", "true"); else d.removeAttribute("aria-modal");
  }
  if (scrim) scrim.hidden = !open;
  if (open && d) d.querySelector("button.btn, .chip")?.focus();
}

/**
 * One unmistakable "do this next" per loop step. The step strip shows the whole sequence, but a
 * first-time player needs a single button and a reason, not six numbered lines to interpret.
 * Every entry maps to the same step index as SOLO_SETUP.loop.
 */
const NEXT_STEP = [
  { label: "Generate crisis alert",
    why: "Nothing is happening yet. Roll an alert — the threat tables turn into the emergency your hero answers.",
    run: (state, mount) => generateAlert(state, mount) },
  { label: "Make an event check",
    why: "The crisis level starts at 0. Event checks are the heartbeat: they decide whether the situation escalates, holds, or hands you an opportunity.",
    run: (state, mount) => doEventCheck(state, mount) },
  { label: "Engage a crisis",
    why: "Pick one of the dangers below and start a crisis timer for it. A running timer is what makes the clock tick without a GM.",
    // The step's own button must DO the step. It used to only scroll to the Crises panel, so a
    // first-timer pressed the big yellow button and nothing happened.
    run: (state, mount) => engageFromCard(state, mount) },
  { label: "Say what your hero just did",
    why: "Now play. Decide what your hero does in the fiction, then tell the app. What you did decides the timers: the app rolls the ones it affects, and if it needs one that is not running yet — you moved somewhere enemies could hide, a group joined in, you set a goal — it asks whether to start it.",
    run: (state, mount) => whatHappened(state, mount) },
  { label: "Play a social scene",
    why: "Something resolved. A social scene restores Resolve equal to your PRESENCE — take it before the next danger.",
    run: (state, mount) => socialScene(state, mount) },
  { label: "Head home — rest and bank karma",
    why: "No crisis is running and none is waiting. Rest to recover fully, claim the karma your reached objectives paid, then take a new alert when the next one breaks.",
    run: (state, mount) => headHome(state, mount) },
];

/**
 * Loop step 6. Solo karma comes from objective timers rather than the session questions (§3.20),
 * so going home is where it is actually claimed — and it needed a control of its own.
 */
/**
 * End the sitting without finishing the crisis. Everything in flight is deliberately KEPT — the
 * timers, the crisis level, the alert — because the point is to resume, not to reset. Contrast
 * headHome(), which is the in-fiction "we are done, go rest" and does clear the board.
 */
async function stopForTonight(state, mount) {
  if (!(await checkOffscreenAllies(state))) return;
  const live = (state.timers || []).length;
  // Two genuinely different endings share this control, so every line it writes has to know which
  // one happened. The crisis being RESOLVED is not "paused mid-crisis", and saying so put a
  // falsehood in the player's permanent record.
  const won = (state.resolved || 0) > 0 && !state.alert;
  const title = won ? "End the session" : "Stop for tonight";
  const go = await modal({
    title,
    body: el("div", {},
      el("p", { class: "lede", text: won
        ? "The crisis is over. Stop here and start a new one next time."
        : "Everything is saved exactly as it is now. The crisis waits for you, and you carry on next time." }),
      el("p", { class: "muted small", text: won
        ? "Your hero does not rest yet. Head home is the ending that heals them and pays the karma for goals you reached."
        : `Your hero does not rest or heal, because the danger is not dealt with yet.${live ? ` ${plural(live, "danger")} still on the way.` : ""}` })),
    actions: [
      { label: "Keep playing", value: false, variant: "ghost" },
      { label: won ? "End it here" : "Stop here", value: true, variant: "primary" },
    ],
  }).promise;
  if (!go) return;
  const headline = state.alertParts?.headline || state.alert || "a crisis in progress";
  state.closed = true;
  resetAllyChecks(state);
  const line = won
    ? `Session closed: crisis resolved, at level ${state.crisisLevel}.`
    : `Session closed: paused mid-crisis at level ${state.crisisLevel}. Still out there: ${headline}.`;
  logEvent(state, line);
  Journal.record({ kind: "lifecycle", text: won
    ? "Stopped for tonight. The crisis is over."
    : `Stopped for tonight. The crisis is waiting: ${asName(headline)}.`, detail: { fine: `Crisis level ${state.crisisLevel}` } });
  Journal.endSession();
  save(state);
  showToast("Saved. You can close the app.", { variant: "good", timeout: 6000 });
  renderSolo(mount);
}

async function headHome(state, mount) {
  const c = ownerOf(state);
  if (!canRest(c)) return;
  if (!(await checkOffscreenAllies(state))) return;
  const reached = (state.objectives || []).filter((o) => o.status === "reached");
  const owed = reached.reduce((n, o) => n + (o.karma || 0), 0);
  const body = el("div", {},
    el("p", { class: "lede", text: "Your hero goes home and rests: all Health and all Resolve come back. This ends the issue, and it is saved." }),
    reached.length
      ? el("p", { text: `${reached.length} reached goal${reached.length === 1 ? "" : "s"} paying ${owed} karma.` })
      : el("p", { class: "muted small", text: "No goal waiting to be paid. Karma comes from the goals your hero reaches." }),
    el("p", { class: "muted small", text: "Karma: points that make your hero better. You spend them here, between issues." }));
  const go = await modal({ title: "Head home", body,
    actions: [{ label: "Not yet", value: false, variant: "ghost" }, { label: "Rest and recover", value: true, variant: "primary" }] }).promise;
  if (!go) return;
  if (c) {
    Store.updateCharacter((ch) => {
      ch.state.health = Derived.maxHealth(ch);
      ch.state.resolve = Derived.maxResolve(ch);
      ch.state.session.spendUnlocked = true;
    }, { id: c.id });
  }
  if (owed && c) Store.updateCharacter((ch) => { ch.state.karma += owed; }, { id: c.id });
  // Allies outlive a crisis only if the story says so; nobody left behind is not a group any more.
  const friends = liveAllies(state);
  const stay = friends.length ? await chooseModal(`Are ${friends.map((a) => a.name.split(" — ")[0]).join(" and ")} still with your hero next time?`, [
    { label: "No, they go home too", hint: "Not sure? Pick this", value: "no" },
    { label: "Yes, they stay", hint: "They will be there when the next trouble starts", value: "yes" }]) : null;
  state.allies = stay === "yes" ? friends : [];

  // What is left standing is the hook for next time. Gather it BEFORE clearing, or the session
  // closes with no memory and coming back next week starts from a blank screen.
  const resolvedCount = state.resolved || 0;
  const left = (state.crises || []).map((x) => x.parts?.headline || x.text).filter(Boolean);
  const openObjectives = (state.objectives || []).filter((o) => o.status !== "reached")
    .map((o) => o.name).filter(Boolean);
  const recap = [
    resolvedCount ? `${resolvedCount} ${resolvedCount === 1 ? "crisis" : "crises"} dealt with` : "no crisis closed",
    reached.length ? `${reached.length} goal${reached.length === 1 ? "" : "s"} reached (+${owed} karma)` : null,
    state.crisisLevel ? `crisis level ${state.crisisLevel} (${phaseFor(state.crisisLevel).name})` : null,
  ].filter(Boolean).join(" · ");
  const hook = [
    left.length ? `Still out there: ${left.join("; ")}.` : null,
    openObjectives.length ? `Goal not reached yet, so you can carry on with it next time: ${openObjectives.map(asName).join("; ")}.` : null,
    state.crisisLevel >= 4 ? "The next alert starts from that raised crisis level, so it will bite harder." : null,
  ].filter(Boolean).join(" ");

  state.objectives = (state.objectives || []).filter((o) => o.status !== "reached");
  resetAllyChecks(state);
  state.alert = "";
  state.crises = [];
  state.eventChecks = 0;
  state.resolved = 0;
  state.struck = false;
  state.fightOver = false;
  state.alertParts = null;
  state.encounter = null;
  state.place = null;        // the hero has left; the next alert is somewhere else
  state.lastOracle = null;
  state.closed = true;
  // Prefixed so the Home card can find it again and open with "Last time: …".
  logEvent(state, `Session closed: ${recap}.${hook ? ` ${hook}` : ""}`, { boardOnly: true });
  Journal.record({ kind: "lifecycle", text: `Home safe. ${recap.charAt(0).toUpperCase() + recap.slice(1)}.${hook ? ` ${hook}` : ""}` });
  Journal.endSession();
  save(state);

  // Say what the session was, and what is waiting. "Ending well" is the part that makes the next
  // sitting startable; a toast that vanishes is not a record.
  const hero = Store.getCharacter(c?.id) || Store.activeCharacter();
  const canSpend = !!(hero && hero.state.karma > 0);
  const closed = await modal({
    title: "Home safe",
    body: el("div", {},
      el("p", { class: "lede", text: "Saved. You can close the app now, or carry on." }),
      el("p", { text: recap.charAt(0).toUpperCase() + recap.slice(1) + "." }),
      hook ? el("p", { class: "warn", text: hook }) : el("p", { class: "muted small", text: "Nothing is left hanging — the next session starts clean." }),
      el("p", { class: "muted small", text: `Karma: points that make your hero better. ${canSpend ? `You have ${hero.state.karma}. Spend them now, or keep them for later: the hero page has the same button.` : "You have none yet: reach a goal to earn some."}` })),
    actions: canSpend
      ? [{ label: "Later", value: false, variant: "ghost" }, { label: `Spend karma (${hero.state.karma})`, value: "spend", variant: "primary" }]
      : [{ label: "Done", variant: "primary" }],
  }).promise;
  renderSolo(mount);
  if (closed === "spend") openKarma(hero);
}

/** Scroll the relevant panel into view and flash it, for steps whose action lives further down. */
function focusCard(state, mount, id) {
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1400);
}

function nextStepCard(state, mount) {
  const i = currentStep(state);
  const step = NEXT_STEP[i];
  // An encounter waiting for an answer comes first, so the one bright button is the one that goes to it.
  const waiting = i === 3 && state.encounter?.phase && state.encounter.phase !== "moving";
  return el("section", { class: "card next-step", id: "solo-next" },
    el("span", { class: "step-big", "aria-hidden": "true", text: String(i + 1) }),
    el("p", { class: "next-step-eyebrow", text: `Step ${i + 1} of 6 — do this next` }),
    el("h2", { text: step.label }),
    el("p", { class: "next-step-why", text: step.why }),
    el("div", { class: "row-actions" },
      el("button", { class: waiting ? "btn" : "btn primary big", onclick: () => step.run(state, mount) }, step.label),
      // Step 4 is "play the scene", which is exactly where "but what do I roll?" stops people.
      // An encounter mid-sequence is waiting on the player; say so here, where they are looking.
      waiting
        ? el("button", { class: "btn warn", onclick: () => focusCard(state, mount, "solo-encounter") }, "The encounter needs you — go to it") : null,
      i === 3 ? el("button", { class: "btn", onclick: () => openAttributeGuide() }, "Which attribute do I roll?") : null,
      // Starting timers is the player's call at steps 3 and 4; the chart says when.
      i === 2 && state.alert ? el("button", { class: "btn ghost", onclick: () => focusCard(state, mount, "solo-move") }, "When do I start a timer?") : null,
      // How a crisis ends was only a header button; at the step where play happens, offer it here.
      i === 3 && state.alert ? el("button", { class: "btn ghost", title: "When the danger is dealt with in the fiction", onclick: () => resolveCrisis(state, mount) }, "Resolve crisis") : null,
      el("a", { class: "btn ghost", href: "#/learn", onclick: () => setLearnTab("solo") }, "New to solo play? Read the walkthrough")),
    i === 3 ? notRunning(state, mount) : null);
}

/** At step 4, name the timers that are NOT running and when each would be — absence by choice, not oversight. */
function notRunning(state, mount) {
  const rows = [];
  if (!liveAllies(state).length) rows.push(el("li", {},
    el("strong", { text: "Allies: " }), "only if a group is helping you or at risk. ",
    el("button", { class: "btn tiny ghost", onclick: () => addAllies(state, mount) }, "Add a group")));
  if (!state.encounter) rows.push(el("li", {},
    el("strong", { text: "Encounter: " }), "only if enemies may be hiding somewhere you are exploring. ",
    el("button", { class: "btn tiny ghost", onclick: () => startEncounter(state, mount) }, "Start one")));
  if (!rows.length) return null;
  return el("div", { class: "not-running" },
    el("p", { class: "muted small", text: "Not running — and that is fine unless the story says otherwise:" }),
    el("ul", { class: "small" }, ...rows));
}

/**
 * Ch.9: check on off-screen allies at least once per session. Before a sitting closes, any group
 * not rolled since the last close is offered one check (no bonus — nothing specific is happening).
 * Returns false if the player backed out of ending.
 */
async function checkOffscreenAllies(state) {
  const owed = liveAllies(state).filter((a) => !a.checked);
  if (!owed.length) return true;
  const pick = await chooseModal(`Check on ${owed.map((a) => a.name.split(" — ")[0]).join(", ")} first?`, [
    { label: "Roll for them", hint: "Ch.9 checks on allies you left behind at least once per session", value: "roll" },
    { label: "Skip it", value: "skip" },
  ]);
  if (pick === null || pick === undefined) return false;
  if (pick === "skip") return true;
  const lines = owed.map((a) => { const r = rollAlly(state, a, 0, false); return el("p", {}, el("strong", { text: `${a.name.split(" — ")[0]}: ` }), r.text); });
  save(state);
  await modal({ title: "Your allies, while you were away", body: el("div", {}, ...lines),
    actions: [{ label: "Continue", variant: "primary" }] }).promise;
  return true;
}

/** A sitting has closed: every group is owed a fresh check next time. */
function resetAllyChecks(state) { for (const a of state.allies || []) a.checked = false; }

/** Bonus-6 effects: offered wherever a solo roll leaves a spare 6 (one per roll). */
function bonusSixBlock(state, sixes) {
  if (sixes < 2) return null;
  const spare = sixes - 1;
  const wrap = el("details", { class: "bonus-six", open: true },
    el("summary", { text: `${spare} spare 6 on an attribute roll — choose one bonus effect` }));
  for (const b of S.BONUS_SIX_EFFECTS) {
    wrap.append(el("button", { class: "choice", onclick: () => {
      logEvent(state, `Bonus 6 — ${b.name}: ${b.effect}`);
      save(state);
      showToast(`${b.name}: ${b.effect}`, { timeout: 6000 });
    } }, el("span", { class: "choice-label", text: b.name }), el("span", { class: "choice-hint", text: b.effect })));
  }
  return wrap;
}

export function phaseFor(level) {
  return tableLookup(S.CRISIS_LEVEL.phases, level) || S.CRISIS_LEVEL.phases[0];
}

const diceRow = (faces) => el("div", { class: "dice-row" },
  ...faces.map((f) => el("span", { class: `die ${f === 6 ? "six" : f === 1 ? "one" : ""}`, text: String(f) })));

/**
 * Open the journal session for this sitting. Carrying on a crisis after a stop is the SAME issue:
 * the session is marked `continues`, so issue numbers count crises, not sittings.
 */
const unfinished = (state) => !!(state.alert || state.awaitingSocial || state.resolved);
export function openSitting(state = load(), heroId = Store.activeCharacter()?.id || null) {
  endOthersSession(heroId);
  const headline = state.alertParts?.headline || state.alert || "";
  return Journal.startSession(headline ? `${asName(headline)} (continued)` : "", heroId, { continues: unfinished(state) });
}

/** `tag` names the kind of moment (plain.js), `fine` is the dice detail for the small print. */
function logEvent(state, text, { tag = null, fine: small = null, minor = false, boardOnly = false } = {}) {
  // Resuming a paused crisis IS the start of the next sitting. Only an alert used to open a journal
  // session, so after "Stop for tonight" every later beat landed unfiled and the story stage never
  // moved off its cover. The closing line itself is written before the session ends, so it never
  // reopens one.
  // Any move after a close reopens the sitting — even when a journal session is already open (a
  // line written in the story's balloon opens one first); otherwise the board stayed "closed" while
  // play went on, and the story menu stopped offering "Stop for tonight".
  if (!/^Session closed/.test(text)) {
    endOthersSession(Store.activeCharacter()?.id);
    if (!Journal.openSession()) openSitting(state);
    state.closed = false;
  }
  state.log.unshift({ id: uid("log"), at: Date.now(), text: small ? `${text} (${small})` : text, note: "" });
  state.log = state.log.slice(0, 60);
  // The crisis log stays as the at-a-glance view of the current crisis; the journal is the record.
  if (!boardOnly) Journal.record({ kind: "solo", text, characterId: Store.activeCharacter()?.id || null, detail: tag || small ? { tag, fine: small, ...(minor ? { minor: true } : {}) } : null });
  announce(text);
}

const logTime = (at) => {
  try { return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
  catch { return ""; }
};

/**
 * Ch.9 recovery. A solo hero broken by damage or stress still acts, at -1 die, and one broken by
 * stress may make the PRESENCE roll "as if aided by an ally" — the aid being an important memory,
 * so it takes the standard +1 help die (Ch.4). The panel only appears when it applies.
 */
function recoveryCard(state, mount) {
  const c = Store.activeCharacter();
  if (!c) return null;
  const broken = c.state.health <= 0;
  const stressed = c.state.resolve <= 0;
  if (!broken && !stressed) return null;
  const card = el("section", { class: "card", id: "solo-recovery" },
    el("h3", { text: broken && stressed ? "Broken and stressed out" : broken ? "Broken" : "Stressed out" }),
    el("p", { class: "warn", text: S.SOLO_SETUP.recovery[0] }),
    el("p", { class: "muted small", text: S.SOLO_SETUP.recovery[1] }));
  const row = el("div", { class: "row-actions" });
  if (stressed) row.append(el("button", { class: "btn primary", onclick: () => rallyOnMemory(state, mount) }, "Rally on a memory (PRESENCE)"));
  if (broken) row.append(el("a", { class: "btn", href: "#/sheet" }, "Rally or stabilise on the sheet"));
  put(card, row);
  return card;
}

async function rallyOnMemory(state, mount) {
  const c = Store.activeCharacter();
  if (!c) return;
  const memory = await promptModal("What comforts or inspires you in this moment?", {
    title: "Rally on a memory",
    hints: ["Broken by stress, you roll PRESENCE as if an ally were helping — the help is a memory, worth the standard +1 die.",
      "Each 6 restores 1 Resolve. Use the answer to explore your hero's backstory and motivations."],
  });
  if (memory === null) return;
  const pool = Math.max(1, Derived.attributePool(c, "presence") + 1);   // +1 help die (Ch.4)
  const faces = Array.from({ length: pool }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  if (sixes) Store.updateCharacter((ch) => { ch.state.resolve = clamp(ch.state.resolve + sixes, 0, Derived.maxResolve(ch)); }, { id: c.id });
  logEvent(state, `Rallied on a memory${memory ? ` (${memory})` : ""}: +${sixes} Resolve.`);
  save(state);
  modal({ title: "Rally on a memory",
    body: el("div", {},
      memory ? el("p", { class: "lede", text: memory }) : null,
      el("div", { class: "dice-row" }, ...faces.map((f) => el("span", { class: `die ${f === 6 ? "six" : f === 1 ? "one" : ""}`, text: String(f) }))),
      el("p", { class: sixes ? "good" : "bad", text: sixes ? `+${sixes} Resolve.` : "No 6s — the moment passes." }),
      el("p", { class: "muted small", text: `${pool} dice: PRESENCE plus 1 help die for the memory.` })),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/* --------------------------------------------- "what just happened?" — the one control that
   removes the guesswork. Each timer type has a DIFFERENT trigger in Ch.9, and knowing which to
   roll is the hardest part of solo play. So the app asks what the hero did and fires the right
   checks, in the right order, with the right modifiers. */

const MOVES = [
  // The two things a first-timer does most — try something, or start a fight — had no entry, so
  // the list described only what happens AROUND the hero and never what the hero does.
  { key: "risky", label: "I tried something risky",
    when: "Climbing, persuading, hacking, lifting, sneaking — anything that could fail.",
    fires: "whether it works. You pick what your hero is good at",
    steps: ["roll"] },
  { key: "brawl", label: "A fight broke out",
    when: "You attacked someone, or someone came at you.",
    fires: "the fight, turn by turn. You pick the enemy",
    steps: ["combat"], timers: ["ally"] },
  { key: "zone", label: "I moved to a new place",
    when: "Into the next room, street or building.",
    fires: "are enemies near, and is the danger closer",
    steps: ["encounter", "timers"], timers: ["encounter", "crisis"] },
  { key: "search", label: "I searched, waited or worked on something",
    when: "Lingering anywhere for a few minutes or more — searching, picking a lock, treating the wounded.",
    fires: "are enemies near, and is the danger closer (one die more, because it took time)",
    steps: ["encounter", "timers+"], timers: ["encounter", "crisis"] },
  { key: "milestone", label: "I got closer to my goal, or lost ground",
    when: "You learned something, reached somewhere, or lost ground. For or against — both count.",
    fires: "does the goal move, and does anything new happen",
    steps: ["objective", "event"], timers: ["objective"] },
  { key: "allies", label: "My allies faced danger",
    when: "The group fought, held a line, evacuated people, or tried something risky.",
    fires: "how your allies hold up",
    steps: ["ally"], timers: ["ally"] },
  { key: "fight", label: "A fight or a long scene ended",
    when: "Combat is over, or a chase, or anything that ate real time.",
    fires: "is the danger closer (one die more, because it took time), and does anything new happen",
    steps: ["timers+", "event"], timers: ["crisis"] },
  { key: "scene", label: "Time jumped, or the scene changed",
    when: "You travelled, waited hours, or tied off a chunk of the mission.",
    fires: "is the danger closer, and does anything new happen",
    steps: ["timers", "event"], timers: ["crisis"] },
  // The two moves that START a timer. What the hero does decides when a timer begins as much as
  // when one rolls: a new goal is an objective (Ch.9: name it and give it a starting status), and
  // a danger that fires, is stopped or appears is a crisis timer ("once a timer is triggered or
  // stopped, start another").
  { key: "goal", label: "I set my hero a goal",
    when: "You decided what would settle this — rescue them, stop it, find it, get out.",
    fires: "nothing yet. It starts a goal: reaching it earns karma",
    steps: ["startObjective"], timers: [] },
  { key: "danger", label: "A danger went off, was stopped, or a new one appeared",
    when: "A danger struck, you stopped one, or the story showed a new one.",
    fires: "nothing yet. It starts a new danger coming closer",
    steps: ["startCrisis"], timers: [] },
];

const ASK_FIRST = { crisis: "a new danger", objective: "a goal", ally: "friends fighting beside you", encounter: "hidden enemies" };
const timerRunning = (state, kind) => ({
  crisis: state.timers.length > 0,
  objective: state.objectives.some((o) => o.status !== "reached"),
  ally: liveAllies(state).length > 0,
  encounter: !!state.encounter,
}[kind]);
/** What a move needs that is not running — shown on the move, and offered before it rolls. */
const missingFor = (state, move) => (move.timers || []).filter((k) => !timerRunning(state, k));

async function whatHappened(state, mount, preset = null) {
  const pick = preset || await chooseModal("What did your hero just do?", MOVES.map((m) => {
    const missing = missingFor(state, m);
    return { label: m.label, value: m.key,
      hint: `${m.when} The app rolls: ${m.fires}.${missing.length ? ` It asks first about ${missing.map((k) => ASK_FIRST[k]).join(" and ")}.` : ""}` };
  }));
  if (!pick) return;
  const move = MOVES.find((m) => m.key === pick);
  if (move.steps[0] === "startObjective") { await addObjective(state, mount); return; }
  if (move.steps[0] === "startCrisis") { await addTimer(state, mount); return; }
  // Plain sentences first, the dice behind them in small print underneath, and at the foot only the
  // checks that were really rolled.
  const report = el("div", {});
  const small = el("div", { class: "fine-print" });
  const say = (text, cls = "lede") => put(report, el("p", { class: cls, text }));
  const rolledList = [];
  let struck = null;
  let acted = false;
  let allyDamage = 0;

  // These two hand straight over to the screen that does the work, rather than rolling timers.
  if (move.steps[0] === "roll") { openAttributeGuide(); return; }
  if (move.steps[0] === "combat") { if (await offerMissingTimer(state, mount, "ally")) await startFight(load(), mount); return; }
  // A move whose timer is not running asks whether it should be, before rolling anything —
  // this is where what the hero did decides when a timer starts.
  for (const kind of missingFor(state, move)) {
    // Backing out of the question backs out of the move: nothing is rolled.
    if (!(await offerMissingTimer(state, mount, kind))) return;
    Object.assign(state, load());
  }

  if (pick === "fight" || state.fightOver) { state.fightOver = false; save(state); }

  for (const step of move.steps) {
    if (step === "encounter") {
      if (!state.encounter) continue;                       // no exploration scene running
      const r = rollEncounter(state);
      acted = true;
      rolledList.push("hidden enemies");
      say(r.plain);
      if (r.evidence) put(report, el("p", { class: "small", text: r.evidence.text }));
      if (r.behaviour) {
        put(report, el("p", { class: "small", text: `${r.behaviour.name}. ${r.behaviour.effect}` }),
          el("p", { class: "small", text: `${r.threat.name} — ${r.threat.examples}` }),
          el("p", { class: "small", text: "Press OK, then “Deal with what's out there”." }));
      }
      put(small, el("h4", { class: "section", text: "Encounter check" }), diceRow(r.faces), fine(`${plural(r.dice, "enemy die", "enemy dice")}, ${plural(r.sixes, "six", "sixes")} · now ${r.presence.name}`));
    } else if (step === "timers" || step === "timers+") {
      if (!state.timers.length) {
        say("No danger is counting down right now.", "small");
        continue;
      }
      acted = true;
      rolledList.push("the danger's clock");
      state.lastTimerLines = [];
      const pace = step === "timers+" ? 1 : 0;
      const rolled = [...state.timers].map((t) => rollTimer(state, t, pace));
      struck = rolled.find((x) => x.fired) || struck;
      for (const x of rolled) say(x.plain);
      put(small, el("h4", { class: "section", text: `Crisis timers${pace ? " (+1 die — that took time)" : ""}` }),
        ...rolled.map((x) => botRead(el("div", {}, diceRow(x.faces), fine(x.fine)), "timer-roll", x.reading)));
    } else if (step === "objective") {
      if (!state.objectives.length) {
        say("Your hero has no goal yet. Set one: reaching it is how they earn karma.", "small");
        continue;
      }
      const live = state.objectives.filter((o) => o.status !== "reached");
      if (!live.length) { put(report, el("p", { class: "good small", text: "Your goal is already reached. Press “Claim the karma”." })); continue; }
      const which = live.length === 1 ? live[0].id
        : await chooseModal("Which goal moved?", live.map((o) => ({ label: o.name, hint: S.OBJECTIVE_TIMER.ladder.find((l) => l.key === o.status).name, value: o.id })));
      const obj = live.find((o) => o.id === which);
      if (!obj) return;
      const r = rollObjective(state, obj);
      acted = true;
      rolledList.push("your goal");
      say(r.message);
      if (r.net < 0) put(report, ideaChips("setback"));
      put(small, el("h4", { class: "section", text: `Goal (objective): ${asName(obj.name)}` }),
        botRead(el("div", {}, diceRow(r.faces), fine(r.fine)), "objective-roll", r.reading));
    } else if (step === "ally") {
      const live = state.allies.filter((a) => a.status !== "alone");
      if (!live.length) {
        put(report, el("h4", { class: "section", text: "Allies" }),
          el("p", { class: "muted small", text: state.allies.length ? "You are Alone — there is nobody left to roll for." : "No ally group tracked." }));
        continue;
      }
      const which = live.length === 1 ? live[0].id
        : await chooseModal("Which group?", live.map((a) => ({ label: a.name, hint: S.ALLY_TIMER.ladder.find((l) => l.key === a.status).name, value: a.id })));
      const ally = live.find((a) => a.id === which);
      if (!ally) return;
      const bonus = await chooseModal("Does this suit them?", [
        { label: "No bonus", value: 0 },
        { label: "Suited to their role (+2)", value: 2 },
        { label: "Situation strongly favours them (+3)", value: 3 },
      ]);
      if (bonus === null) return;
      const fight = await chooseModal("Were they fighting?", [
        { label: "Not a fight", hint: "Successes are simply progress", value: false },
        { label: "In a fight", hint: "Each 6 becomes 2 damage to enemies", value: true },
      ]);
      if (fight === null) return;
      const r = rollAlly(state, ally, Number(bonus), fight === true);
      allyDamage += r.damage;
      acted = true;
      rolledList.push("your allies");
      say(`${ally.name.split(" — ")[0]}: ${r.text}`);
      put(small, el("h4", { class: "section", text: "Ally check" }), diceRow(r.faces));
    } else if (step === "event") {
      const told = acted;
      // After a move, a check that finds nothing is not the news; the move is (`minor`).
      const r = rollEventCheck(state, { minor: true });
      acted = true;
      rolledList.push("whether anything new happens (event check)");
      // "All quiet" straight under bad news reads as a contradiction: with other news, no news is left out.
      if (r.tag !== "quiet" || !told) say(r.plain);
      put(small, el("h4", { class: "section", text: "Event check" }),
        botRead(fine(`${r.value} on two dice. ${r.entry.text}`), "event-check", r.reading), r.rolls ? fine(r.rolls) : null);
    }
  }

  save(state);
  if (struck) put(report, strikeNote(state), ideaChips("strikes"));
  if (acted) put(small, fine(`The app rolled for: ${rolledList.join(", ")}.`));
  modal({ title: struck ? "The danger strikes!" : pick === "milestone" ? "Your goal" : pick === "fight" ? "While you were fighting" : "Meanwhile…",
    body: el("div", {}, report, acted ? small : null),
    actions: allyDamageActions(allyDamage), beat: true })
    .promise.then((v) => { if (v === "apply") landAllyDamage(allyDamage); });
  renderSolo(mount);
}

/**
 * The card that fronts it. At loop step 4 the next-step card above is already offering this exact
 * control as its primary action, so this one drops to the reference table alone — two big buttons
 * running the same function read as a bug, not as emphasis.
 */
function whatHappenedCard(state, mount) {
  const duplicated = currentStep(state) === 3;
  return el("section", { class: "card", id: "solo-move" },
    el("h3", { text: duplicated ? "When does each timer start, roll and end?" : "What did your hero just do?" }),
    duplicated
      ? el("p", { class: "muted small", text: "What your hero does decides the timers. Report it with the control above: the app rolls the timers that action affects, and offers to start any it needs that is not running. These are the rules it follows." })
      : el("p", { class: "muted small", text: "Each timer has its own trigger, and remembering which is the fiddliest part of solo play. Tell the app what happened and it rolls the right checks, in order, with the right modifiers." }),
    duplicated ? null : el("div", { class: "row-actions" },
      el("button", { class: "btn primary big", onclick: () => whatHappened(state, mount) }, "Something happened — roll it"),
      el("button", { class: "btn", onclick: () => openAttributeGuide() }, "Which attribute do I roll?")),
    duplicated ? null : el("h4", { class: "section", text: "When does each timer start, roll and end?" }),
    timerChart(state, mount));
}

/**
 * The four Ch.9 timers side by side: when to START each one (the player's call), when it ROLLS
 * (the app's job, through the moves), and when it ENDS — with its live status and a start
 * control. Starting is the question players kept asking; rolling was already automated.
 */
function timerChart(state, mount) {
  const openObjectives = state.objectives.filter((o) => o.status !== "reached").length;
  const rows = [
    { key: "crisis", name: "Crisis timer", icon: "clock", running: state.timers.length,
      start: "When you take on a crisis — Engage starts it. When one fires or is stopped, start the next: keep at least one running. Report it as “A danger went off, was stopped, or a new one appeared”.",
      roll: "Time passes: between scenes, on a delay, changing location, lingering, or doing something complex. +1 die for anything lengthy, −1 for anything fast.",
      end: "It reaches Now: the bad thing happens and the crisis level rises by 1. Or you stop it in the story — find the bomb, cut the wire.",
      add: () => addTimer(state, mount), label: "Start a crisis timer" },
    { key: "objective", name: "Objective", icon: "target", running: openObjectives,
      start: "When you take on a crisis: name the goal that would settle it. A more distant goal moves slower but pays more karma. Report it as “I set my hero a goal”.",
      roll: "A milestone — something meaningful happens for or against the goal. Never on a clock.",
      end: "It is reached (the karma is paid when you head home), or it becomes impossible and you drop it.",
      add: () => addObjective(state, mount), label: "Set an objective" },
    { key: "ally", name: "Ally group", icon: "minions", running: liveAllies(state).length,
      start: "When a group — police, a team, bystanders — is helping you or is in danger. One timer per group. Reporting “My allies faced danger” or “A fight broke out” asks if none is tracked.",
      roll: "The group faces a threat or tries something dangerous. Off-screen, at least once a session.",
      end: "Each 1 costs them a step; at You are Alone nobody is left.",
      add: () => addAllies(state, mount), label: "Add an ally group" },
    { key: "encounter", name: "Encounter timer", icon: "map", running: state.encounter ? 1 : 0,
      start: "When you explore a place where enemies may be: All clear with no warning, Confirmed if you know they are here, Closing or Near if they are converging. Reporting “I moved to a new place” or “I searched…” asks if none is running.",
      roll: "Each zone you move into, or a few minutes lingering in one. Ordinary travel needs no timer.",
      end: "Encountered: you face them. Once that is avoided, escaped or resolved, reset it to fit the situation.",
      add: state.encounter ? null : () => startEncounter(state, mount), label: "Start the encounter timer" },
  ];
  return el("div", { class: "timer-chart" }, ...rows.map((r) => el("div", { class: `tc-row ${r.running ? "on" : ""}`, "data-timer": r.key },
    el("div", { class: "tc-head" },
      el("span", { class: "tc-ico", "aria-hidden": "true" }, icon(r.icon, { size: 16 })),
      el("strong", { text: r.name }),
      el("span", { class: `chip ${r.running ? "good" : ""}`, text: r.running ? `Running${r.running > 1 ? ` (${r.running})` : ""}` : "Not running" })),
    el("dl", { class: "tc-facts" },
      el("dt", { text: "Start it" }), el("dd", { text: r.start }),
      el("dt", { text: "It rolls" }), el("dd", { text: r.roll }),
      el("dt", { text: "It ends" }), el("dd", { text: r.end })),
    r.add ? el("button", { class: "btn tiny", onclick: r.add }, r.running ? `${r.label} (another)` : r.label) : null)));
}

/**
 * Solo play's answer to "what now", published to the rest of the app. Home and the Sheet render
 * whichever spine is live, so they can never disagree with the Solo screen again.
 */
export function soloStage() {
  const state = load();
  const i = currentStep(state);
  const step = NEXT_STEP[i];
  const running = state.timers.length + state.objectives.length + state.allies.length + (state.encounter ? 1 : 0);
  const where = !state.alert
    ? "No crisis yet"
    : `In play — step ${i + 1} of 6`;
  const why = !state.alert
    ? "Crisis Mode is on. Generate a crisis alert and the app becomes your Game Master."
    : `${step.why}${running ? ` (${running} timer${running === 1 ? "" : "s"} running)` : ""}`;

  // Ending well: head home once something is resolved, otherwise stop the sitting where it is.
  const end = state.alert
    ? (i === 5
        ? { label: "Head home — rest and bank karma", run: () => { location.hash = "#/story"; setTimeout(() => headHome(load(), document.querySelector("#screen .story-board-solo") || document.querySelector("#screen")), 150); } }
        : { label: "Stop for tonight", run: () => stopForTonight(load(), document.querySelector("#screen")) })
    : null;

  return {
    key: `solo${i}`, title: state.alert ? `${where} — ${step.label}` : "Ready to play solo",
    why, label: step.label, href: "#/story", end,
  };
}

// One spine: the Solo module owns "what now" whenever Crisis Mode is on.
Combat.setStageProvider(() => soloStage());
Combat.setCrisisLive(() => !!load().alert);

/* ---------------------------------------------------------------- render */

/**
 * What the story screen (Play in Crisis Mode) drives. Every action is the same function the board
 * runs — the story only chooses which to offer. `mount` is the board container they re-render.
 */
export const soloActions = {
  state: () => load(),
  step: () => currentStep(load()),
  alert: (mount) => generateAlert(load(), mount),
  eventCheck: (mount) => doEventCheck(load(), mount),
  engage: (mount) => engageFromCard(load(), mount),
  move: (mount, key = null) => whatHappened(load(), mount, key),
  social: (mount) => socialScene(load(), mount),
  resolve: (mount) => resolveCrisis(load(), mount),
  home: (mount) => headHome(load(), mount),
  stop: (mount) => stopForTonight(load(), mount),
  goal: (mount) => addObjective(load(), mount, { guided: true }),
  openSitting: (heroId) => openSitting(load(), heroId),
  /** Something is still in the middle: a crisis on the board, or a hero who has not got home yet. */
  unfinished: () => unfinished(load()),
  /** A hero's story ends here: the fight and the sitting close, and the crisis waits for whoever is next. */
  farewell: (hero) => {
    const name = hero.identity.heroName || "Your hero";
    Store.snapshot(`${name}'s last issue`);
    if (Store.getCombat()?.combatants?.some((x) => x.refId === hero.id)) Store.clearCombat();
    const st = load();
    logEvent(st, `Session closed: ${name} died.`, { boardOnly: true });
    st.closed = true;
    save(st);
    Journal.record({ kind: "lifecycle", characterId: hero.id, text: `${name}'s story ends here.`, detail: { tag: "died" } });
    Journal.endSession();
  },
  resume: () => { const st = load(); st.closed = false; save(st); },
  oracle: (mount) => askBinary(load(), mount),
  claim: (mount) => { const st = load(); const o = st.objectives.find((x) => x.status === "reached"); return o ? completeObjective(st, o, mount) : null; },
  encounterWaiting: () => { const e = load().encounter; return !!(e && e.phase && e.phase !== "moving"); },
  inSession: () => inSession(load()),
  /** A crisis on the board that this hero did not start here: another hero's, or from before a wipe. */
  leftover: (hero) => {
    const st = load();
    if (!hero || !(unfinished(st) || st.timers.length)) return false;
    if (st.heroId) return st.heroId !== hero.id;
    if (!st.alert) return false;
    // Saved before the board recorded its hero: leftover if this hero has never played a session.
    return !Journal.listSessions().some((x) => x.characterId === hero.id);
  },
  /** This hero takes the crisis on as their own. */
  adopt: (hero) => { endOthersSession(hero?.id); const st = load(); st.heroId = hero?.id || null; save(st); },
  /** Clear the crisis board (timers, crises, level) — one Undo brings it back. Journal untouched. */
  startFresh: () => {
    const me = Store.activeCharacter()?.id;
    Store.snapshot("Start a fresh crisis");
    localStorage.removeItem(KEY);
    endOthersSession(me);
    // A fight this hero is not in belongs to the trouble being thrown away.
    const fight = Store.getCombat();
    if (fight?.active && !fight.combatants.some((x) => x.refId === me)) Store.clearCombat();
    document.dispatchEvent(new CustomEvent("solo-changed"));
    showToast("The board is clear. Sound the alert when you're ready.", { variant: "good", timeout: 7000,
      action: { label: "Undo", onClick: () => { Store.undo(); document.dispatchEvent(new CustomEvent("solo-changed")); } } });
  },
};

export function renderSolo(mount) {
  const state = load();
  clear(mount);
  const phase = phaseFor(state.crisisLevel);
  document.body.dataset.crisis = state.alert ? phase.key : "";

  const step = currentStep(state);
  // The step card above owns the one highlighted action; the header repeats the loop's
  // controls as tools, so it never offers a second primary for the same step.
  const primary = () => "btn";

  // Two zones. Above the line: what to do next, and nothing that competes with it. Below: the
  // board and the tools — used when the step card sends you there or the story calls for one.
  mount.append(nextStepCard(state, mount));
  const recovery = recoveryCard(state, mount);
  if (recovery) mount.append(recovery);
  // The Oracles button sits in the divider, in the page's flow: as a floating button it covered
  // whatever was at the foot of the screen — on a phone, the step card's own button.
  mount.append(el("div", { class: "zone-divider span", role: "separator" },
    el("h2", { text: "The board and tools" }),
    el("p", { class: "muted small", text: "Use these when the step above sends you here, or when the story calls for one. The Oracles button answers questions and describes places." }),
    el("button", { class: "oracle-fab", type: "button", "aria-haspopup": "dialog", "aria-controls": "solo-oracles",
      onclick: () => setOracleOpen(!oracleOpen) }, icon("oracle", { size: 20 }), "Oracles")));
  if (state.alert) mount.append(whatHappenedCard(state, mount));

  mount.append(el("section", { class: "card solo-header" },
    el("h2", { text: "Crisis Mode" }),
    el("p", { class: "muted small", text: "Solo play without a GM. Keep at least one timer running at all times." }),
    stepStrip(state),
    stepNow(state),
    el("div", { class: "crisis-level" },
      el("span", { class: "crisis-label", text: "Crisis level" }),
      crisisGauge(state.crisisLevel),
      el("button", { class: "icon-btn", "aria-label": "Lower crisis level", onclick: () => { state.crisisLevel = clamp(state.crisisLevel - 1, 0, 10); save(state); renderSolo(mount); } }, "−"),
      el("strong", { class: `crisis-value ${phase.key}`, "aria-live": "polite", text: `${state.crisisLevel} — ${phase.name}` }),
      el("button", { class: "icon-btn", "aria-label": "Raise crisis level", onclick: () => { state.crisisLevel = clamp(state.crisisLevel + 1, 0, 10); save(state); renderSolo(mount); } }, "+")),
    // Sequence-critical actions only, in loop order. The oracles have their own card.
    el("div", { class: "row-actions" },
      el("button", { class: primary(0), onclick: () => generateAlert(state, mount) }, state.alert ? "New crisis alert" : "Generate crisis alert"),
      el("button", { class: primary(1), onclick: () => doEventCheck(state, mount) }, "Event check"),
      // Loop step 5 is "AFTER resolving an event, threat or objective, play a social scene" —
      // so resolving comes first in the row, as it does in the fiction.
      // At loop step 4 the step card already offers Resolve crisis — one control, not two.
      state.alert && step !== 3 ? el("button", { class: "btn warn", onclick: () => resolveCrisis(state, mount) }, "Resolve crisis") : null,
      el("button", { class: primary(4), onclick: () => socialScene(state, mount) }, "Social scene"),
      // Stopping for the night is not the same as finishing a crisis. Head home was only offered
      // at loop step 6 — resolved AND nothing left running — so a player who simply had to stop
      // mid-crisis was given no ending at all. Real sittings end in the middle of things.
      inSession(state)
        ? el("button", { class: "btn ghost", onclick: () => stopForTonight(state, mount) },
            (state.resolved || 0) > 0 && !state.alert ? "End the session" : "Stop for tonight")
        : null,
      undoButton()),
    el("div", { class: "movement-modes" },
      el("span", { class: "crisis-label", text: "Moving" }),
      el("div", { class: "chiprow" }, ...S.MOVEMENT_MODES.map((m) => el("button", {
        class: `chip selectable ${state.mode === m.key ? "selected" : ""}`, title: m.desc, "data-bot": "movement-mode", "data-bot-mode": m.key,
        onclick: () => { state.mode = m.key; save(state); renderSolo(mount); },
      }, m.name)))),
    el("p", { class: "muted small", text: "Movement mode shifts both the crisis timer and the encounter timer." }),
    state.alert ? el("div", { class: "alert-box" }, crisisBody({ text: state.alert, parts: state.alertParts })) : null,
    state.alert ? el("p", { class: "muted small", text: S.SOLO_SETUP.alertNote }) : null));

  mount.append(crisesCard(state, mount));
  mount.append(allTimersCard(state, mount));
  mount.append(oraclesCard(state, mount));
  mount.append(el("div", { class: "drawer-scrim", id: "oracle-scrim", hidden: !oracleOpen, onclick: () => setOracleOpen(false) }));
  mount.append(referenceCard(state, mount));
  mount.append(logCard(state, mount));
  dressHeads(mount);
}

/** An icon beside each group heading, so the timers and oracles read at a glance. */
const HEAD_ICONS = {
  "Crisis timers": "clock", Allies: "minions", Objectives: "target", "Encounter timer": "sensory",
  "Answer a question": "question", "Find out what happens": "hazard", "Describe a place": "map",
};
function dressHeads(mount) {
  for (const h of mount.querySelectorAll(".group-head")) {
    const name = HEAD_ICONS[h.textContent.trim()];
    if (name && !h.querySelector(".ico")) h.prepend(icon(name, { size: 20 }));
  }
}

/**
 * The crisis log is the session's record, so it has to be editable: a rolled result rarely says
 * what it MEANT in the fiction. Every entry can be rewritten, annotated or removed, and the whole
 * log cleared — with a one-step undo on the destructive paths.
 */
/** The crisis log covers this crisis; the journal is the whole campaign's record. */
const journalLink = () => el("p", { class: "cite" }, el("a", { class: "rules-link", href: "#/journal" }, "The whole campaign is in the journal →"));

function logCard(state, mount) {
  const shown = state.showAllLog ? state.log : state.log.slice(0, 12);
  const card = el("section", { class: "card", id: "solo-log" },
    el("h3", { text: `Crisis log (${state.log.length})` }),
    helpPanel([
      "Everything that has happened this crisis, newest first — alerts, checks, timer results, oracle answers and karma.",
      "Add a note to any entry to record what the roll actually meant in the fiction. Edit an entry to reword it, or remove one you rolled by mistake.",
      "Use it to reconstruct the story afterwards, or to remind yourself what a timer was counting down to.",
    ]));

  if (!state.log.length) {
    put(card, el("p", { class: "muted small", text: "Nothing logged yet. Every roll you make on this tab lands here." }));
    put(card, journalLink());
    return card;
  }

  const list = el("ul", { class: "log-list" });
  for (const entry of shown) {
    const id = entry.id || String(entry.at);
    list.append(el("li", { class: "log-entry" },
      el("div", { class: "log-main" },
        el("span", { class: "log-time", text: logTime(entry.at) }),
        el("p", { class: "log-text", text: entry.text }),
        entry.note ? el("p", { class: "log-note", text: entry.note }) : null),
      el("div", { class: "chosen-actions" },
        el("button", { class: "btn tiny", onclick: () => noteEntry(state, id, mount) }, entry.note ? "Edit note" : "Note"),
        el("button", { class: "btn tiny ghost", onclick: () => editEntry(state, id, mount) }, "Edit"),
        el("button", { class: "btn tiny ghost", onclick: () => removeEntry(state, id, mount) }, "Remove"))));
  }
  put(card, list);
  put(card, journalLink());

  const row = el("div", { class: "row-actions" });
  if (state.log.length > 12) {
    row.append(el("button", { class: "btn ghost", onclick: () => { state.showAllLog = !state.showAllLog; save(state); renderSolo(mount); } },
      state.showAllLog ? "Show the latest 12" : `Show all ${state.log.length}`));
  }
  row.append(el("button", { class: "btn", onclick: () => addLogNote(state, mount) }, "Add an entry"));
  row.append(el("button", { class: "btn danger", onclick: () => clearLog(state, mount) }, "Clear the log"));
  put(card, row);
  return card;
}

const findEntry = (state, id) => state.log.find((l) => (l.id || String(l.at)) === id);

async function editEntry(state, id, mount) {
  const entry = findEntry(state, id);
  if (!entry) return;
  const text = await promptModal("What happened?", { title: "Edit entry", value: entry.text, multiline: true,
    hints: ["Reword a rolled result into what it actually meant, or fix a typo. The dice are already spent — this is the record, not the roll."] });
  if (text === null) return;
  if (!text.trim()) { showToast("An entry needs some text. Use Remove to delete it.", { variant: "warn" }); return; }
  entry.text = text.trim();
  save(state);
  renderSolo(mount);
}

async function noteEntry(state, id, mount) {
  const entry = findEntry(state, id);
  if (!entry) return;
  const note = await promptModal("Your note", { title: "Note on this roll", value: entry.note || "", multiline: true,
    hints: ["What did this result mean in the fiction? Who was it? What did you decide?",
      "Leave it blank to remove the note."] });
  if (note === null) return;
  entry.note = note.trim();
  save(state);
  renderSolo(mount);
}

async function removeEntry(state, id, mount) {
  const entry = findEntry(state, id);
  if (!entry) return;
  snapshot(state, "Remove log entry");
  state.log = state.log.filter((l) => (l.id || String(l.at)) !== id);
  save(state);
  showToast("Entry removed.", { action: { label: "Undo", onClick: () => undoSolo(mount) } });
  renderSolo(mount);
}

async function addLogNote(state, mount) {
  const text = await promptModal("What happened?", { title: "Add an entry", multiline: true,
    hints: ["For anything the app did not roll — a decision you made, a scene you played out, something you want to remember."] });
  if (!text || !text.trim()) return;
  logEvent(state, text.trim());
  save(state);
  renderSolo(mount);
}

async function clearLog(state, mount) {
  const ok = await modal({ title: "Clear the log",
    body: el("div", {},
      el("p", { text: `This deletes all ${count(state.log.length, "entry", "entries")}, including your notes.` }),
      el("p", { class: "muted small", text: "Timers, crises, objectives and your hero are untouched. You can undo it once." })),
    actions: [{ label: "Cancel", value: false, variant: "ghost" }, { label: "Clear it", value: true, variant: "danger" }] }).promise;
  if (!ok) return;
  snapshot(state, "Clear the log");
  state.log = [];
  state.showAllLog = false;
  save(state);
  showToast("Crisis log cleared.", { action: { label: "Undo", onClick: () => undoSolo(mount) } });
  renderSolo(mount);
}


/* ---------------------------------------------------------------- timers (all four types) */

/**
 * The rules describe four timer types, not four unrelated trackers: they are the clock that
 * replaces the GM. Keeping them in one card makes "always keep at least one running" checkable
 * at a glance, and shows the crisis timer and the encounter timer sharing a movement mode.
 */
function allTimersCard(state, mount) {
  const running = state.timers.length + state.objectives.length + state.allies.length + (state.encounter ? 1 : 0);
  const card = el("section", { class: "card", id: "solo-timers" },
    el("h3", { text: `Timers (${running} running)` }),
    helpPanel([
      "Timers are the pressure in solo play — they are what a GM would otherwise supply. There are four types and they all advance when time passes in the fiction.",
      "Crisis counts down to something bad. Objective counts up to your goal and pays karma. Ally tracks how a helping group is holding up. Encounter tracks how close the opposition is.",
      "Never let the board go empty: if nothing is running, nothing is pushing the story forward. Start a crisis timer first, then add whichever others fit the scene.",
    ]),
    running === 0
      ? el("p", { class: "warn small", text: "Nothing is running. Engage a crisis, or start a timer below." })
      : null);
  // Loop step 3's own order: "a crisis timer, plus any ally, objective or encounter timers".
  put(card, timersCard(state, mount));
  put(card, alliesCard(state, mount));
  put(card, objectivesCard(state, mount));
  put(card, encounterCard(state, mount));
  return card;
}

/* ---------------------------------------------------------------- oracles */

/**
 * Everything that answers a question a GM would normally answer, including the location engines —
 * which previously sat in a reference block with no stated trigger.
 */
function oraclesCard(state, mount) {
  const card = el("section", { class: `card drawer ${oracleOpen ? "open" : ""}`, id: "solo-oracles", role: oracleOpen ? "dialog" : "region", "aria-modal": oracleOpen ? "true" : null, "aria-label": "Ask the oracles", "aria-hidden": oracleOpen ? "false" : "true" },
    el("button", { class: "icon-btn drawer-close", "aria-label": "Close the oracles", onclick: () => setOracleOpen(false) }, icon("close", { size: 20 })),
    el("h3", { text: "Ask the oracles" }),
    helpPanel([
      "Use these whenever you would otherwise have asked the GM something.",
      "Yes / no answers a closed question. Complex answer gives a directive and a subject to interpret when the question is open-ended.",
      "Crisis event is the book's jolt: if you are ever unsure what happens next, raise the crisis level by 1 and roll one. Opportunity is its counterpart — a positive turn or a helpful asset. Keep opportunities rare.",
      "Describe a place is the location engines: roll one when you arrive somewhere and need to know what it is actually like — a district, a stretch of terrain, a facility interior, the volume of space you just dropped into. The Atmosphere engine is mixed into the others automatically to colour the result.",
    ]));

  // The answer stays on the tab: a modal you have dismissed is no use half a scene later.
  put(card, state.lastOracle
    ? el("div", { class: "oracle-answer" },
      el("span", { class: "oracle-kind", text: state.lastOracle.kind }),
      el("p", { class: "lede", text: state.lastOracle.text }),
      state.lastOracle.detail ? el("p", { class: "muted small", text: state.lastOracle.detail }) : null,
      el("button", { class: "btn tiny ghost", onclick: () => { state.lastOracle = null; save(state); renderSolo(mount); } }, "Clear"))
    : el("p", { class: "muted small", text: "No answer yet. Roll an oracle and the result stays here for the rest of the scene." }));

  const group = (title, note, ...kids) => {
    const g = el("div", { class: "oracle-group" }, el("h4", { class: "group-head", text: title }));
    if (note) g.append(el("p", { class: "muted small", text: note }));
    g.append(...kids.filter(Boolean));
    return g;
  };

  put(card, group("Answer a question", "For anything you would have asked the GM outright.",
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => askBinary(state, mount) }, "Ask yes / no"),
      el("button", { class: "btn", onclick: () => askComplex(state, mount) }, "Complex answer"))));

  put(card, group("Find out what happens", "When you do not know what the situation does next.",
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => joltCrisisEvent(state, mount) }, "Crisis event"),
      el("button", { class: "btn", onclick: () => rollOpportunityEvent(state, mount) }, "Opportunity")),
    el("p", { class: "muted small", text: "A crisis event raises the crisis level by 1 and adds a new danger to Crises. An opportunity costs nothing and may count as a milestone for an objective check." })));

  const row = el("div", { class: "chiprow" });
  for (const key of Object.keys(S.LOCATION_ENGINES)) {
    row.append(el("button", { class: "chip", onclick: () => describePlace(state, mount, key) },
      S.LOCATION_ENGINES[key].name.replace(" Engine", "")));
  }
  put(card, group("Describe a place", "Roll the engine matching the scale you need.", row));
  return card;
}

/** Roll a location engine, blending in Atmosphere the way the chapter intends. */
function describePlace(state, mount, key) {
  const engine = S.LOCATION_ENGINES[key];
  const res = R.rollNamedTable(engine);
  const atmosphere = key === "atmosphere" ? null : R.rollNamedTable(S.LOCATION_ENGINES.atmosphere);
  const text = atmosphere ? `${atmosphere.entry.text} ${res.entry.text}` : res.entry.text;
  logEvent(state, `${engine.name}: ${text}`);
  // A location roll is not a passing answer — it is where the scene is happening. It stays on the
  // Encounter panel, next to the button that rolled it, until the hero moves somewhere else.
  state.place = { engine: engine.name, text, at: Date.now() };
  setOracle(state, engine.name, text, atmosphere
    ? `D66 ${res.value}, with Atmosphere ${atmosphere.value} rolled alongside so the place has a mood as well as a shape.`
    : `D66 ${res.value}.`);
  save(state);
  modal({ title: engine.name,
    body: el("div", {},
      el("p", { class: "lede big", text }),
      el("p", { class: "muted small", text: engine.note }),
      atmosphere ? el("p", { class: "muted small", text: "The first half is the Atmosphere engine, rolled alongside so the place has a mood as well as a shape." }) : null),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- loop step 3: choosing a crisis */

/**
 * Crises are the things you can engage. The alert seeds the first; every event check that fires
 * adds more. Loop step 3 is "choose a crisis and start a crisis timer" — engaging one turns it
 * into a running timer, which is what the rest of the loop tracks.
 */
/**
 * A crisis is four separate facts, not one run-on sentence: what kind of thing it is, what is
 * actually happening, where, and what makes it worse. They are stored apart so the card can lay
 * them out; `text` stays as the flat one-liner for the log and for timer names.
 */
function addCrisis(state, text, source, parts = null) {
  state.crises = state.crises || [];
  state.crises.push({ id: uid("crisis"), text, source, parts, at: Date.now() });
  return state.crises[state.crises.length - 1];
}

/** Lay a crisis out: kind above, the event itself as the lede, then where and the complication. */
function crisisBody(c) {
  const p = c.parts;
  if (!p) return el("p", { class: "small", text: c.text });
  return el("div", { class: "crisis-body" },
    p.kind ? el("span", { class: "crisis-kind", text: p.kind }) : null,
    el("p", { class: "crisis-head", text: p.headline }),
    p.where ? el("p", { class: "crisis-where", text: p.where }) : null,
    p.complication ? el("p", { class: "crisis-comp" },
      el("strong", { text: "Complication " }), p.complication) : null);
}

function crisesCard(state, mount) {
  const card = el("section", { class: "card", id: "solo-crises" }, el("h3", { text: `Crises (${(state.crises || []).length})` }));
  put(card, helpPanel([
    "Every danger you could engage right now. The crisis alert seeds the first one; each event check that fires adds another.",
    "Step 3 of the loop is choosing one. Engage a crisis to turn it into a running crisis timer — the timer counts down to it happening.",
    "You do not have to take them in order. Ignoring a crisis is a legitimate choice; it stays on the list until you engage or drop it.",
  ]));
  if (!(state.crises || []).length) {
    put(card, el("p", { class: "muted small", text: state.alert
      ? "Nothing pending. Make an event check to turn up a new crisis, or start a timer directly."
      : "Generate a crisis alert to seed the first crisis." }));
    return card;
  }
  for (const c of state.crises) {
    put(card, el("div", { class: "timer crisis" },
      el("div", { class: "crisis-main" },
        el("span", { class: "crisis-source", text: c.source === "alert" ? "From the alert" : "From an event check" }),
        crisisBody(c)),
      el("div", { class: "chosen-actions" },
        el("button", { class: "btn tiny", onclick: () => engageCrisis(state, c, mount) }, "Engage"),
        el("button", { class: "btn tiny ghost", onclick: () => discard(state, mount, "Crisis ignored.", () => {
          state.crises = state.crises.filter((x) => x.id !== c.id);
          logEvent(state, `Crisis ignored: ${c.text}`);
        }) }, "Ignore"))));
  }
  return card;
}

/** Step 3 from the next-step card: one crisis engages directly, several ask which. */
async function engageFromCard(state, mount) {
  const crises = state.crises || [];
  // Nothing waiting to be taken on: scrolling to an empty list looked like a dead button. Find out
  // what comes next instead.
  if (!crises.length) { doEventCheck(state, mount); return; }
  let pick = crises[0];
  if (crises.length > 1) {
    const id = await chooseModal("Which crisis do you take on?", crises.map((c) => ({
      label: c.parts?.headline || c.text, hint: [c.parts?.kind, c.parts?.where].filter(Boolean).join(" · "), value: c.id, icon: "hazard",
    })));
    pick = crises.find((c) => c.id === id);
    if (!pick) return;
  }
  await engageCrisis(state, pick, mount);
}

async function engageCrisis(state, crisis, mount) {
  const name = crisis.parts?.headline || crisis.text;
  const start = await chooseProximity(state, "How close is the danger?", asName(name));
  if (!start) return;
  const detail = crisis.parts?.complication ? `Complication: ${crisis.parts.complication}` : null;
  state.timers.push({ id: uid("timer"), name, proximity: start, crisisId: crisis.id, detail });
  state.crises = state.crises.filter((x) => x.id !== crisis.id);
  state.struck = false;
  const rungName = S.CRISIS_TIMER.ladder.find((l) => l.key === start)?.name || start;
  logEvent(state, `Your hero takes it on: ${asName(name)}.`, { tag: "engaged", fine: `How close it is (crisis timer): ${rungName}` });
  save(state);
  renderSolo(mount);
  // Objectives are the whole of solo karma (§3.20), and nothing asked for one — a first session
  // could be played start to finish and end with nothing earned. Ask once, at the natural moment.
  if (!(state.objectives || []).length) {
    // One question, not a question about a question; "Not now" declines. Who else is there is asked
    // by the first move that needs to know (offerMissingTimer), not up front.
    await addObjective(state, mount, { guided: true });
  }
}

/** Live ally groups (anyone left to roll for). */
const liveAllies = (state) => (state.allies || []).filter((a) => a.status !== "alone");

/**
 * A move that only matters to a timer that is not running asks one question first, so the player
 * is offered the timer at the moment the fiction calls for it. "Stop asking" lasts until the next
 * crisis alert.
 */
/** Returns false when the player backed out: whatever asked must then not go ahead. */
async function offerMissingTimer(state, mount, kind) {
  // Crisis timers and objectives are not optional extras: Ch.9 says keep at least one crisis timer
  // running, and objectives are the only solo karma. So they are offered plainly, with no "stop
  // asking" — declining just carries on.
  if (kind === "crisis" || kind === "objective") {
    if (timerRunning(state, kind)) return true;
    const crisis = kind === "crisis";
    const pick = await chooseModal(crisis ? "Nothing dangerous is on its way. Start a new danger?" : "Your hero has no goal yet. Set one?", [
      { label: crisis ? "Yes — start a new danger" : "Yes — set a goal",
        hint: crisis ? "The rules say to always keep one on its way" : "Reaching it is how your hero earns karma", value: "yes" },
      { label: "Not now", hint: "Carry on without one", value: "no" },
    ]);
    if (!pick) return false;
    if (pick === "yes") await (crisis ? addTimer(state, mount) : addObjective(state, mount));
    return true;
  }
  const isAlly = kind === "ally";
  if (isAlly ? (liveAllies(state).length || state.skipAllyPrompt) : (state.encounter || state.skipEncounterPrompt)) return true;
  const pick = await chooseModal(isAlly ? "Is a group fighting or in danger alongside you?" : "Could enemies be around here that you haven't found yet?", [
    { label: isAlly ? "Yes — add the group" : "Yes — enemies could be hiding here",
      hint: isAlly ? "Their own dice show how they hold up" : "The app checks for them each time you move or wait", value: "yes" },
    { label: "No", hint: isAlly ? "Just me. Not sure? Pick this" : "Not sure? Pick this", value: "no" },
    { label: "No — stop asking this crisis", value: "never" },
  ]);
  if (!pick) return false;
  if (pick === "never") { state[isAlly ? "skipAllyPrompt" : "skipEncounterPrompt"] = true; save(state); }
  if (pick === "yes") await (isAlly ? addAllies(state, mount) : startEncounter(state, mount));
  return true;
}

/* ---------------------------------------------------------------- loop steps 5 & 6 */

/** Step 5: social scene. Restores Resolve equal to PRESENCE (Ch.4 recovery table). */
async function socialScene(state, mount) {
  const hero = Store.activeCharacter();
  if (!canRest(hero)) return;
  const span = await chooseModal("How long is the scene?", [
    { label: "A brief scene", hint: "Some Resolve comes back (as much as your PRESENCE). Resolve is your hero's staying power", value: "brief" },
    { label: "Combined with a few hours' rest", hint: "All Resolve and all Health come back", value: "long" },
  ]);
  if (!span) return;
  let restored = 0;
  let healed = 0;
  if (hero) {
    Store.updateCharacter((ch) => {
      const before = ch.state.resolve;
      ch.state.resolve = span === "long" ? Derived.maxResolve(ch)
        : clamp(ch.state.resolve + Derived.effectiveAttributes(ch).presence, 0, Derived.maxResolve(ch));
      restored = ch.state.resolve - before;
      if (span === "long") {
        const h = ch.state.health;
        ch.state.health = Derived.maxHealth(ch);
        ch.state.broken = false;
        healed = ch.state.health - h;
      }
    }, { id: hero.id });
  }
  state.awaitingSocial = false;
  const back = [healed ? `${healed} Health` : null, restored ? `${restored} Resolve` : null].filter(Boolean).join(" and ");
  logEvent(state, back ? `A quiet moment. Your hero gets back ${back}.` : "A quiet moment. Your hero was already rested.", { tag: "social" });
  save(state);
  const hook = el("p", { class: "lede" });
  modal({ title: "A quiet scene", beat: true,
    body: el("div", {},
      hero ? el("p", { class: "good", text: back ? `Your hero gets back ${back}.` : "Your hero is already fully rested." })
        : el("p", { class: "warn small", text: "No active hero — no Resolve restored." }),
      el("p", { text: "Now a short, quiet scene: who is your hero with, and what do they talk about? Imagine it, tap a line, or write your own in the story after Done." }),
      ideaChips("social", { lead: "Tap one to use it:" }),
      el("details", {}, el("summary", { text: "More about these scenes" }), ...S.SOLO_SETUP.socialScenes.map((t) => el("p", { class: "small", text: t }))),
      el("button", { class: "btn ghost", onclick: () => {
        const r = R.rollNamedTable(D.GM_TABLES.socialHooks);
        hook.textContent = r.entry.text;
        logEvent(state, r.entry.text, { tag: "social", fine: `Social hook, rolled ${r.value}` });
        save(state);
      } }, "Give me an idea for the scene"),
      hook),
    actions: [{ label: "Done", variant: "primary" }] });
  renderSolo(mount);
}

/** Step 6: close the crisis out. Confirmation summary + one-step undo. */
async function resolveCrisis(state, mount) {
  const owed = (state.objectives || []).filter((o) => o.status === "reached");
  const goal = owed.length ? null : (state.objectives || []).find((o) => o.status !== "reached");
  const dropped = (state.crises || []).length;
  const ok = await modal({ title: "Close the crisis?",
    body: el("div", {},
      el("p", { class: "lede", text: "Is the danger dealt with in your story? Then close it. A quiet scene comes next, then home." }),
      owed.length ? el("p", { class: "good", text: "You reached a goal: its karma is paid when you head home." })
        : goal ? el("p", { class: "warn", text: `Your goal is not reached yet (${asName(goal.name)}). It pays karma only if you reach it first, so pick “Not yet” to keep going for it.` }) : null,
      dropped ? el("p", { class: "muted small", text: `This also drops ${plural(dropped, "other danger")} you did not take on.` }) : null),
    actions: [{ label: "Not yet", value: false, variant: "ghost" }, { label: "Close the crisis", value: true, variant: "primary" }] }).promise;
  if (!ok) return;
  snapshot(state, "Resolve crisis");
  state.resolved = (state.resolved || 0) + 1;
  state.alert = "";
  // The structured parts go with it: Home's "in play" card reads the headline from alertParts,
  // so leaving them behind showed a resolved crisis as the one still running.
  state.alertParts = null;
  state.crises = [];
  state.timers = [];
  state.encounter = null;
  state.crisisLevel = 0;
  state.eventChecks = 0;
  state.struck = false;
  state.fightOver = false;
  state.awaitingSocial = true;
  logEvent(state, "The danger is dealt with. The crisis is over.", { tag: "closedCrisis" });
  save(state);
  showToast("The crisis is over. Next: a quiet scene to recover.", { variant: "good", timeout: 8000,
    action: { label: "Undo", onClick: () => undoSolo(mount) } });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- crisis & opportunity engines */

/**
 * Crisis Event Engine (Ch.9): D66 for the focus, 2D6 + the current crisis level for the detail.
 * The level is read after the event check has applied its own increase, so an escalating crisis
 * pushes the detail into the harsher bands.
 */
export function rollCrisisEvent(state) {
  const focusRoll = d66();
  const row = S.CRISIS_EVENT_ENGINE.entries.find((e) => e.roll === focusRoll) || S.CRISIS_EVENT_ENGINE.entries[0];
  const detailRoll = roll2d6() + (state.crisisLevel || 0);
  let i = S.CRISIS_EVENT_ENGINE.bands.findIndex((b) => detailRoll <= b.max);
  if (i < 0) i = S.CRISIS_EVENT_ENGINE.bands.length - 1;
  return {
    focusRoll, detailRoll, focus: row.focus, detail: row.details[i],
    band: S.CRISIS_EVENT_ENGINE.bands[i], text: `${row.focus}: ${row.details[i]}`,
  };
}

export function rollOpportunity() {
  const value = d66();
  const entry = tableLookup(S.OPPORTUNITY_ENGINE.entries, value) || S.OPPORTUNITY_ENGINE.entries[0];
  return { value, text: entry.text };
}

/** "If you are ever unsure what happens next": +1 crisis level and roll a crisis event (Ch.9). */
function joltCrisisEvent(state, mount) {
  state.crisisLevel = clamp(state.crisisLevel + 1, 0, 10);
  const ev = rollCrisisEvent(state);
  addCrisis(state, ev.text, "event", { kind: ev.focus, headline: ev.detail });
  logEvent(state, `A new problem: ${ev.detail}`, { tag: "worse", fine: `Crisis event (${ev.focus}), rolled ${ev.focusRoll} and ${ev.detailRoll}` });
  setOracle(state, "Crisis event", ev.text,
    `Rolled on the book's list: ${ev.focusRoll} for what it is about, ${ev.detailRoll} for how bad. Crisis level is now ${state.crisisLevel}. Added to Crises.`);
  save(state);
  const evBody = el("div", {},
      el("p", { class: "lede big", text: ev.detail }),
      el("p", { class: "muted small", text: `Rolled on the book's list: ${ev.focusRoll} for what it is about, ${ev.detailRoll} for how bad. Crisis level is now ${state.crisisLevel}.` }),
      el("p", { class: "muted small", text: S.CRISIS_EVENT_ENGINE.note }),
      el("p", { class: "small", text: "Added to Crises — engage it there to start a timer." }));
  sfx(evBody, "BOOM!", "krak");
  modal({ title: `Crisis event — ${ev.focus}`, body: evBody,
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/**
 * The Opportunity Event Engine, on demand. The event check reaches it on 11-12, but the chapter
 * also calls for one whenever a FATE response points at a positive turn — so it needs its own
 * control rather than existing only as a rare side effect.
 */
function rollOpportunityEvent(state, mount) {
  const opp = rollOpportunity();
  logEvent(state, `Some luck: ${opp.text}`, { tag: "lucky", fine: `Opportunity, rolled ${opp.value}` });
  setOracle(state, "Opportunity", opp.text,
    `D66 ${opp.value}. Keep these rare; one may count as a milestone that triggers an objective check.`);
  save(state);
  modal({ title: "Opportunity",
    body: el("div", {},
      el("p", { class: "lede big", text: opp.text }),
      el("p", { class: "muted small", text: `D66 ${opp.value}. A positive twist or a helpful asset — the counterweight to a crisis event.` }),
      el("p", { class: "small", text: "This may count as a milestone: if it moves an objective along, roll that objective's progress." })),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- FATE tools */

export function rollEventCheck(state, { minor = false } = {}) {
  state.eventChecks = (state.eventChecks || 0) + 1;
  const levelBefore = state.crisisLevel || 0;
  const crisesBefore = (state.crises || []).length;
  const value = roll2d6();
  const entry = tableLookup(S.EVENT_CHECK.entries, value);
  let extra = "";
  let rolls = "";
  // What happened, said plainly; the numbers go in the small print.
  let plain = "All quiet: nothing new happens.";
  let tag = "quiet";
  if (value === 2) {
    state.crisisLevel = clamp(state.crisisLevel + 2, 0, 10);
    const a = rollCrisisEvent(state), b = rollCrisisEvent(state);
    addCrisis(state, a.text, "event", { kind: a.focus, headline: a.detail });
    addCrisis(state, b.text, "event", { kind: b.focus, headline: b.detail });
    extra = `${a.text} / ${b.text}`;
    plain = `Two new problems! ${a.detail} And: ${b.detail}`;
    tag = "worse";
    rolls = `Rolled on the book's list: ${a.focusRoll} and ${b.focusRoll} for what they are about, ${a.detailRoll} and ${b.detailRoll} for how bad.`;
  } else if (value <= 4) {
    state.crisisLevel = clamp(state.crisisLevel + 1, 0, 10);
    const one = rollCrisisEvent(state);
    addCrisis(state, one.text, "event", { kind: one.focus, headline: one.detail });
    extra = one.text;
    plain = `A new problem: ${one.detail}`;
    tag = "worse";
    rolls = `Rolled on the book's list: ${one.focusRoll} for what it is about, ${one.detailRoll} for how bad.`;
  } else if (value >= 11) {
    const opp = rollOpportunity();
    extra = `Opportunity: ${opp.text}`;
    plain = `Some luck: ${opp.text}`;
    tag = "lucky";
    rolls = `Opportunity D66 ${opp.value}. These should stay rare, and may count as a milestone for an objective check.`;
  }
  logEvent(state, plain, { tag, minor: minor && tag === "quiet", fine: `Event check: rolled ${value}. ${entry.text}${rolls ? ` ${rolls}` : ""}` });
  setOracle(state, `Event check ${value}`, extra || entry.text, rolls || entry.text);
  const reading = { value, levelbefore: levelBefore, levelafter: state.crisisLevel, events: (state.crises || []).length - crisesBefore, opportunity: value >= 11 ? 1 : 0 };
  return { value, entry, extra, rolls, reading, plain, tag };
}

function doEventCheck(state, mount) {
  const r = rollEventCheck(state);
  save(state);
  const waiting = (state.crises || []).length && !(state.timers || []).length;
  const meaning = r.value <= 4 ? `Things are getting worse: the crisis level is now ${state.crisisLevel} of 10.`
    : r.value >= 11 ? "Something good for once. Use it in your story however you like."
      : waiting ? "The trouble is no worse. Now your hero steps in."
        : state.struck ? "Nothing else is coming. Keep playing, or close the crisis if the danger is dealt with." : "Carry on with what your hero is doing.";
  const checkBody = el("div", {}, el("p", { class: "lede", text: r.plain }), el("p", { text: meaning }),
    r.tag === "quiet" ? null : ideaChips(r.tag),
    botRead(fine(`Event check: ${r.value} on two dice. ${r.entry.text}`), "event-check", r.reading), r.rolls ? fine(r.rolls) : null);
  if (r.value <= 4) sfx(checkBody, "BOOM!", "krak");
  modal({ title: r.value <= 4 ? "It gets worse" : r.value >= 11 ? "Good news" : "All quiet", beat: true,
    body: checkBody,
    // With nothing engaged yet, the next step is choosing a crisis: offer it here.
    actions: waiting
      ? [{ label: "Later", value: false, variant: "ghost" }, { label: "Take on a crisis", value: true, variant: "primary" }]
      : [{ label: "OK", variant: "primary" }] })
    .promise.then((go) => { if (go === true) engageFromCard(load(), mount); });
  renderSolo(mount);
}

/** The flat one-liner: for the log, for timer names, and for old saves without parts. */
function flattenCrisis(p) {
  return [p.kind ? `${p.kind}:` : null, p.headline, p.where ? `(${p.where})` : null,
    p.complication ? `Complication: ${p.complication}` : null].filter(Boolean).join(" ");
}

function complexPhrase() {
  const dir = S.COMPLEX_ENGINE.directives[d66()];
  const sub = S.COMPLEX_ENGINE.subjects[d66()];
  return `${dir} ${sub}`;
}

/** The Binary Response Engine as a plain roll, so other procedures can consult it. */
function binaryRoll(odds = "even") {
  let value;
  if (odds === "even") value = d6();
  else { const a = d6(), b = d6(); value = odds === "yes" ? Math.max(a, b) : Math.min(a, b); }
  return { value, entry: tableLookup(S.BINARY_ENGINE.entries, value) };
}

async function askBinary(state, mount) {
  const question = await promptModal("Ask anything you would like to know about the story. The dice answer yes or no.", { title: "Yes / no question", placeholder: "Is anyone still inside?" });
  if (question === null) return;
  const odds = await chooseModal("How likely is a yes?", [
    { label: "Even odds", value: "even" },
    { label: "Yes is likely", value: "yes" },
    { label: "No is likely", value: "no" },
  ]);
  if (!odds) return;
  const { value, entry } = binaryRoll(odds);
  logEvent(state, `${question || "Yes or no?"} ${entry.text}`, { tag: "oracle", fine: `The app rolled ${value} for a yes / no answer` });
  setOracle(state, "Yes / no", `${question} — ${entry.text}`, `D6 ${value}${odds === "even" ? "" : `, ${odds === "yes" ? "keeping the highest of 2D6" : "keeping the lowest of 2D6"}`}.`);
  save(state);
  modal({ title: entry.text,
    body: el("div", {}, el("p", { class: "muted", text: question }),
      el("p", { class: "lede", text: entry.text }),
      /strong/i.test(entry.text) ? el("p", { class: "muted small", text: "A strong result is unequivocal — you also discover or realise something more." }) : null),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

async function askComplex(state, mount) {
  const question = await promptModal("What are you asking?", { title: "Complex question" });
  if (question === null) return;
  const dirRoll = d66(), subRoll = d66();
  const dir = S.COMPLEX_ENGINE.directives[dirRoll];
  const sub = S.COMPLEX_ENGINE.subjects[subRoll];
  logEvent(state, `${question || "What happens?"} The answer: ${dir} ${sub}.`, { tag: "oracle", fine: `Complex answer, rolled ${dirRoll} and ${subRoll}` });
  setOracle(state, "Complex answer", `${question} — ${dir} ${sub}`, `Directive ${dirRoll} · Subject ${subRoll}.`);
  save(state);
  modal({ title: "Complex Response Engine",
    body: el("div", {},
      el("p", { class: "muted", text: question }),
      el("p", { class: "lede big", text: `${dir} ${sub}` }),
      el("p", { class: "muted small", text: `Directive ${dirRoll} · Subject ${subRoll}. Take it literally, interpret it, or roll again.` })),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

async function generateAlert(state, mount) {
  const hero = Store.activeCharacter();
  const rankKey = hero?.identity?.rank || "global";
  const sources = S.SOLO_SETUP.alertsByRank[rankKey] || S.SOLO_SETUP.alertsByRank.global;
  // A first-timer has no basis for this choice, so each option says what kind of trouble it rolls
  // and "Pick for me" is offered first. The list itself is the rank's own (SOLO_SETUP.alertsByRank).
  const SOURCE_HINT = [
    [/criminal/i, "Street-level crime: a robbery, a gang, a crime lord's scheme"],
    [/city/i, "Trouble in the city: an accident, a disaster, something gone wrong"],
    [/global/i, "A threat to the whole world: alien, supernatural, natural, technological"],
    [/cosmic/i, "Beyond the Earth: an answer from the Complex Response Engine"],
  ];
  const hintFor = (s) => (SOURCE_HINT.find(([re]) => re.test(s)) || [null, ""])[1];
  let pick = await chooseModal("Where does the alert come from?", [
    { label: "Pick for me", hint: "Not sure? Pick this: the dice choose", value: "__any", icon: "die" },
    ...sources.map((s) => ({ label: s, hint: hintFor(s), value: s }))]);
  if (pick === "__any") pick = pickOne(sources);
  if (!pick) return;
  let parts;
  if (/criminal/i.test(pick)) {
    const crime = R.rollNamedTable(D.GM_TABLES.crime);
    const comp = R.rollNamedTable(D.GM_TABLES.crimeComplications);
    parts = { kind: "Criminal activity", headline: crime.entry.text, complication: comp.entry.text };
  } else if (/city/i.test(pick)) {
    const cat = R.rollNamedTable(D.GM_TABLES.catalyst);
    const inc = R.rollNamedTable(D.GM_TABLES.incidents);
    const loc = R.rollNamedTable(D.GM_TABLES.cityLocations);
    const comp = R.rollNamedTable(D.GM_TABLES.incidentComplications);
    parts = { kind: cat.entry.text, headline: inc.entry.text, where: loc.entry.text, complication: comp.entry.text };
  } else if (/global/i.test(pick)) {
    const cat = R.rollNamedTable(D.GM_TABLES.globalCategory);
    // Shared resolver: the exact-key lookup here sent every Extra-dimensional roll to the
    // Criminal table, the same mismatch the GM screen had.
    const table = R.globalDangerTable(cat.entry.text);
    const danger = R.rollNamedTable(table);
    const comp = R.rollNamedTable(D.GM_TABLES.globalComplications);
    parts = { kind: `${cat.entry.text} danger`, headline: danger.entry.text, complication: comp.entry.text };
  } else {
    parts = { kind: "Cosmic peril", headline: complexPhrase(), complication: R.rollNamedTable(D.GM_TABLES.globalComplications).entry.text };
  }
  const text = flattenCrisis(parts);
  state.alert = text;
  state.alertParts = parts;
  state.crisisLevel = 0;
  state.eventChecks = 0;
  state.struck = false;
  state.fightOver = false;
  state.awaitingSocial = false;
  state.crises = [];
  state.skipAllyPrompt = false;
  state.skipEncounterPrompt = false;
  // A new hero's trouble is not the last one's: goals and friends stay with the hero who had them.
  const me = Store.activeCharacter()?.id || null;
  if (state.heroId && state.heroId !== me) { state.objectives = []; state.allies = []; state.timers = []; state.resolved = 0; }
  state.place = null;
  state.lastOracle = null;
  endOthersSession(me);
  addCrisis(state, text, "alert", parts);
  // An alert IS the start of a sitting, so the journal opens a session here — before the alert is
  // logged, so the alert itself is the session's first entry rather than an unfiled line before it.
  Journal.startSession(state.alertParts?.headline || text, Store.activeCharacter()?.id || null);
  // The board is one per app, not one per hero: record whose crisis this is, so another hero (or a
  // fresh start) is told it was left over rather than handed it as if they had rolled it.
  state.heroId = Store.activeCharacter()?.id || null;
  logEvent(state, [asName(parts.headline) + ".", parts.where ? `Where: ${asName(parts.where)}.` : null, parts.complication ? `To make it harder: ${parts.complication}` : null].filter(Boolean).join(" "), { tag: "alert", fine: `Crisis alert — ${parts.kind}` });
  state.closed = false;
  save(state);
  renderSolo(mount);
  modal({ title: "Crisis alert", beat: true,
    body: el("div", {},
      crisisBody({ parts }),
      el("p", { text: "This is tonight's trouble. Next, see whether it gets any worse before your hero gets there." }),
      el("details", {}, el("summary", { text: "Want to know more about the place?" }),
        el("p", { class: "muted small", text: "Optional. Tap one and the app describes it." }),
        el("div", { class: "chiprow" }, ...Object.keys(S.LOCATION_ENGINES).map((k) =>
          el("button", { class: "chip", onclick: () => describePlace(state, mount, k) },
            S.LOCATION_ENGINES[k].name.replace(" Engine", "")))),
        el("p", { class: "muted small", text: S.SOLO_SETUP.alertNote }))),
    // The next step is the event check; hand it over rather than describe it.
    actions: [{ label: "Later", value: false, variant: "ghost" }, { label: "Make the event check", value: true, variant: "primary" }] })
    .promise.then((go) => { if (go) doEventCheck(load(), mount); });
}

/* ---------------------------------------------------------------- reading a timer at a glance */

/**
 * One shape for every timer row. A bare status name ("Imminent", "Overwhelmed") tells you nothing
 * about which way is bad or how much road is left, so each row shows a ladder of pips, the dice it
 * rolls right now, and one plain sentence saying what happens next.
 */
function timerRow({ name, ladder, index, diceLabel, meaning, tone, note, actions, art = null }) {
  const steps = ladder.length - 1;                       // the last rung is the outcome, not a step
  const left = steps - index;
  const pips = el("span", { class: `pips ${tone}`, "aria-hidden": "true" });
  ladder.forEach((_, i) => pips.append(el("span", { class: `pip ${i <= index ? "on" : ""} ${i === ladder.length - 1 ? "end" : ""}` })));
  return el("div", { class: `timer ${tone}` },
    art ? el("span", { class: "timer-art", "aria-hidden": "true" }, art)
      : el("span", { class: "clock", "aria-hidden": "true", style: `--p:${steps ? Math.round((100 * index) / steps) : 100};--seg:${Math.max(1, steps)}` }),
    el("div", { class: "timer-main" },
      el("strong", { class: "timer-name", text: name }),
      el("div", { class: "timer-track" }, pips,
        el("span", { class: "timer-status", text: `${ladder[index].name}${diceLabel ? ` · ${diceLabel}` : ""}` })),
      el("p", { class: "timer-meaning", text: meaning }),
      note ? el("p", { class: "muted small", text: note }) : null),
    el("div", { class: "chosen-actions" }, ...actions.filter(Boolean)));
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* ---------------------------------------------------------------- crisis timers */

function timersCard(state, mount) {
  const card = el("div", { class: "timer-group" }, el("h4", { class: "group-head", text: "Crisis timers" }),
    helpPanel(["A crisis timer counts down to something bad happening. Check it whenever time passes in the fiction.", "Each 6 rolled moves it closer. When it reaches 'now' the event fires, the crisis level rises by 1, and the timer is removed.", "Keep at least one running at all times — that is what drives solo play forward without a GM."]),
    el("p", { class: "trigger", text: "The danger, coming closer. The big cards in the story roll this for you whenever time passes: between scenes, on a delay, changing location, or lingering somewhere. Check rolls it by hand." }),
    el("p", { class: "muted small", text: S.CRISIS_TIMER.sourceGap ? "Proximity labels follow the surrounding rules text; the supplied table was partly truncated." : "" }));
  for (const t of state.timers) {
    const ladder = S.CRISIS_TIMER.ladder;
    const idx = Math.max(0, ladder.findIndex((l) => l.key === t.proximity));
    const left = ladder.length - 1 - idx;
    put(card, timerRow({
      name: t.name,
      ladder, index: idx, tone: left <= 1 ? "t-hot" : left <= 2 ? "t-warm" : "t-cool",
      art: bomb(left, ladder.length - 1),
      diceLabel: `roll ${count(ladder[idx].dice, "die", "dice")}`,
      meaning: left === 0
        ? "It is happening now. Deal with the consequences, then start another timer."
        : `${count(left, "step")} from happening. Every 6 you roll moves it one step closer.`,
      note: t.detail || null,
      actions: [
        el("button", { class: "btn tiny", onclick: () => checkTimer(state, t, mount) }, "Check"),
        el("button", { class: "btn tiny ghost", onclick: () => discard(state, mount, "Timer stopped.", () => { state.timers = state.timers.filter((x) => x.id !== t.id); logEvent(state, `Timer stopped: ${t.name}`); }) }, "Danger averted"),
      ],
    }));
  }
  if (!state.timers.length) put(card, el("p", { class: "warn small", text: "No timer running. Always keep at least one." }));
  const mode = S.MOVEMENT_MODES.find((m) => m.key === state.mode) || S.MOVEMENT_MODES[0];
  put(card, el("p", { class: "muted small", text: mode.crisis === 0
    ? "Your hero is moving at a normal pace, so the dice stay as they are."
    : `Moving ${mode.name.toLowerCase()} adds ${mode.crisis > 0 ? "+1 die to" : "-1 die from"} every check here.` }));
  const row = el("div", { class: "row-actions" });
  if (state.timers.length > 1) row.append(el("button", { class: "btn", onclick: () => checkAllTimers(state, mount) }, "Time passes — check every timer"));
  row.append(el("button", { class: "btn", onclick: () => addTimer(state, mount) }, "Start a crisis timer"));
  put(card, row);
  return card;
}

/**
 * "Give the event a proximity using the table. If unsure, roll 2D6 to pick one based on the current
 * crisis phase." Both paths are the book's: choose a rung deliberately, or roll 2D6 and read the
 * column for the phase you are in.
 */
export function rollStartProximity(state) {
  const phase = phaseFor(state.crisisLevel);
  const rows = S.CRISIS_TIMER.startTable[phase.key] || S.CRISIS_TIMER.startTable.low;
  const value = roll2d6();
  const hit = tableLookup(rows, value);
  return { value, phase, key: (hit || rows[rows.length - 1]).key };
}

/** The ladder's own words, with how much time each one means. */
const HOW_LONG = { remote: "Plenty of time", distant: "A long way off", approaching: "On its way", soon: "Here before long", looming: "Two steps away", imminent: "One step away: it can strike next time you roll for it" };

async function chooseProximity(state, title, what = "") {
  // Every rung except "now" — a timer that starts at now has already happened.
  const options = S.CRISIS_TIMER.ladder.slice(0, -1).map((l) => ({
    label: l.name, hint: HOW_LONG[l.key], value: l.key }));
  // A first-timer has no basis for picking a rung, so the roll — the book's own answer to
  // "unsure" — comes first.
  options.unshift({ label: "Pick for me", hint: "Not sure? Pick this: the dice choose", value: "__roll", icon: "die" });
  const pick = await chooseModal(title, options, { note: `${what ? `The danger: ${what}. ` : ""}How long before it strikes?` });
  if (!pick) return null;
  if (pick !== "__roll") return pick;
  const rolled = rollStartProximity(state);
  const rung = S.CRISIS_TIMER.ladder.find((l) => l.key === rolled.key);
  showToast(`The dice say: ${rung.name}. ${HOW_LONG[rung.key]}.`, { variant: "good", timeout: 6000 });
  return rolled.key;
}

/** The book's two suggested seeds for "what does this timer trigger?". */
function timerSeed(state) {
  const ev = rollCrisisEvent({ crisisLevel: 10 });    // rightmost column, as the chapter advises
  return Math.random() < 0.5 ? complexPhrase() : ev.text;
}

async function addTimer(state, mount) {
  let name = await promptModal("What bad thing is on its way? Leave it blank to find out when it happens.", {
    title: "A new danger",
    hints: [
      "If you have nothing in mind, leave it blank: your hero just feels that something is coming.",
    ],
    suggest: { label: "Stuck? Suggest one", fn: () => timerSeed(state) },
  });
  if (name === null) return;
  if (!name.trim()) name = `Bad thing happens (${complexPhrase()})`;
  const start = await chooseProximity(state, "How close is the danger?", asName(name));
  if (!start) return;
  state.timers.push({ id: uid("timer"), name, proximity: start });
  state.struck = false;
  logEvent(state, `A new danger is on its way: ${asName(name)}.`, { tag: "clockCloser", fine: `How close it is (crisis timer): ${S.CRISIS_TIMER.ladder.find((l) => l.key === start)?.name || start}` });
  save(state);
  renderSolo(mount);
}

/** How long the thing that just happened took: the chapter's +1 / -1 threat die (Ch.9). */
async function askDuration(title = "How long did that take?") {
  return chooseModal(title, [
    { label: "As long as expected", hint: "No modifier", value: 0 },
    { label: "A lengthy scene or action", hint: "+1 threat die on every timer", value: 1 },
    { label: "Faster than normal", hint: "-1 threat die (minimum 1)", value: -1 },
  ]);
}

/** "Repeat this check for each active timer" — time passes for all of them at once. */
async function checkAllTimers(state, mount) {
  if (!state.timers.length) { showToast("No timer running. Always keep at least one.", { variant: "warn" }); return; }
  const pace = await askDuration();
  if (pace === null) return;
  for (const t of [...state.timers]) rollTimer(state, t, Number(pace));
  save(state);
  modal({ title: "Time passes",
    body: el("div", {}, ...state.lastTimerLines.map((l) => el("p", { text: l })),
      el("p", { class: "muted small", text: "Each active timer was checked once, as the chapter requires." })),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/** One timer's threat roll. Returns the faces so a single check can also render its dice. */
export function rollTimer(state, timer, pace = 0) {
  const levelBefore = state.crisisLevel || 0;
  const ladder = S.CRISIS_TIMER.ladder;
  const idx = ladder.findIndex((l) => l.key === timer.proximity);
  const rung = ladder[idx];
  const mode = S.MOVEMENT_MODES.find((m) => m.key === state.mode) || S.MOVEMENT_MODES[0];
  const dice = Math.max(1, rung.dice + mode.crisis + pace);
  const faces = Array.from({ length: dice }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const next = Math.min(ladder.length - 1, idx + sixes);
  timer.proximity = ladder[next].key;
  let fired = false;
  const what = asName(timer.name);
  const left = ladder.length - 1 - next;
  if (ladder[next].key === "now") {
    fired = true;
    // With no danger left counting down, play carries on from here rather than going back a step.
    state.struck = true;
    state.crisisLevel = clamp(state.crisisLevel + 1, 0, 10);
    state.timers = state.timers.filter((t) => t.id !== timer.id);
  }
  const away = `${plural(left, "step")} left before it strikes`;
  const plain = fired ? `The danger strikes: ${what}!`
    : sixes ? `The danger is ${sixes === 1 ? "one step" : `${sixes} steps`} closer: ${what}. ${away}.`
      : `The danger is no closer: ${what}. ${away}.`;
  const small = `${plural(dice, "die", "dice")}, ${sixes ? plural(sixes, "six", "sixes") : "no six"} · ${sixes ? `${rung.name} → ${ladder[next].name}` : `still ${rung.name}`}${fired ? ` · crisis level now ${state.crisisLevel}` : ""}`;
  const line = `${plain} (${small})`;
  state.lastTimerLines = (state.lastTimerLines || []).concat(line).slice(-8);
  logEvent(state, plain, { tag: fired ? "strikes" : sixes ? "clockCloser" : "clockStill", fine: small });
  const reading = { from: rung.key, to: ladder[next].key, dice, faces, sixes, pace, mode: mode.key, fired: fired ? 1 : 0,
    levelafter: state.crisisLevel, levelbefore: levelBefore };
  return { faces, sixes, fired, name: ladder[next].name, dice, line, reading, plain, fine: small };
}

/** What the app changed when the danger struck, and what is left for the player to decide. */
function strikeNote(state) {
  return el("p", { text: `You ran out of time, so it has happened. The app only raised the crisis level, to ${state.crisisLevel} of 10: new trouble will be worse. What it did to the people and the place is up to you. It is not the end.` });
}

async function checkTimer(state, timer, mount) {
  const pace = await askDuration();
  if (pace === null) return;
  state.lastTimerLines = [];
  const res = rollTimer(state, timer, Number(pace));
  const { faces, fired } = res;
  save(state);
  modal({ title: fired ? "The danger strikes!" : "Is the danger closer?",
    body: el("div", {},
      el("div", { class: "dice-row" }, ...faces.map((f) => el("span", { class: `die ${f === 6 ? "six" : f === 1 ? "one" : ""}`, text: String(f) }))),
      el("p", { class: "lede", text: res.plain }),
      fired ? strikeNote(state) : null,
      fired ? ideaChips("strikes") : null,
      botRead(fine(res.fine), "timer-roll", res.reading),
      fired ? el("p", { class: "small", text: "Deal with what it does, then start another danger: the rules say to always keep one on its way." }) : null),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- objectives */

function objectivesCard(state, mount) {
  const card = el("div", { class: "timer-group" }, el("h4", { class: "group-head", text: "Objectives" }),
    helpPanel(["What your hero is trying to achieve. Objectives are how you earn karma in solo play, replacing the end-of-session questions.", "Roll Progress to advance along the ladder. 1s cancel 6s, and a net-negative result pushes the objective one step back.", "When it reaches the top of the ladder, claim the karma shown on the row."]),
    el("p", { class: "trigger", text: "Your goals. Roll when a milestone happens: something meaningful for or against the goal. Never just because time passes." }));
  for (const o of state.objectives) {
    const ladder = S.OBJECTIVE_TIMER.ladder;
    const idx = Math.max(0, ladder.findIndex((l) => l.key === o.status));
    const left = ladder.length - 1 - idx;
    const phase = phaseFor(state.crisisLevel);
    const pen = phase.key === "medium" ? -1 : phase.key === "high" ? -2 : 0;
    const dice = Math.max(1, ladder[idx].dice + pen);
    put(card, timerRow({
      name: o.name,
      ladder, index: idx, tone: left === 0 ? "t-done" : "t-good",
      art: road(idx, ladder.length - 1),
      diceLabel: left === 0 ? `worth ${o.karma} karma` : `roll ${count(dice, "die", "dice")}${pen ? ` (${pen} for ${phase.name.toLowerCase()})` : ""}`,
      meaning: left === 0
        ? `Reached. Claim ${count(o.karma, "karma point")} — it pays what the objective was worth when you set it.`
        : `${count(left, "step")} to go, then ${count(o.karma, "karma point")}. Every 6 advances it; every 1 cancels a 6, and more 1s than 6s pushes it back a step.`,
      actions: [
        left === 0
          ? el("button", { class: "btn tiny primary", onclick: () => completeObjective(state, o, mount) }, "Claim karma")
          : el("button", { class: "btn tiny", onclick: () => objectiveCheck(state, o, mount) }, "Progress"),
        el("button", { class: "btn tiny ghost", onclick: () => discard(state, mount, "Objective dropped.", () => { state.objectives = state.objectives.filter((x) => x.id !== o.id); }) }, "Drop"),
      ],
    }));
  }
  put(card, el("p", { class: "muted small", text: S.OBJECTIVE_TIMER.rules[0] }));
  put(card, el("button", { class: "btn", onclick: () => addObjective(state, mount) }, "Set an objective"));
  return card;
}

/**
 * The rules give a principle for writing one (OBJECTIVE_TIMER.rules): name it, give it a starting
 * status, and expect distant objectives to progress slowly and pay more karma. Those lines are
 * surfaced in the dialog, because "what makes a good objective?" was otherwise unanswered.
 */
async function addObjective(state, mount, { guided = false } = {}) {
  const crisisName = asName(state.alertParts?.headline);
  const name = await promptModal("What does your hero want to achieve in this crisis?", {
    title: "Set your hero's goal",
    value: guided && crisisName ? `Stop it: ${crisisName}` : "",
    multiline: guided,
    cancelLabel: "Not now",
    placeholder: "Find out who armed them",
    hints: [
      "Reaching the goal is how your hero earns karma: points that make them better later.",
      "Pick one aim for the whole crisis. If a single roll could settle it, it is too small.",
      "The rules call this an objective. You can change your mind and set another one later.",
    ],
    // The obvious objective is the crisis itself; offer that first, then the engine for ideas.
    suggest: { label: "Stuck? Suggest one", fn: (() => {
      let n = 0;
      const own = [guided ? null : crisisName && `Stop it: ${crisisName}`, "Get everyone out safely", "Find out who is behind this"].filter(Boolean);
      return () => (n < own.length ? own[n++] : complexPhrase());
    })() },
  });
  if (!name) return;
  const DISTANCE = { outOfReach: "Takes longest", farOff: "Takes a long time", manageable: "Not too long. A good first choice", near: "Quick" };
  const status = await chooseModal("How hard is this goal to reach?", S.OBJECTIVE_TIMER.ladder.slice(0, 4).map((l) => ({
    label: l.name, value: l.key,
    // Fewer dice = slower, more karma. A first-timer needs a place to start, so one is marked.
    hint: `${DISTANCE[l.key]} · pays ${l.karma} karma` })), { note: "The further away the goal, the longer it takes and the more karma it pays." });
  if (!status) return;
  const rung = S.OBJECTIVE_TIMER.ladder.find((l) => l.key === status);
  state.objectives.push({ id: uid("obj"), name, status, karma: rung.karma });
  logEvent(state, `Your hero's goal: ${asName(name)}.`, { tag: "goal", fine: `Objective: ${rung.name}, pays ${rung.karma} karma` });
  save(state);
  renderSolo(mount);
  // The story keeps the goal on screen with the button that moves it, so no second box is needed.
  showToast("Goal set. When the story brings your hero closer, press “I got closer to my goal”.", { variant: "good", timeout: 7000 });
}

/** Audit A24: 1s cancel 6s; a net-negative result pushes the objective one step back. */
/** The objective roll on its own, so a composed move can run it without opening a dialog. */
export function rollObjective(state, obj) {
  const ladder = S.OBJECTIVE_TIMER.ladder;
  const idx = ladder.findIndex((l) => l.key === obj.status);
  const rung = ladder[idx];
  const fromKey = obj.status;
  const phase = phaseFor(state.crisisLevel);
  const penalty = phase.key === "medium" ? -1 : phase.key === "high" ? -2 : 0;
  const dice = Math.max(1, rung.dice + penalty);
  const faces = Array.from({ length: dice }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const ones = faces.filter((f) => f === 1).length;
  const net = sixes - ones;
  let message;
  if (net > 0) {
    const next = Math.min(ladder.length - 1, idx + net);
    obj.status = ladder[next].key;
    message = ladder[next].key === "reached" ? "Your hero reached the goal!"
      : `Your hero is ${net === 1 ? "one step" : `${net} steps`} closer to the goal. ${plural(ladder.length - 1 - next, "step")} to go.`;
  } else if (net < 0) {
    const back = Math.max(0, idx - 1);
    obj.status = ladder[back].key;
    message = `Setback: ${idx > 0 ? "the goal is one step further away" : "the goal is as far away as it can be"}. A new problem is in the way: “${complexPhrase()}”. Decide what that means; dealing with it is your next step toward the goal.`;
  } else {
    message = sixes === 0 ? "No 6 this time, so the goal did not move. What got in the way?"
      : sixes === 1 ? "Your 6 was cancelled by a 1, so the goal did not move this time."
        : `Your ${sixes} sixes were cancelled by ${ones} ones, so the goal did not move this time.`;
  }
  const at = ladder.find((l) => l.key === obj.status).name;
  const small = `${plural(dice, "die", "dice")}, ${sixes ? plural(sixes, "six", "sixes") : "no six"}, ${ones ? plural(ones, "one") : "no ones"} (each 1 cancels a 6) · now ${at}${penalty ? ` · ${phase.name}: ${penalty} dice` : ""}`;
  logEvent(state, message, { tag: obj.status === "reached" ? "reached" : net > 0 ? "closer" : net < 0 ? "setback" : "stuck", fine: small });
  const reading = { from: fromKey, to: obj.status, dice, faces, sixes, ones, level: state.crisisLevel };
  return { faces, sixes, ones, net, message, penalty, phase, dice, reading, fine: small };
}

function objectiveCheck(state, obj, mount) {
  const r = rollObjective(state, obj);
  save(state);
  modal({ title: obj.name,
    body: el("div", {},
      diceRow(r.faces),
      el("p", { class: "lede", text: r.message }),
      botRead(fine(r.fine), "objective-roll", r.reading)),
    actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

function completeObjective(state, obj, mount) {
  Store.updateCharacter((ch) => { ch.state.karma += obj.karma; }, { id: ownerOf(state)?.id });
  state.objectives = state.objectives.filter((x) => x.id !== obj.id);
  state.awaitingSocial = true;   // step 5: a completed objective calls for a social scene
  logEvent(state, `Goal reached: ${asName(obj.name)}. Your hero earns ${obj.karma} karma.`, { tag: "reached" });
  save(state);
  showToast(`+${obj.karma} karma: points that make your hero better between issues. Next: a quiet scene.`, { variant: "good" });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- allies */

function alliesCard(state, mount) {
  const card = el("div", { class: "timer-group" }, el("h4", { class: "group-head", text: "Allies" }),
    helpPanel(["A group helping you, tracked as one unit rather than as individual NPCs.", "Check them to see how they hold up: each 6 is a success (2 damage each in a fight), each 1 drops their status one step toward Alone.", "Allies aiding you directly give +2 dice to your own roll."]),
    el("p", { class: "trigger", text: "People helping your hero. Roll when the group faces a threat or tries something dangerous. If they are somewhere else, once every few hours of story time." }));
  for (const a of state.allies) {
    const ladder = S.ALLY_TIMER.ladder;
    const idx = Math.max(0, ladder.findIndex((l) => l.key === a.status));
    const left = ladder.length - 1 - idx;
    const gone = ladder[idx].dice === 0;
    put(card, timerRow({
      name: a.name,
      ladder, index: idx, tone: gone ? "t-gone" : left <= 1 ? "t-hot" : left <= 2 ? "t-warm" : "t-cool",
      art: squad(left, ladder.length - 1),
      diceLabel: gone ? "nobody left" : `roll ${count(ladder[idx].dice, "die", "dice")}`,
      meaning: gone
        ? "There is nobody left to roll for. You finish this alone."
        : `${count(left, "step")} from being wiped out. Every 6 is a win for them (2 damage in a fight); every 1 costs them a step.`,
      note: gone ? null : "They give you +2 dice when they are directly helping with what you are doing.",
      actions: [
        gone ? null : el("button", { class: "btn tiny", onclick: () => allyCheck(state, a, mount, false) }, "Check"),
        gone ? null : el("button", { class: "btn tiny", onclick: () => allyCheck(state, a, mount, true) }, "Fight"),
        el("button", { class: "btn tiny ghost", onclick: () => discard(state, mount, "Ally group dropped.", () => { state.allies = state.allies.filter((x) => x.id !== a.id); }) }, "Drop"),
      ],
    }));
  }
  if (!state.allies.length) put(card, el("p", { class: "muted small", text: "No allies yet, and that is fine. If you want some, add a group: the app can suggest one (police, soldiers, bystanders…)." }));
  put(card, el("button", { class: "btn", onclick: () => addAllies(state, mount) }, "Add an ally group"));
  return card;
}

/**
 * Where an ally group comes from when you have no GM to introduce one: the Ch.6 minion profiles
 * are already groups-as-one-entity, which is exactly what the ally timer tracks. Rolled from the
 * book's own list rather than invented.
 */
function suggestAllyGroup() {
  const groups = NPC_PROFILES.filter((n) => n.minion);
  const pick = pickOne(groups);
  return pick.desc ? `${pick.name} — ${pick.desc}` : pick.name;
}

async function addAllies(state, mount) {
  const name = await promptModal("Who is helping you?", {
    title: "Ally group",
    placeholder: "Police officers holding the cordon",
    hints: [
      "An ally group is one entity, not a list of NPCs — a squad, a crowd, a team, a family. Track a separate timer for each separate group.",
      "The Ch.6 minion profiles are ready-made groups: police officers, soldiers, bystanders, martial artists, gangsters, ninjas. Roll one below if nobody has turned up yet.",
      "You can also ask the oracles: use yes / no to test whether help arrives at all, then the Complex Engine for who they are.",
    ],
    suggest: { label: "Suggest a group (police, soldiers…)", fn: () => suggestAllyGroup() },
  });
  if (!name) return;
  const status = await chooseModal("Starting status", S.ALLY_TIMER.start.map((t) => {
    const [label, hint] = t.split(" — ");
    return { label, hint, value: label.toLowerCase() };
  }));
  if (!status) return;
  state.allies.push({ id: uid("ally"), name, status });
  save(state);
  renderSolo(mount);
  return true;
}

/** Audit A25: each 6 is 2 damage in a fight; each 1 drops the status one step. */
export function rollAlly(state, ally, bonus, inFight) {
  const ladder = S.ALLY_TIMER.ladder;
  const idx = ladder.findIndex((l) => l.key === ally.status);
  const rung = ladder[idx];
  const dice = Math.max(1, rung.dice + Number(bonus));
  const faces = Array.from({ length: dice }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const ones = faces.filter((f) => f === 1).length;
  const next = Math.min(ladder.length - 1, idx + ones);
  ally.status = ladder[next].key;
  ally.checked = true;   // Ch.9: check on allies at least once per session — this counts
  const damage = inFight ? sixes * 2 : 0;
  const text = [
    sixes ? `${sixes} success${sixes === 1 ? "" : "es"}${inFight ? ` — ${damage} damage to enemies` : ""}.` : "No successes.",
    ones ? `${ones} setback(s): now ${ladder[next].name}.` : "",
  ].filter(Boolean).join(" ");
  logEvent(state, `${ally.name.split(" — ")[0]}: ${text}`, { tag: "help", fine: `Ally check: ${plural(dice, "die", "dice")}` });
  return { faces, sixes, ones, damage, text, dice, status: ladder[next].name };
}

/** Living adversaries on the board, if an action scene is running. */
function boardFoes() {
  const combat = Store.getCombat();
  if (!combat?.active) return { combat: null, foes: [] };
  return { combat, foes: combat.combatants.filter((c) => c.side === "adversary" && c.health > 0) };
}

/**
 * An ally group's fight result is damage (each 6 = 2), but it was only ever printed, so it never
 * reached the board the fight was on. Offer it as an action that lands it on a chosen enemy.
 */
function allyDamageActions(damage) {
  const { foes } = boardFoes();
  return damage > 0 && foes.length
    ? [{ label: Combat.IGNORE_HIT, value: false, variant: "ghost" }, { label: `Apply ${damage} damage`, value: "apply", variant: "primary" }]
    : [{ label: "OK", variant: "primary" }];
}

async function landAllyDamage(damage) {
  const { combat, foes } = boardFoes();
  if (!combat || !foes.length || damage <= 0) return;
  const id = foes.length === 1 ? foes[0].id : await chooseModal(`Who takes the allies' ${damage} damage?`,
    foes.map((f) => ({ label: f.name, hint: `Health ${f.health}/${f.maxHealth}${f.armor ? ` · Armor ${f.armor}` : ""}`, value: f.id })));
  const target = combat.combatants.find((c) => c.id === id);
  if (target) Combat.applyAttackDamage(target, damage, combat);
}

async function allyCheck(state, ally, mount, inFight) {
  const rung = S.ALLY_TIMER.ladder.find((l) => l.key === ally.status);
  if (rung.dice === 0) { showToast("You are alone — there is nobody left to roll for.", { variant: "warn" }); return; }
  const bonus = await chooseModal("Does this suit their role?", [
    { label: "No bonus", value: 0 },
    { label: "Suited to their role (+2)", value: 2 },
    { label: "Situation strongly favours them (+3)", value: 3 },
  ]);
  if (bonus === null) return;
  const r = rollAlly(state, ally, Number(bonus), inFight);
  save(state);
  modal({ title: ally.name,
    body: el("div", {},
      diceRow(r.faces),
      el("p", { text: r.text }),
      r.ones ? el("p", { class: "muted small", text: "Casualties can be deaths, injuries, infighting or being stressed out — ask the Binary Engine if unsure." }) : null),
    actions: allyDamageActions(r.damage), beat: true })
    .promise.then((v) => { if (v === "apply") landAllyDamage(r.damage); });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- encounters */

/* ---------------------------------------------------------------- encounters (Ch.9 sequence) */

/**
 * The Encounter Check Sequence, driven rather than printed. `state.encounter.phase` walks the
 * chapter's numbered steps and each phase offers only the controls that step allows:
 *   moving   1-4  choose a mode, check, shift the presence (or use a power to outmaneuver/prepare)
 *   revealed 5-6  behaviour and threat are known
 *   standoff 7-8  spotting resolved: reveal, ambush, back out, hide — or escape
 *   fight    9    draw initiative
 *   reset    10   reset the timer to fit the situation
 *   advance  11   check active crisis timers, then 12: round again
 */
const ENCOUNTER_PHASES = ["moving", "revealed", "standoff", "fight", "reset", "advance"];

/** A two-or-three word name per printed step, so the marker is a position rather than a paragraph. */
const STEP_NAMES = ["choose your mode", "encounter check", "shift the presence", "still moving",
  "who spots whom", "what you are facing", "reveal, hide or slip past", "escape or stand",
  "draw initiative", "reset the timer", "time passes", "on to the next zone"];
const SPOT_POWERS = ["DETECTION", "ENHANCED SENSES", "TELEPATHY"];

function encMode(state) { return S.MOVEMENT_MODES.find((m) => m.key === state.mode) || S.MOVEMENT_MODES[0]; }
function encRung(key) { return S.ENCOUNTER_TIMER.ladder.find((l) => l.key === key) || S.ENCOUNTER_TIMER.ladder[0]; }
function encIndex(key) { return S.ENCOUNTER_TIMER.ladder.findIndex((l) => l.key === key); }

/** Does the hero hold one of the powers that unlock Outmaneuver / Prepare? */
function spotPower(character = Store.activeCharacter()) {
  const names = (character?.powers || []).map((p) => String(p.name).toUpperCase());
  return SPOT_POWERS.find((n) => names.includes(n)) || null;
}

/** The powers option: at least one 6, no more than one 1, and no encounter triggered. */
export function powerOptionAvailable(state) {
  const last = state.encounter?.lastCheck;
  if (!last || state.encounter.presence === "encountered") return null;
  if (!(last.sixes >= 1 && last.ones <= 1)) return null;
  const power = spotPower();
  if (!power) return null;
  const i = encIndex(state.encounter.presence);
  const closing = encIndex("closing");
  const canOutmaneuver = i >= closing;
  const canPrepare = i >= closing && i <= encIndex("near");
  if (!canOutmaneuver && !canPrepare) return null;   // the option exists only from 'closing' on
  return { power, canOutmaneuver, canPrepare };
}

/**
 * How you are moving, offered where you actually choose it. It shifts the encounter check, both
 * INTUITION rolls and the crisis timers at once, so each option spells out its own trade.
 */
/** The full printed procedure, with the step you are on marked. */
function showSequence(state) {
  const i = sequenceIndex(state);
  modal({ title: "Encounter procedure",
    body: el("div", {},
      el("p", { class: "muted small", text: "The chapter's twelve steps. The panel only ever offers the controls the current step allows." }),
      el("ol", { class: "small step-list" }, ...S.ENCOUNTER_SEQUENCE.map((t, n) =>
        el("li", { class: n === i ? "current-step" : "", text: t })))),
    actions: [{ label: "OK", variant: "primary" }] });
}

function movementPicker(state, mount) {
  const wrap = el("div", { class: "mode-picker" },
    el("span", { class: "mode-label", text: "How are you moving?" }));
  const row = el("div", { class: "chiprow" });
  for (const m of S.MOVEMENT_MODES) {
    const bits = [
      m.encounter ? `${m.encounter > 0 ? "+" : ""}${m.encounter} enemy die` : null,
      m.ownIntuition ? `${m.ownIntuition > 0 ? "+" : ""}${m.ownIntuition} your INTUITION` : null,
      m.crisis ? `${m.crisis > 0 ? "+" : ""}${m.crisis} crisis die` : null,
    ].filter(Boolean);
    row.append(el("button", {
      class: `chip selectable ${state.mode === m.key ? "selected" : ""}`, title: m.desc, "data-bot": "movement-mode", "data-bot-mode": m.key,
      onclick: () => { state.mode = m.key; logEvent(state, `Moving ${m.name.replace(" (default)", "").toLowerCase()}.`); save(state); renderSolo(mount); },
    }, el("span", { class: "mode-name", text: m.name.replace(" (default)", "") }),
      el("span", { class: "mode-effect", text: bits.length ? bits.join(" · ") : "no modifiers" })));
  }
  wrap.append(row);
  return wrap;
}


/**
 * The commonest place to get stuck: timers are running, and it is unclear whether an encounter
 * timer belongs in this scene. Ch.9 scopes it to exploring or evading — somewhere a fight could
 * plausibly start and it is uncertain whether you are found. A fixed, known scene never needs one.
 */
async function encounterNeeded(state, mount) {
  const moving = await modal({ title: "Do I need an encounter timer?",
    body: el("div", {},
      el("p", { class: "lede", text: "One question decides it." }),
      el("p", { text: "Is your hero moving through or searching somewhere the opposition could find them — a patrol, a sweep of an unknown building, sneaking past a cordon, an escape?" }),
      el("p", { class: "muted small", text: "If instead you are at a fixed scene you already understand — holding up a collapsing floor, talking someone down, fighting something already in front of you — there is nothing to discover, so no encounter timer. Crisis timers and the objective still run." })),
    actions: [
      { label: "No — fixed, known scene", value: false, variant: "ghost" },
      { label: "Yes — exploring or evading", value: true, variant: "primary" },
    ] }).promise;
  if (moving === null) return;
  if (!moving) {
    showToast("No encounter timer, then. Act toward your objective and use \u201cSay what your hero just did\u201d — it will skip the encounter check.",
      { timeout: 8000 });
    return;
  }
  showToast("Start one below, then check it once per zone you move through or linger in.", { variant: "good", timeout: 6000 });
  await startEncounter(state, mount);
}

function encounterCard(state, mount) {
  const card = el("div", { class: "timer-group", id: "solo-encounter" },
    el("h4", { class: "group-head", text: "Encounter timer" }),
    helpPanel(["Use this when exploring an unknown location or evading enemies — it tracks how close the opposition is getting.",
      "Your movement mode shifts the odds: rushing is faster but noisier, moving cautiously is slower but safer.",
      "The panel walks the chapter's encounter sequence: check, reveal, spot, avoid or escape, fight, reset, advance time.",
      "Searching a zone takes minutes — it rolls INTUITION and prompts a crisis timer check."]),
    el("p", { class: "trigger", text: "Start one only for a tense patrol, search or escape where a fight could break out. Ordinary travel needs no encounter timer. Check it once per zone you move through or linger in." }),
    el("button", { class: "btn tiny ghost", onclick: () => encounterNeeded(state, mount) }, "Do I need one right now?"));
  const sequence = state.encounter ? null : el("details", {},
    el("summary", { text: "Encounter procedure, in order" }),
    el("ol", { class: "small" }, ...S.ENCOUNTER_SEQUENCE.map((t) => el("li", { text: t }))));

  const placeBlock = () => (state.place
    ? el("div", { class: "oracle-answer place" },
      el("span", { class: "oracle-kind", text: `This place · ${state.place.engine}` }),
      el("p", { class: "lede", text: state.place.text }),
      el("button", { class: "btn tiny ghost", onclick: () => { state.place = null; save(state); renderSolo(mount); } }, "Somewhere else"))
    : null);

  if (!state.encounter) {
    put(card, el("p", { class: "muted small", text: "No encounter timer running — nothing is stalking you. Start one when your hero enters somewhere dangerous on foot." }));
    put(card, el("details", { class: "help" }, el("summary", { text: "When does a fight actually start?" }),
      el("p", { class: "small", text: "Three ways, and only three. (1) An encounter timer reaches Encountered and you neither avoid nor escape it — the panel walks you to Draw initiative. (2) You choose to attack something the fiction has already put in front of you — draw initiative from the Action screen. (3) A crisis timer fires into a fight, because that is what you said it would trigger." }),
      el("p", { class: "small", text: "You never roll to see whether combat happens. Combat happens because the encounter sequence delivered an enemy, or because you decided to swing first." })));
    put(card, el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => startEncounter(state, mount) }, "Start encounter timer"),
      el("button", { class: "btn ghost", onclick: () => describePlace(state, mount, "facility") }, "Describe this place")));
    const p0 = placeBlock();
    if (p0) put(card, p0);
    if (sequence) put(card, sequence);
    return card;
  }

  const enc = state.encounter;
  const phase = enc.phase || "moving";
  const rung = encRung(enc.presence);
  const mode = encMode(state);
  const dice = Math.max(1, rung.dice + mode.encounter);
  {
    const ladder = S.ENCOUNTER_TIMER.ladder;
    const idx = Math.max(0, encIndex(enc.presence));
    const left = ladder.length - 1 - idx;
    const pips = el("span", { class: `pips ${left <= 1 ? "t-hot" : left <= 2 ? "t-warm" : "t-cool"}`, "aria-hidden": "true" });
    ladder.forEach((_, i) => pips.append(el("span", { class: `pip ${i <= idx ? "on" : ""} ${i === ladder.length - 1 ? "end" : ""}` })));
    put(card, el("div", { class: "enc-radar" }, el("span", { class: "timer-art", "aria-hidden": "true" }, radar(idx)),
      el("div", { class: "timer-track" }, pips,
        el("span", { class: "timer-status", text: `${rung.name}${rung.dice ? ` · roll ${count(dice, "die", "dice")}` : ""}` }))));
    put(card, el("p", { class: "timer-meaning", text: left === 0
      ? "Something is here. Work through the steps below."
      : `${count(left, "step")} from running into somebody. Every 6 brings them one step closer.` }));
  }
  put(card, movementPicker(state, mount));
  {
    const i = sequenceIndex(state);
    put(card, el("p", { class: "step-marker" },
      el("span", { class: "step-n", text: `Step ${i + 1}/12` }),
      el("span", { class: "step-name", text: STEP_NAMES[i] }),
      el("button", { class: "step-more", onclick: () => showSequence(state) }, "see all 12")));
  }

  const row = el("div", { class: "row-actions steps" });
  let avoidance = null;

  if (phase === "moving") {
    row.append(el("button", { class: "btn", onclick: () => encounterCheck(state, mount) }, "Move / linger — check"));
    row.append(el("button", { class: "btn", onclick: () => searchZone(state, mount) }, "Search this zone"));
    const opt = powerOptionAvailable(state);
    if (opt) {
      if (opt.canOutmaneuver) row.append(el("button", { class: "btn warn", onclick: () => usePowerOption(state, mount, "outmaneuver", opt.power) }, "Outmaneuver"));
      if (opt.canPrepare) row.append(el("button", { class: "btn warn", onclick: () => usePowerOption(state, mount, "prepare", opt.power) }, "Prepare"));
    }
  } else if (phase === "revealed") {
    row.append(el("button", { class: "btn primary", onclick: () => spottingCheck(state, mount) }, "Spotting check"));
    row.append(el("button", { class: "btn", onclick: () => nameTheThreat(state, mount) }, "I know what this is"));
  } else if (phase === "standoff") {
    if (enc.surprised) {
      row.append(el("button", { class: "btn danger", onclick: () => drawForEncounter(state, mount) }, "Draw initiative — you are surprised"));
    } else {
      if (!enc.spotted?.hero) {
        row.append(el("button", { class: "btn", onclick: () => standoffChoice(state, mount, "reveal") }, "Reveal yourself"));
        row.append(el("button", { class: "btn danger", onclick: () => standoffChoice(state, mount, "ambush") }, "Ambush them"));
        row.append(el("button", { class: "btn ghost", onclick: () => standoffChoice(state, mount, "hide") }, "Hide"));
        row.append(el("button", { class: "btn ghost", onclick: () => standoffChoice(state, mount, "backOut") }, "Back out"));
        row.append(el("button", { class: "btn ghost", onclick: () => standoffChoice(state, mount, "sneak") }, "Sneak past"));
        // What each of the three avoidance options actually costs you (Ch.9), beside the buttons.
        avoidance = el("ul", { class: "muted small" }, ...S.AVOIDING_ENCOUNTERS.map((t) => el("li", { text: t })));
      } else {
        row.append(el("button", { class: "btn", onclick: () => escapeEncounter(state, mount) }, "Escape (AGILITY)"));
        row.append(el("button", { class: "btn danger", onclick: () => drawForEncounter(state, mount) }, "Draw initiative"));
      }
    }
  } else if (phase === "fight") {
    row.append(el("button", { class: "btn primary", onclick: () => { enc.phase = "reset"; save(state); renderSolo(mount); } }, "Encounter resolved"));
    row.append(el("a", { class: "btn ghost", href: "#/combat" }, "Go to the action scene"));
  } else if (phase === "reset") {
    row.append(el("button", { class: "btn primary", onclick: () => resetEncounter(state, mount) }, "Reset the encounter timer"));
  } else if (phase === "advance") {
    row.append(el("button", { class: "btn primary", onclick: () => advanceTime(state, mount) }, "Advance time — check crisis timers"));
  }

  put(card, row);
  if (avoidance) put(card, avoidance);
  put(card, el("div", { class: "row-actions minor" },
    el("button", { class: "btn tiny ghost", onclick: () => describePlace(state, mount, "facility") }, "Describe this place"),
    el("button", { class: "btn tiny ghost", onclick: () => discard(state, mount, "Encounter timer stopped.", () => { state.encounter = null; }) }, "Stop the encounter timer")));

  const p = placeBlock();
  if (p) put(card, p);

  if (enc.detail) {
    put(card, el("div", { class: "oracle-answer" },
      el("span", { class: "oracle-kind", text: enc.detail.kind }),
      el("p", { class: "lede", text: enc.detail.text }),
      enc.detail.note ? el("p", { class: "muted small", text: enc.detail.note }) : null));
  }
  return card;
}

/** Which of the twelve printed steps the panel is standing on. */
export function sequenceIndex(state) {
  const enc = state.encounter;
  if (!enc) return 0;
  switch (enc.phase || "moving") {
    case "revealed": return 4;
    case "standoff": return enc.spotted?.hero ? 7 : 6;
    case "fight": return 8;
    case "reset": return 9;
    case "advance": return 10;
    default: return enc.lastCheck ? 3 : 1;
  }
}

async function startEncounter(state, mount) {
  // The three statuses the chapter describes keep its meaning; the ones between are the steps between.
  const guide = { allClear: "Not sure? Pick this. A strange place, but no sign of enemies.",
    uncertain: "A small doubt.", suspected: "Something feels wrong.",
    confirmed: "You know enemies are here.", closing: "They are already coming for you.",
    near: "They are already coming for you, and close." };
  const presence = await chooseModal("How likely are enemies here?", S.ENCOUNTER_TIMER.ladder.slice(0, 6).map((l) => ({
    label: l.name, hint: `${guide[l.key]} The app rolls ${plural(l.dice, "die", "dice")}.`, value: l.key })), { allowCancel: true });
  if (!presence) return;
  state.encounter = { presence, phase: "moving", lastCheck: null, detail: null };
  logEvent(state, `Encounter timer started at ${encRung(presence).name}.`);
  save(state);
  renderSolo(mount);
  return true;
}

/** Steps 2-4, and 5-6 when the presence reaches 'encountered'. */
/** The encounter roll alone: shifts the presence and, on 'encountered', reads behaviour + threat. */
export function rollEncounter(state) {
  const enc = state.encounter;
  const ladder = S.ENCOUNTER_TIMER.ladder;
  const idx = encIndex(enc.presence);
  const mode = encMode(state);
  const dice = Math.max(1, ladder[idx].dice + mode.encounter);
  const faces = Array.from({ length: dice }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const ones = faces.filter((f) => f === 1).length;
  const highest = Math.max(...faces, 0);
  const next = Math.min(ladder.length - 1, idx + sixes);
  enc.presence = ladder[next].key;
  enc.lastCheck = { faces, sixes, ones, highest };

  let behaviour = null, threat = null;
  if (ladder[next].key === "encountered") {
    behaviour = S.ENEMY_BEHAVIOUR.find((b) => b.highest === highest) || S.ENEMY_BEHAVIOUR.find((b) => b.highest === 0);
    threat = S.ENEMY_THREAT.find((t) => t.sixes === Math.min(3, sixes)) || S.ENEMY_THREAT[0];
    enc.behaviour = behaviour;
    enc.threat = threat;
    enc.surprised = behaviour.highest === 0;
    enc.phase = /False alarm/.test(behaviour.name) ? "reset" : "revealed";
    enc.detail = { kind: `${behaviour.name} · ${threat.name}`, text: behaviour.effect, note: threat.examples };
  } else {
    enc.phase = "moving";
  }
  const plain = behaviour ? (/False alarm/.test(behaviour.name) ? "Something moves — but it is a false alarm." : "Someone is here!")
    : sixes ? "Someone may be near: there are signs of them." : "No sign of hidden enemies.";
  logEvent(state, plain, { tag: "hidden", fine: `Encounter check: ${sixes ? plural(sixes, "six", "sixes") : "no six"} · ${ladder[next].name}` });
  return { plain, faces, sixes, ones, highest, dice, presence: ladder[next], behaviour, threat, evidence:
    sixes ? S.ENCOUNTER_TIMER.evidence.find((e) => e.sixes === Math.min(3, sixes)) : null };
}

function encounterCheck(state, mount) {
  const r = rollEncounter(state);
  const body = el("div", {}, diceRow(r.faces), el("p", { text: `Enemy presence: ${r.presence.name}.` }));
  if (r.evidence) body.append(el("p", { class: "muted", text: r.evidence.text }));
  if (r.behaviour) {
    body.append(
      el("h4", { class: "section", text: "Encounter!" }),
      el("p", {}, el("strong", { text: `${r.behaviour.name}: ` }), r.behaviour.effect),
      el("p", {}, el("strong", { text: `${r.threat.name}: ` }), r.threat.examples),
      el("p", { class: "small", text: /False alarm/.test(r.behaviour.name)
        ? "A false alarm — no hostile enemy. Reset the timer and move on."
        : "Next: make the spotting check, then decide how the encounter opens." }));
  } else {
    const opt = powerOptionAvailable(state);
    if (opt) body.append(el("p", { class: "warn small", text: `${opt.power} lets you Outmaneuver${opt.canPrepare ? " or Prepare" : ""} instead of rolling the next check.` }));
  }
  save(state);
  modal({ title: "Encounter check", body, actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/** Step 6's other half: "or established facts" — override the rolled threat with what you know. */
async function nameTheThreat(state, mount) {
  const enc = state.encounter;
  const text = await promptModal("What is actually out there?", {
    title: "Established facts",
    value: enc.threat?.name || "",
    hints: ["The threat table is for when you do not already know. If the fiction has already told you who this is, say so and skip it.",
      "The behaviour result stands either way — it decides who spots whom, not what they are."],
  });
  if (!text || !text.trim()) return;
  enc.threat = { sixes: enc.threat?.sixes || 1, name: text.trim(), examples: "Established by the fiction, not the table." };
  enc.detail = { kind: `${enc.behaviour?.name || "Encounter"} · ${text.trim()}`, text: enc.behaviour?.effect || "", note: "Established by the fiction." };
  logEvent(state, `Encounter threat set by the fiction: ${text.trim()}`);
  save(state);
  renderSolo(mount);
}

/** Step 7: who sees whom, with the movement mode applied to both INTUITION rolls. */
async function spottingCheck(state, mount) {
  const enc = state.encounter;
  const mode = encMode(state);
  const c = Store.activeCharacter();
  const b = enc.behaviour || S.ENEMY_BEHAVIOUR[0];
  const spotted = { hero: false, npcs: false };
  let heroSixes = 0;                      // only the hero's own INTUITION roll can spend a spare 6
  const body = el("div", {}, el("p", {}, el("strong", { text: `${b.name}: ` }), b.effect));

  if (b.highest === 4) {                      // passive: you see them, they are unaware
    spotted.npcs = true;
  } else if (b.highest === 5) {               // searching: you see them, they roll to see you
    spotted.npcs = true;
    const n = await askAttributeScore("intuition", { title: "They roll to spot you", who: "the enemy" }) || 3;
    const dice = Math.max(1, n + mode.vsIntuition);
    const faces = Array.from({ length: dice }, () => d6());
    spotted.hero = faces.some((f) => f === 6);
    body.append(diceLine(faces, `They roll ${dice} INTUITION dice${mode.vsIntuition ? ` (${mode.vsIntuition > 0 ? "+" : ""}${mode.vsIntuition} for moving ${mode.key})` : ""} — ${spotted.hero ? "they spot you" : "they miss you"}.`));
  } else if (b.highest === 6) {               // stalking: they see you, you roll to see them
    spotted.hero = true;
    const pool = Math.max(1, (c ? Derived.attributePool(c, "intuition") : 3) + mode.ownIntuition);
    const faces = Array.from({ length: pool }, () => d6());
    heroSixes = faces.filter((f) => f === 6).length;
    spotted.npcs = heroSixes > 0;
    body.append(diceLine(faces, `You roll ${pool} INTUITION dice${mode.ownIntuition ? ` (${mode.ownIntuition > 0 ? "+" : ""}${mode.ownIntuition} for moving ${mode.key})` : ""} — ${spotted.npcs ? "you spot them" : "you cannot find them"}.`));
  } else {
    spotted.hero = true; spotted.npcs = true;
  }

  enc.spotted = spotted;
  enc.phase = "standoff";
  enc.detail = { kind: "Spotting", text: spotted.hero ? "You have been spotted." : "You are still unspotted.",
    note: spotted.npcs ? "You know where they are." : "You have not pinned them down." };
  body.append(el("p", { class: spotted.hero ? "warn" : "good",
    text: spotted.hero ? "You are spotted — escape with AGILITY, or draw initiative." : "You are unspotted — reveal yourself, ambush, hide, back out or sneak past." }));
  if (heroSixes >= 2) { const b = bonusSixBlock(state, heroSixes); if (b) body.append(b); }
  logEvent(state, `Spotting: hero ${spotted.hero ? "spotted" : "unspotted"}, enemies ${spotted.npcs ? "located" : "unlocated"}.`);
  save(state);
  modal({ title: "Spotting check", body, actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

function diceLine(faces, text) {
  return el("div", {},
    el("div", { class: "dice-row" }, ...faces.map((f) => el("span", { class: `die ${f === 6 ? "six" : f === 1 ? "one" : ""}`, text: String(f) }))),
    el("p", { text }));
}

/** Step 7's options for an unspotted hero, plus the book's avoidance procedures. */
async function standoffChoice(state, mount, choice) {
  const enc = state.encounter;
  const mode = encMode(state);
  if (choice === "reveal") {
    enc.spotted = { hero: true, npcs: true };
    enc.detail = { kind: "Revealed", text: "You step into the open. They know you are here." };
    logEvent(state, "Revealed yourself to the enemy.");
    save(state); renderSolo(mount);
    return;
  }
  if (choice === "ambush") {
    drawForEncounter(state, mount, { enemySurprised: true });
    return;
  }
  if (choice === "backOut") {
    enc.detail = { kind: "Backed out", text: "You retreat from the zone without risk — but consider what that costs you in the location." };
    logEvent(state, "Backed out of the zone.");
    enc.phase = "reset";
    save(state); renderSolo(mount);
    return;
  }
  // Hide and Sneak past both hinge on an enemy INTUITION roll.
  let searches = true;
  if (choice === "hide") {
    const r = binaryRoll("even");
    searches = /yes/i.test(r.entry.text);
    if (!searches) {
      enc.detail = { kind: "Hidden", text: `They do not search (${r.entry.text}) — they move out of the zone within minutes.` };
      logEvent(state, "Hid successfully; the enemy did not search.");
      enc.phase = "reset";
      save(state); renderSolo(mount);
      modal({ title: "Hide", body: el("div", {}, el("p", { text: `Binary Engine: ${r.entry.text} — they do not make an active search.` })), actions: [{ label: "OK", variant: "primary" }] });
      return;
    }
  }
  const n = await askAttributeScore("intuition",
    { title: choice === "hide" ? "They search for you" : "Sneak past", who: "the enemy" }) || 3;
  const dice = Math.max(1, n + mode.vsIntuition);
  const faces = Array.from({ length: dice }, () => d6());
  const found = faces.some((f) => f === 6);
  const body = diceLine(faces, found
    ? "They spot you — the encounter is on."
    : (choice === "hide" ? "They fail to find you and move on within minutes." : "You slip through to the next zone."));
  if (found) {
    enc.spotted = { hero: true, npcs: true };
    enc.detail = { kind: choice === "hide" ? "Hiding failed" : "Sneaking failed", text: "They spotted you." };
  } else {
    enc.detail = { kind: choice === "hide" ? "Hidden" : "Snuck past", text: choice === "hide" ? "They searched and missed you." : "You reached the next zone unseen." };
    enc.phase = "reset";
  }
  logEvent(state, `${choice === "hide" ? "Hide" : "Sneak past"}: ${found ? "spotted" : "clean"}.`);
  save(state);
  modal({ title: choice === "hide" ? "Hide" : "Sneak past", body, actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/** Step 8: escape with an AGILITY roll and the printed modifier list. */
async function escapeEncounter(state, mount) {
  const enc = state.encounter;
  const c = Store.activeCharacter();
  const boxes = S.ESCAPE_MODIFIERS.map((m) => {
    const input = el("input", { type: "checkbox" });
    return { m, input, row: el("label", { class: "toggle-row" }, input,
      el("span", { text: `${m.text} (${m.dice > 0 ? "+" : ""}${m.dice} dice)` })) };
  });
  const base = c ? Derived.attributePool(c, "agility") : 3;
  const body = el("div", {},
    el("p", { text: `AGILITY ${base} dice. Tick anything that applies:` }),
    ...boxes.map((b) => b.row),
    el("p", { class: "muted small", text: "Success places you up to two zones away (or as far as a movement power allows) and the timer resets. Failure draws initiative." }));
  const go = await modal({ title: "Escape the encounter", body,
    actions: [{ label: "Cancel", value: false, variant: "ghost" }, { label: "Roll AGILITY", value: true, variant: "primary" }] }).promise;
  if (!go) return;
  const mod = boxes.reduce((n, b) => n + (b.input.checked ? b.m.dice : 0), 0);
  const dice = Math.max(1, base + mod);
  const faces = Array.from({ length: dice }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const escaped = sixes > 0;
  enc.detail = { kind: escaped ? "Escaped" : "Caught", text: escaped
    ? "You break away — place yourself up to two zones off, then reset the timer."
    : "You are caught up in the encounter — draw initiative." };
  enc.phase = escaped ? "reset" : "standoff";
  if (!escaped) enc.spotted = { hero: true, npcs: true };
  logEvent(state, escaped ? "Your hero gets away." : "Your hero is caught before they can get away.", { fine: `Escape roll: ${plural(dice, "die", "dice")}, ${plural(sixes, "six", "sixes")}` });
  save(state);
  const body2 = diceLine(faces, `${dice} AGILITY dice${mod ? ` (${mod > 0 ? "+" : ""}${mod})` : ""} — ${escaped ? "you escape" : "you are caught"}.`);
  const bonus = bonusSixBlock(state, sixes);
  if (bonus) body2.append(bonus);
  modal({ title: "Escape", body: body2, actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/** Step 9: draw initiative. Starts a real action scene, carrying the surprise across. */
/**
 * The threat band the encounter check produced decides where the enemy comes from: a lone foe from
 * the Ch.6 individual profiles, a group from the minion profiles, an overwhelming one from Ch.8.
 * The chapter allows "established facts" instead of the table, so naming it yourself is an option.
 */
async function pickEncounterEnemy(state, { met = false } = {}) {
  // Only an encounter that has just been revealed says how big the threat is; a fight you start is
  // against one person, or whoever you name.
  const sixes = met ? Math.min(3, state.encounter?.lastCheck?.sixes || 1) : 1;
  const minions = NPC_PROFILES.filter((n) => n.minion);
  const singles = NPC_PROFILES.filter((n) => !n.minion);
  const pool = sixes >= 3 ? ADVERSARIES : sixes === 2 ? minions : singles;
  const pick = await chooseModal("Who is your hero up against?", [
    { label: "Pick for me", hint: "Not sure? Pick this: someone your hero can take", value: "__roll", icon: "die" },
    { label: "Name it myself", hint: "Someone from your story", value: "__own" },
    { label: "Nothing yet", hint: "Start with nobody there; add them later", value: "__skip" },
    ...pool.map((p) => ({ label: p.name, hint: [Combat.toughness(p)?.word, p.desc || p.descriptor].filter(Boolean).join(". "), value: p.name, bot: { armor: Combat.guessArmor(p) } })),
  ], { note: "Easy or hard is a guess from everybody's numbers: your hero's and theirs." });
  if (!pick) return undefined;            // backed out: no fight starts
  if (pick === "__skip") return null;
  if (pick === "__own") {
    const name = await promptModal("Who or what is it?", { title: "Name the enemy",
      hints: ["You can flesh it out on the Action screen — this just puts something on the board with a card."] });
    if (!name || !name.trim()) return undefined;
    return Combat.blankCombatant(name.trim());
  }
  const profile = pick === "__roll" ? Combat.pickFair(pool) : pool.find((p) => p.name === pick);
  if (!profile) return null;
  let n = 1;
  if (profile.minion) {
    const asked = await promptModal(`How many ${profile.name.toLowerCase()}?`, { title: profile.name, value: "5" });
    if (asked === null) return undefined;
    n = Math.max(1, Number(asked) || 1);
  }
  return Combat.combatantFromProfile(profile, { count: n });
}

/** A fight outside the encounter sequence: pick the enemy, start the scene, go to the board. */
async function startFight(state, mount) {
  const enemy = await pickEncounterEnemy(state);
  if (enemy === undefined) return;
  const combat = Combat.startActionScene();
  if (enemy) Combat.joinCombat(combat, enemy);
  Store.saveCombat(combat);
  logEvent(state, enemy ? `A fight breaks out! ${enemy.name} against your hero.` : "A fight breaks out!", { tag: "fight" });
  save(state);
  // Crisis Mode plays its fights in the story, turn by turn; the fight board is its drawer.
  showToast(enemy ? `${enemy.name} steps in. The fight plays out in the story.` : "Add the enemy from the board.", { variant: "good", timeout: 6000 });
  location.hash = "#/story";
}

/** Step 9: draw initiative. Starts a real action scene and puts the enemy on the board with you. */
async function drawForEncounter(state, mount, { enemySurprised = false } = {}) {
  const enc = state.encounter;
  const enemy = await pickEncounterEnemy(state, { met: true });
  if (enemy === undefined) return;
  if (enemySurprised) { enc.ambush = true; logEvent(state, "Your hero strikes first: the enemy did not see it coming.", { tag: "fight" }); }
  enc.phase = "fight";
  enc.detail = { kind: "Initiative drawn", text: enc.surprised
    ? "You are surprised — you take the worst card in round 1."
    : enemySurprised ? "You have the drop on them." : "The fight is on." };
  logEvent(state, `Encounter joined${enemy ? ` against ${enemy.name}` : ""}${enc.surprised ? " (hero surprised)" : enemySurprised ? " (enemy surprised)" : ""}.`);
  save(state);

  const combat = Combat.startActionScene();
  if (enemy) {
    if (enemySurprised) enemy.surprised = true;
    Combat.joinCombat(combat, enemy);
  }
  if (enc.surprised) {
    const cb = combat.combatants.find((x) => x.side === "hero");
    if (cb) cb.surprised = true;
  }
  if (enc.surprised || enemySurprised) Combat.drawInitiative(combat);
  Store.saveCombat(combat);
  showToast(enemy
    ? `Action scene started — ${enemy.name} is on the board.`
    : "Action scene started — add the enemy with Add combatant.", { variant: "good", timeout: 6000 });
  // The fight plays out in the story; send the player there instead of telling them to go.
  location.hash = "#/story";
}

/** Step 10: reset the timer to fit what just happened. */
async function resetEncounter(state, mount) {
  const pick = await chooseModal("Reset the encounter timer", S.ENCOUNTER_TIMER.resets.map((t) => {
    const [label, hint] = t.split(" — ");
    const rung = S.ENCOUNTER_TIMER.ladder.find((l) => l.name.toLowerCase() === label.toLowerCase());
    return { label, hint, value: rung ? rung.key : "allClear" };
  }));
  if (!pick) return;
  const enc = state.encounter;
  enc.presence = pick;
  enc.phase = "advance";
  enc.lastCheck = null;
  enc.behaviour = null; enc.threat = null; enc.spotted = null; enc.surprised = false; enc.ambush = false;
  enc.detail = { kind: "Timer reset", text: `Enemy presence set to ${encRung(pick).name}.` };
  logEvent(state, `Encounter timer reset to ${encRung(pick).name}.`);
  save(state);
  renderSolo(mount);
}

/**
 * Step 11: time passes. Crisis timer checks take the movement-mode modifier, plus another +1 die
 * if the encounter, a careful search or another delay held you up — the chapter stacks these.
 */
async function advanceTime(state, mount) {
  const pace = await chooseModal("Did anything hold you up?", [
    { label: "Straight through", hint: "No delay", value: 0 },
    { label: "An encounter, a careful search or another delay", hint: "+1 die on every timer", value: 1 },
    { label: "Faster than normal", hint: "-1 die (minimum 1)", value: -1 },
  ]);
  if (pace === null) return;
  if (!state.timers.length) {
    state.encounter.phase = "moving";
    state.encounter.detail = { kind: "Time passes", text: "No crisis timer is running — start one; always keep at least one going." };
    save(state);
    renderSolo(mount);
    return;
  }
  // The same roll as everywhere else (rollTimer), so a danger that strikes here strikes like any other.
  const rolled = [...state.timers].map((t) => rollTimer(state, t, Number(pace)));
  const struck = rolled.some((x) => x.fired);
  state.encounter.phase = "moving";
  state.encounter.detail = { kind: "Time passes", text: rolled.map((x) => x.plain).join(" ") };
  save(state);
  modal({ title: struck ? "The danger strikes!" : "Time passes",
    body: el("div", {},
      ...rolled.flatMap((x) => [el("p", { class: "lede", text: x.plain }), botRead(el("div", {}, diceRow(x.faces), fine(x.fine)), "timer-roll", x.reading)]),
      struck ? strikeNote(state) : null, struck ? ideaChips("strikes") : null),
    actions: [{ label: "OK", variant: "primary" }], beat: true });
  renderSolo(mount);
}

/** The powers option: Outmaneuver or Prepare instead of rolling the next check. */
function usePowerOption(state, mount, kind, power) {
  const enc = state.encounter;
  const ladder = S.ENCOUNTER_TIMER.ladder;
  const i = encIndex(enc.presence);
  if (kind === "outmaneuver") {
    enc.presence = ladder[Math.max(0, i - 1)].key;
    enc.detail = { kind: `${power} — outmaneuver`, text: `You put distance between you and them as you move on: ${encRung(enc.presence).name}.` };
  } else {
    enc.presence = "encountered";
    enc.behaviour = { highest: 5, name: "Prepared", effect: "You automatically spot them; they must roll INTUITION to spot you." };
    enc.threat = S.ENEMY_THREAT.find((t) => t.sixes === Math.min(3, enc.lastCheck?.sixes || 1)) || S.ENEMY_THREAT[0];
    enc.surprised = false;
    enc.phase = "revealed";
    enc.detail = { kind: `${power} — prepare`, text: "You force the meeting on your terms: the behaviour table is ignored." };
  }
  enc.lastCheck = null;
  logEvent(state, `${power}: ${kind}.`);
  save(state);
  renderSolo(mount);
}

/** Searching a zone: an INTUITION check that costs time, per the chapter's search rules. */
async function searchZone(state, mount) {
  const c = Store.activeCharacter();
  const mode = encMode(state);
  const looking = await promptModal("What are you looking for? Leave blank for a general sweep.", {
    title: "Search this zone",
    hints: ["Looking for something specific: the roll tells you whether you find it.",
      "A general sweep: roll the Complex Response Engine and interpret what turns up.",
      "Searching takes a few minutes or more, so it advances your crisis timers afterwards."],
  });
  if (looking === null) return;
  const pool = Math.max(1, (c ? Derived.attributePool(c, "intuition") : 3) + mode.ownIntuition);
  const faces = Array.from({ length: pool }, () => d6());
  const sixes = faces.filter((f) => f === 6).length;
  const found = sixes > 0;
  const body = diceLine(faces, `${pool} INTUITION dice — ${found ? "you find something" : "nothing turns up"}.`);
  let text = found ? "You find what you were after." : "Nothing here, or nothing you can reach.";
  if (found && !looking) {
    const phrase = complexPhrase();
    text = `The sweep turns up: ${phrase}`;
    body.append(el("p", { class: "lede", text: phrase }),
      el("p", { class: "muted small", text: "Complex Response Engine — interpret it for what the search uncovered." }));
  } else if (looking) {
    text = found ? `You find it: ${looking}.` : `No sign of ${looking} here.`;
  }
  const bonus = bonusSixBlock(state, sixes);
  if (bonus) body.append(bonus);
  state.encounter.detail = { kind: "Search", text, note: "Searching takes time — check your crisis timers." };
  state.encounter.phase = "advance";
  logEvent(state, sixes ? "The search turns something up." : "The search finds nothing.", { fine: `Search: ${plural(sixes, "six", "sixes")}` });
  save(state);
  modal({ title: "Search", body, actions: [{ label: "OK", variant: "primary" }] });
  renderSolo(mount);
}

/* ---------------------------------------------------------------- engines reference */

function referenceCard(state, mount) {
  const card = el("section", { class: "card" }, el("h3", { text: "Reference" }),
    helpPanel(["Oracles for describing where you are when there is no GM to tell you.", "Roll the engine matching the scale you need; the Atmosphere engine is mixed in automatically to colour the result.", "Bonus-6 effects, solo combat reminders and power guidance live here too."]));
  put(card, el("details", {}, el("summary", { text: "Bonus 6 effects (choose one per roll)" }),
    ...S.BONUS_SIX_EFFECTS.map((b) => el("p", { class: "small" }, el("strong", { text: `${b.name}: ` }), b.effect))));
  put(card, el("details", {}, el("summary", { text: "Solo combat and recovery reminders" }),
    ...S.SOLO_COMBAT.map((t) => el("p", { class: "small", text: t })),
    ...S.SOLO_SETUP.recovery.map((t) => el("p", { class: "small good", text: t }))));
  put(card, el("details", {}, el("summary", { text: "Crisis Event Engine (D66 focus, 2D6 + crisis level)" }),
    el("p", { class: "small", text: S.CRISIS_EVENT_ENGINE.note }),
    el("div", { class: "table-scroll" }, el("table", { class: "data-table" },
      el("tr", {}, el("th", { text: "D66" }), el("th", { text: "Focus" }),
        ...S.CRISIS_EVENT_ENGINE.bands.map((b) => el("th", { text: b.label }))),
      ...S.CRISIS_EVENT_ENGINE.entries.map((e) => el("tr", {},
        el("td", { text: String(e.roll) }), el("td", { text: e.focus }),
        ...e.details.map((d) => el("td", { text: d }))))))));
  put(card, el("details", {}, el("summary", { text: "Opportunity Event Engine (D66)" }),
    el("p", { class: "small", text: "A positive twist or helpful asset. Prompted by 11-12 on the event check, or whenever a FATE response points at a positive turn. Keep these rare; one may count as a milestone that triggers an objective check." }),
    el("div", { class: "table-scroll" }, el("table", { class: "data-table" },
      el("tr", {}, el("th", { text: "D66" }), el("th", { text: "Opportunity" })),
      ...S.OPPORTUNITY_ENGINE.entries.map((e) => el("tr", {},
        el("td", { text: e.range[0] === e.range[1] ? String(e.range[0]) : `${e.range[0]}-${e.range[1]}` }),
        el("td", { text: e.text })))))));
  put(card, el("details", {}, el("summary", { text: "Using powers without a GM" }),
    ...S.SOLO_POWER_USE.map((t) => el("p", { class: "small", text: t }))));
  return card;
}


/**
 * Called by the End social scene lifecycle bundle so a social scene played through the normal
 * table flow also satisfies solo loop step 5 — otherwise the Solo screen stays stuck on it.
 */
/** A fight took time: until it is accounted for, the story's first card is what the danger did meanwhile. */
export function markFightOver() {
  const state = load();
  if (!state.alert) return;
  state.fightOver = true;
  save(state);
}

export function markSocialScenePlayed() {
  const state = load();
  if (!state.awaitingSocial) return false;
  state.awaitingSocial = false;
  logEvent(state, "Social scene played (via the session lifecycle).");
  save(state);
  return true;
}
