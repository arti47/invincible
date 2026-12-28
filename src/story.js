// story.js — Play in Crisis Mode, as a visual novel. The game and the journal are one screen.
//
// Game mode: the tab bar and the app header step aside; a thin HUD (Health, Resolve, crisis dial,
// step or round, a menu) sits on top. The middle of the screen is ONE scene — the latest beat of
// the open journal session, drawn with art for its kind, its caption typed in, its dice laid out.
// Under it a speech balloon asks what the hero does (tap to write; writing is optional), and two to
// four big icon cards say what can happen next, picked from the current step of the Ch.9 loop or
// the fight's turn. Everything else — the story so far, the board, the less common moves, the dice
// guide, leaving — is one tap away in the menu or the backlog, never on screen at once.
//
// Result dialogs land on the stage as the scene (`ui.setBeatHost`); while one waits on a button,
// the choices step back. When a session closes, the stage shows the issue-end splash.
//
// Nothing here rolls or decides anything itself: every choice calls the same function the board's
// own button runs (`solo.soloActions`, `combat.combatActions`). No rules text is changed.

import { el, clear, dieEl, putItem, STORAGE_PREFIX } from "./core.js";
import { icon, roleColour } from "./icons.js";
import { setBeatHost, showToast, chooseModal, confirmModal, modal, screenChanged } from "./ui.js";
import { momentFor, ideaChips } from "./plain.js";
import { linkGlossary } from "./glossary-links.js";
import { crisisDial, skyline, heroFigure, villainMask, headquarters, radar } from "./art.js";
import * as Journal from "./journal.js";
import * as Store from "./store.js";
import * as Derived from "./derived.js";
import { Settings } from "./settings.js";
import { soloActions, renderSolo, crisisNow } from "./solo.js";
import { combatActions, currentTurn, attackBlockedReason, renderCombat, stuckFor, howToPlay } from "./combat.js";
import { usePower } from "./power-automation.js";
import { openAttributeGuide, doStabilise } from "./sheet.js";
import { undoButton } from "./undo.js";
import { OBJECTIVE_TIMER } from "../data-solo.js";
import * as R from "./rules.js";
import * as Roller from "./roller.js";

let storyMount = null;
let boardOpen = false;
let sheetOpen = null;             // "vn-menu" | "vn-backlog" while one is up, so a redraw keeps it
/** The line being written, per hero, saved as it is typed: closing the app must not lose it. */
const DRAFT_KEY = `${STORAGE_PREFIX}storyDraft`;
let draft = "";
let draftFor = null;             // whose line it is
function drafts() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY)) || {}; } catch { return {}; } }
function setDraft(text) {
  draft = text;
  const all = drafts();
  if (text) all[draftFor] = text; else delete all[draftFor];
  if (Object.keys(all).length) putItem(DRAFT_KEY, JSON.stringify(all)); else localStorage.removeItem(DRAFT_KEY);
}
let writing = false;             // the balloon is open for typing
let last = null;                 // previous status, so a change can pulse
let shownId = null;              // the beat on stage last render, so a new one animates in
let lastHealth = null;           // the hero's Health last render, so a drop shakes the screen
let watchedSession = null;       // the open session last render, so its closing shows the splash
let splash = null;               // { sessionId } while the issue-end splash is up
let typer = null;
let lastRun = 0;
const pending = [];              // inline result beats still waiting on a button

const motionOff = () => Settings.noMotion() || !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/* ---------------------------------------------------------------- inline beats */

setBeatHost({
  active: () => !!storyMount?.isConnected && document.body.dataset.route === "story",
  add(card) {
    pending.push(card);
    linkGlossary(card, ".beat-result");
    const host = storyMount?.querySelector(".story-pending");
    if (host) { host.append(card); card.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }
  },
  resolved(card) {
    const i = pending.indexOf(card);
    if (i >= 0) pending.splice(i, 1);
    // A resolved result stays on screen until the story redraws; the journal already holds it.
    schedule();
  },
});

/* ---------------------------------------------------------------- redraws */

let queued = false;
function schedule() {
  if (queued) return;
  queued = true;
  setTimeout(() => {
    queued = false;
    if (storyMount?.isConnected && document.body.dataset.route === "story") renderStory(storyMount, { keepScroll: true });
  }, 0);
}
document.addEventListener("journal-changed", schedule);
document.addEventListener("solo-changed", schedule);
// The splash belongs to the moment a session closes. Leaving the story ends that moment, so a
// later visit (Home's "Continue issue") opens on the play, not on "The end… for now".
window.addEventListener("hashchange", () => {
  if (!/^#\/story/.test(location.hash)) { splash = null; watchedSession = null; }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !storyMount?.isConnected || document.querySelector(".modal-backdrop")) return;
  if (sheetOpen) closeSheets(); else if (boardOpen) closeBoard();
});

/* ---------------------------------------------------------------- what to ask, after each beat */

/**
 * What kind of moment the latest beat is (plain.js): it picks the question, the ideas, the caption's
 * heading and the picture. Engines tag their beats; older entries are read from their words.
 */
function tagFor(entry) {
  if (!entry) return "start";
  if (entry.detail?.tag) return entry.detail.tag;
  const t = entry.text || "";
  if (entry.kind === "note") return "any";
  if (foeRoll(entry)) return "foeRoll";
  if (entry.kind === "roll") return (entry.detail?.sixes || 0) > 1 ? "great" : entry.detail?.sixes ? "worked" : "failed";
  if (/^Crisis resolved/i.test(t)) return "closedCrisis";
  if (/alert/i.test(t)) return "alert";
  if (/crisis event/i.test(t)) return "worse";
  if (/^Event check/i.test(t)) return "quiet";
  if (/Opportunity/i.test(t)) return "lucky";
  if (/Encounter|presence/i.test(t)) return "hidden";
  if (/objective/i.test(t)) return "closer";
  if (/[Aa]ll(y|ies)/.test(t)) return "help";
  if (/social scene/i.test(t)) return "social";
  if (/timer/i.test(t)) return "clockCloser";
  return "any";
}

/** A roll in words; the dice are drawn under it, so they are not repeated as numbers. */
/** An enemy's roll: no attribute of the hero's was rolled, and the hero is not the one rolling. */
const foeRoll = (e) => e?.kind === "roll" && !e.detail?.attribute && !e.detail?.by && !(e.text || "").startsWith(Store.activeCharacter()?.identity.heroName || "\u0000");
function plainText(e) {
  if (e.kind !== "roll" || !e.detail?.dice?.length || e.detail.sixes === undefined) return e.text || "";
  if (foeRoll(e)) {
    const parts = (e.text || "").split(" — ");
    return `${parts[0]}${parts[1]?.includes("→") ? ` attacks ${parts[1].split("→")[1].split(":")[0].trim()}` : ""}: ${e.detail.sixes ? "they roll a 6" : "no 6 for them"}.`;
  }
  const what = (e.text || "").split(" — ")[0].replace(/ roll$/, "");
  return `${what}: ${e.detail.sixes > 1 ? "it worked, better than planned" : e.detail.sixes ? "it worked" : "no 6, so it did not work"}.`;
}

/** One question to write to. App copy only — no rules text is changed. */
const promptFor = (entry) => (entry?.kind === "note" ? "And then?" : momentFor(tagFor(entry)).q);

/* ---------------------------------------------------------------- choices */

const choice = (label, run, { primary = false, hint = "", key = "", ico = "play" } = {}) => ({ label, run, primary, hint, key, ico });

function fightChoices(combat, mounts) {
  const up = currentTurn(combat);
  const list = [];
  // Someone else's fight: go back to the hero who is in it, or throw it away. Never play it as
  // this hero's, and never call it lost because this hero is not standing in it.
  const standing = (side) => combat.combatants.filter((c) => (side === "adversary" ? c.side === "adversary" : c.side !== "adversary") && c.health > 0);
  // The fight is decided when one side has nobody standing: say so, and make ending it the move.
  if (!standing("adversary").length || !standing("heroes").length) {
    const won = !standing("adversary").length;
    return [choice(won ? "The fight is won: carry on" : "Your side is down: carry on", () => combatActions.end(mounts.combat, { decided: true }),
      { primary: true, key: "end-fight", ico: won ? "check" : "alert", hint: won ? "Get your breath back." : "Knocked out, not dead. See where your hero wakes up." })];
  }
  if (!up) {
    list.push(choice("Next round", () => combatActions.nextRound(mounts.combat), { primary: true, key: "next-round", ico: "play", hint: "Everyone gets another turn." }));
  } else {
    const blocked = attackBlockedReason(combat, up);
    const hero = up.side === "hero";
    const escapes = combatActions.escapes(up.id);
    if (hero) for (const x of escapes) list.push(choice(`${up.name}: ${x.title.toLowerCase()}`, () => combatActions.escape(up.id, x.key, mounts.combat),
      { primary: !!blocked && !list.length, key: `escape-${x.key}`, ico: "burst", hint: `${blocked ? "Stuck: no attacking until you are free. " : ""}Roll ${x.dice} ${x.dice === 1 ? "die" : "dice"} (${x.attr.toUpperCase()}). ${x.holder ? `Get more 6s than ${x.holder}, who holds on.` : "One 6 does it."} ${x.turn ? "Takes your turn." : "It does not use up your turn."}` }));
    if (!blocked && hero) list.push(choice(`${up.name} attacks`, () => combatActions.attack(up.id, mounts.combat),
      { primary: true, key: "attack", ico: "attack", hint: "Your turn. Pick how, then the dice roll." }));
    else if (!hero && (!blocked || escapes.length)) list.push(
      choice(`Let the app play ${up.name}'s turn`, () => combatActions.auto(up.id, mounts.combat),
        { primary: true, key: "attack", ico: "die", hint: blocked ? "It tries to get free first." : "It attacks. You choose how your hero defends." }),
      ...(blocked ? [] : [choice(`I choose what ${up.name} does`, () => combatActions.attack(up.id, mounts.combat), { key: "attack-mine", ico: "attack", hint: "You pick the attack and who it goes for." })]));
    const c = hero && up.refId ? Store.getCharacter?.(up.refId) || Store.activeCharacter() : null;
    const usable = hero && c ? (c.powers || []).map((p, i) => [p, i]).filter(([p]) => !stuckFor(up, p)) : [];
    if (usable.length) {
      list.push(choice("Use a power", async () => {
        const pick = await chooseModal("Which power?", usable.map(([p, i]) => ({ label: R.powerDisplayName(p), hint: Roller.powerAttackKind(p) ? "An attack: it takes your turn" : ({ full: "Takes your turn", quick: "A quick move: you can still attack" }[R.findPower(p.name)?.action] || "Does not use up your turn"), value: i })));
        if (pick === null || pick === undefined) return;
        // Attack powers (SNARE, BLAST, STUN…) go through the board's attack: target, defence, roll,
        // damage and condition applied, turn spent. Everything else opens the power sheet.
        const power = c.powers[pick];
        if (Roller.powerAttackKind(power)) return combatActions.power(up.id, mounts.combat, power);
        usePower(c, power, { onResolved: () => combatActions.spendPower(up.id, power.name, mounts.combat), onAttack: () => combatActions.power(up.id, mounts.combat, power) });
      }, { key: "power", ico: "burst", hint: blocked ? "Only the ones that work while you are stuck." : "Attack with it, or do what only your hero can." }));
    }
    list.push(choice(hero ? "Wait this turn" : `${up.name} waits`, () => {
      const cbt = Store.getCombat();
      const me = cbt?.combatants.find((x) => x.id === up.id);
      if (me) { me.acted = true; Store.saveCombat(cbt); Journal.record({ kind: "state", text: `${up.name} waits this turn.`, detail: { tag: "hold" } }); }
    }, { key: "pass", ico: "clock", hint: hero ? "Do nothing until the next round." : "They do nothing until the next round." }));
  }
  list.push(choice("End the fight", () => combatActions.end(mounts.combat), { key: "end-fight", ico: "close", hint: "Someone runs, gives up or is stopped. You say who." }));
  return list;
}

/** A dying hero gets the book's one try; a dead one gets their ending, and the next hero steps up. */
function fateChoices(hero, fate, open) {
  const name = hero.identity.heroName || "your hero";
  if (fate === "dying") return [choice(`Try to save ${name}`, () => doStabilise(hero),
    { primary: true, key: "save-hero", ico: "die", hint: hero.state.dying?.stabiliseAttempted ? "The one try has been made." : "One try. A 6 saves them; no 6, and they die." })];
  if (open) return [choice(`Say goodbye to ${name}`, () => soloActions.farewell(hero), { primary: true, key: "farewell", ico: "journal", hint: "Ends this issue and keeps all you wrote. Then you pick another hero." })];
  return [choice("Play another hero", () => { location.hash = "#/heroes"; }, { primary: true, key: "other-hero", ico: "hero", hint: "Pick one you have, or make a new one." })];
}

/** Is the fight on the board another hero's? */
function othersFight(hero) {
  const c = Store.getCombat();
  const ids = c?.active ? c.combatants.map((x) => x.refId).filter(Boolean) : [];
  return ids.length > 0 && !ids.includes(hero.id);
}
/** The fight on the board is another hero's. */
function foreignFightChoices(owner, hero) {
  const them = owner.identity.heroName || "the other hero", me = hero.identity.heroName || "this hero";
  return [
    choice(`Go back to ${them}`, () => Store.setActiveCharacter(owner.id), { primary: true, key: "back-to", ico: "hero", hint: "Finish their fight first." }),
    choice(`Start fresh with ${me}`, () => soloActions.startFresh(), { key: "fresh", ico: "alert", hint: `Drops ${them}'s fight and crisis. You can undo it.` })];
}

function loopChoices(mounts) {
  const step = soloActions.step();
  const b = mounts.board;
  const S = soloActions;
  if (step === 0) return [choice("Sound the crisis alert", () => S.alert(b), { primary: true, key: "alert", ico: "alert", hint: "Find out what tonight's trouble is." })];
  if (step === 1) return [choice("Make an event check", () => S.eventCheck(b), { primary: true, key: "event", ico: "die", hint: "See if it gets worse before you get there." }),
    choice("Ask the dice a question", () => S.oracle(b), { key: "oracle", ico: "oracle", hint: "Ask a yes / no question about the story." })];
  if (step === 2) return [choice("Take on the crisis", () => S.engage(b), { primary: true, key: "engage", ico: "target", hint: "Your hero steps in. The danger starts getting closer." }),
    choice("Another event check", () => S.eventCheck(b), { key: "event", ico: "die", hint: "Wait and see if something else happens first." }),
    choice("Ask the dice a question", () => S.oracle(b), { key: "oracle", ico: "oracle", hint: "Ask a yes / no question about the story." })];
  if (step === 3) {
    const list = [];
    const now = S.state();
    // A fight took time: what the danger did meanwhile comes first, as a card instead of a message
    // naming a move that is not on the screen.
    if (now.fightOver) list.push(choice("See what the danger did meanwhile", () => S.move(b, "fight"), { primary: true, key: "meanwhile", ico: "clock", hint: "The fight took time." }));
    // The danger has struck and nothing else is counting down: play goes on from here.
    else if (!(now.timers || []).length) list.push(choice("See what happens next", () => S.eventCheck(b), { primary: true, key: "event", ico: "die", hint: "This danger has struck. Find out if new trouble comes." }));
    if (S.encounterWaiting()) list.push(choice("Deal with what's out there", () => openBoard("solo-encounter"), { primary: !list.length, key: "encounter", ico: "hazard", hint: "Somebody is here." }));
    if ((S.state().objectives || []).some((o) => o.status === "reached")) list.push(choice("Claim the karma", () => S.claim(b), { primary: !list.length, key: "claim", ico: "check", hint: "You reached your goal. Karma makes your hero better." }));
    list.push(
      choice("Move somewhere new", () => S.move(b, "zone"), { primary: !list.length, key: "zone", ico: "map", hint: "Go to another place. Time passes." }),
      choice("Search or work at it", () => S.move(b, "search"), { key: "search", ico: "clock", hint: "Stay here and look, wait or fix. Takes longer." }),
      choice("Try something risky", () => S.move(b, "risky"), { key: "risky", ico: "die", hint: "Roll dice to see if it works." }),
      choice("Start a fight", () => S.move(b, "brawl"), { key: "brawl", ico: "attack", hint: "Pick the enemy. It plays out here." }));
    return list.slice(0, 4);
  }
  if (step === 4) return [choice("Play a quiet scene", () => S.social(b), { primary: true, key: "social", ico: "hero", hint: "Rest, talk to someone, recover." }),
    choice("Ask the dice a question", () => S.oracle(b), { key: "oracle", ico: "oracle", hint: "Ask a yes / no question about the story." })];
  return [choice("Head home", () => S.home(b), { primary: true, key: "home", ico: "home", hint: "Rest, heal fully, and end the issue." }),
    choice("Stop for tonight", () => S.stop(b), { key: "stop", ico: "clock", hint: "Saves everything. Carry on next time." })];
}

/* ---------------------------------------------------------------- drawers: board, backlog, menu */

function openBoard(focusId = null) {
  closeSheets();
  boardOpen = true;
  const d = storyMount?.querySelector(".story-board");
  if (!d) return;
  d.classList.add("open");
  d.setAttribute("aria-hidden", "false");
  if (focusId) d.querySelector(`#${focusId}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
}
function closeBoard() {
  boardOpen = false;
  const d = storyMount?.querySelector(".story-board");
  if (d) { d.classList.remove("open"); d.setAttribute("aria-hidden", "true"); }
}
function toggleSheet(cls) {
  const s = storyMount?.querySelector(`.${cls}`);
  if (!s) return;
  const open = !s.classList.contains("open");
  closeSheets();
  closeBoard();
  s.classList.toggle("open", open);
  s.setAttribute("aria-hidden", open ? "false" : "true");
  sheetOpen = open ? cls : null;
  storyMount.querySelector(`[aria-controls="${s.id}"]`)?.setAttribute("aria-expanded", open ? "true" : "false");
  if (open && cls === "vn-backlog") s.querySelector(".story-stream")?.lastElementChild?.scrollIntoView?.({ block: "end" });
}
function closeSheets() {
  sheetOpen = null;
  for (const s of storyMount?.querySelectorAll(".vn-sheet.open") || []) {
    s.classList.remove("open"); s.setAttribute("aria-hidden", "true");
    storyMount.querySelector(`[aria-controls="${s.id}"]`)?.setAttribute("aria-expanded", "false");
  }
}

/* ---------------------------------------------------------------- beats (the backlog) */

function diceRow(dice) {
  return el("div", { class: "dice-row small", "aria-label": `Dice: ${dice.join(", ")}` }, ...dice.map((v, i) => dieEl(v, i)));
}

function beatEl(e) {
  const ico = { note: "pen", roll: "die", solo: "solo", lifecycle: "play", state: "hero" }[e.kind] || "burst";
  const sixes = e.detail?.sixes;
  return el("article", { class: `beat beat-${e.kind}${e.kind === "roll" ? (sixes ? " ok" : " miss") : ""}`, "data-bot": "beat", "data-bot-kind": e.kind },
    el("span", { class: "beat-ico", "aria-hidden": "true" }, icon(ico, { size: 14 })),
    el("div", { class: "beat-main" },
      el("p", { class: e.kind === "note" ? "jr-text written" : "jr-text", text: plainText(e) }),
      e.kind === "roll" && e.detail?.dice?.length ? diceRow(e.detail.dice) : null,
      e.detail?.fine ? el("p", { class: "muted small fine", text: e.detail.fine }) : null,
      e.note ? el("p", { class: "jr-note", text: e.note }) : null));
}

/* ---------------------------------------------------------------- the scene (the stage) */

/** Which picture, and which mood, a beat is drawn with. Decorative: the caption carries the content. */
function sceneLook(e, hero) {
  const tag = tagFor(e);
  const colour = roleColour(hero.identity.role);
  if (!e) return { mood: "calm", art: [skyline(), el("span", { class: "vn-figure" }, heroFigure(colour))] };
  if (e.kind === "note") return { mood: "calm", art: [skyline(), el("span", { class: "vn-figure" }, heroFigure(colour))] };
  if (tag === "foeRoll") return { mood: "danger", art: [skyline(), el("span", { class: "vn-mask" }, villainMask())] };
  if (tag === "saved") return { mood: "calm", art: [skyline()] };
  if (tag === "died") return { mood: "grim", art: [skyline()] };
  if (e.kind === "roll") return { mood: e.detail?.sixes ? "good" : "grim", art: [skyline(), el("span", { class: "vn-burst" }, icon("burst", { size: 160 }))] };
  if (tag === "fightLost" || tag === "heroDown") return { mood: "grim", art: [skyline(), el("span", { class: "vn-figure" }, heroFigure(colour))] };
  if (["foeHurt", "foeDown", "heroSafe", "foeMiss", "fightWon", "closedCrisis", "lucky", "closer", "reached"].includes(tag)) return { mood: "good", art: [skyline(), el("span", { class: "vn-figure" }, heroFigure(colour))] };
  if (e.kind === "state") return { mood: "danger", art: [skyline(), el("span", { class: "vn-mask" }, villainMask())] };
  if (e.kind === "lifecycle") return { mood: "calm", art: [el("span", { class: "vn-hq" }, headquarters())] };
  if (tag === "hidden") return { mood: "grim", art: [el("span", { class: "vn-radar" }, radar(3))] };
  if (["alert", "worse", "strikes", "fight"].includes(tag)) return { mood: "danger", art: [skyline(), el("span", { class: "vn-mask" }, villainMask())] };
  return { mood: "night", art: [skyline()] };
}

/** Type a caption in, a few characters a frame; a tap on the stage finishes it at once. */
function typeIn(p, text) {
  if (typer) { clearInterval(typer.id); typer.done(); typer = null; }
  if (motionOff() || text.length < 4) { p.textContent = text; return; }
  p.textContent = "";
  p.classList.add("typing");
  let i = 0;
  const done = () => { p.textContent = text; p.classList.remove("typing"); };
  const id = setInterval(() => {
    i = Math.min(text.length, i + 2);
    p.textContent = text.slice(0, i);
    if (i >= text.length) { clearInterval(id); typer = null; done(); }
  }, 16);
  typer = { id, done };
}
function finishTyping() { if (typer) { clearInterval(typer.id); typer.done(); typer = null; } }

function sceneEl(e, hero, { animate }) {
  const look = sceneLook(e, hero);
  const scene = el("section", { class: `vn-scene mood-${look.mood}${animate ? " enter" : ""}`, "aria-label": "This moment", "data-bot": "scene", "data-bot-kind": e?.kind || "cover" },
    el("div", { class: "vn-art", "aria-hidden": "true" }, ...look.art));
  // Bot readings (play-bots) an engine left on the beat (e.g. a blow's numbers): attributes only.
  const reading = e?.detail?.bot;
  if (reading) {
    scene.setAttribute("data-bot-reading", reading.name || "");
    for (const [k, v] of Object.entries(reading)) if (k !== "name" && v !== undefined && v !== null) scene.setAttribute(`data-bot-${k}`, String(v));
  }
  const card = el("div", { class: "vn-caption" });
  if (!e) {
    const j = Journal.load();
    const prev = j.entries.filter((x) => x.sessionId && (!x.characterId || x.characterId === hero.id)).sort((a, b) => (a.seq || 0) - (b.seq || 0)).slice(-1)[0];
    // A crisis already in flight (paused, or carried over) is what the cover shows: saying the
    // emergency is "one tap away" while one is running read as if the game had not started.
    const st = soloActions.state();
    const live = st.alertParts?.headline || st.alert || "";
    const left = soloActions.leftover(hero);
    const owner = left && st.heroId ? Store.getCharacter?.(st.heroId) : null;
    const dead = Derived.fate(hero) === "dead";
    if (dead) {
      card.append(el("p", { class: "story-kicker", text: "The last page" }),
        el("h2", { class: "vn-title", text: hero.identity.heroName || "Your hero" }),
        el("p", { class: "vn-text", text: "Their story is over. Everything you wrote about them is in the journal." }));
      scene.append(card);
      return scene;
    }
    // Element.append prints a null child as the word "null"; only real nodes go in.
    card.append(...[
      el("p", { class: "story-kicker", text: `Issue #${Journal.issueNumber(null, { carryOn: !left && soloActions.unfinished() })}${left ? "" : live ? " · in progress" : ""}` }),
      el("h2", { class: "vn-title", text: hero.identity.heroName || hero.identity.realName || "Your hero" }),
      live ? el("p", { class: "vn-text", text: left
        ? `A crisis is still open from ${owner ? `${owner.identity.heroName || "another hero"}'s game` : "earlier play"}: ${live}`
        : `The crisis: ${live}` }) : left ? el("p", { class: "vn-text", text: `${owner?.identity.heroName || "Another hero"} is still in the middle of an issue.` }) : null,
      left ? el("p", { class: "vn-text vn-hint", text: othersFight(hero) ? "Their fight is not over yet. Finish it, or clear everything and start with new trouble." : "Take it on, or clear it and start with new trouble." })
        : live ? el("p", { class: "vn-text vn-hint", text: "Pick a card below to carry on." })
        : prev ? el("p", { class: "vn-text", text: `Previously… ${prev.text}` })
          : el("p", { class: "vn-text", text: "The app rolls the dice and throws trouble at you. You say what happens." }),
      live || prev ? null : el("p", { class: "vn-text vn-hint", text: "Press the yellow card to find out what tonight's trouble is." })].filter(Boolean));
  } else {
    const kicker = momentFor(tagFor(e)).kicker || { note: "You", roll: e.detail?.sixes ? "Success" : "No luck", state: "The fight", lifecycle: "Scene", solo: "Meanwhile…" }[e.kind] || "Meanwhile…";
    const p = el("p", { class: e.kind === "note" ? "vn-text written" : "vn-text" });
    card.append(el("p", { class: "story-kicker", text: kicker }), p);
    if (e.kind === "roll" && e.detail?.dice?.length) card.append(diceRow(e.detail.dice));
    if (e.detail?.fine) card.append(el("p", { class: "vn-fine", text: e.detail.fine }));
    if (e.note) card.append(el("p", { class: "vn-text written vn-note", text: e.note }));
    if (animate) typeIn(p, plainText(e)); else p.textContent = plainText(e);
  }
  scene.append(card);
  scene.addEventListener("click", finishTyping);
  return scene;
}

/**
 * The end of a sitting. A finished issue gets its ending; a sitting stopped part way is not one, so
 * it says "to be continued", that it is saved, and offers to keep playing — never "complete".
 */
function splashEl(hero, sessionId) {
  const n = Journal.issueNumber(sessionId);
  const beats = Journal.load().entries.filter((x) => x.sessionId === sessionId).length;
  const paused = soloActions.unfinished();
  const st = soloActions.state();
  const what = (st.alertParts?.headline || st.alert || "").replace(/\.$/, "");
  const leave = el("a", { class: "btn ghost", href: "#/home" }, "Leave to the title screen");
  return el("section", { class: `vn-scene vn-splash mood-${paused ? "calm" : "good"} enter`, "aria-label": paused ? `Issue ${n}, to be continued` : `Issue ${n} complete`, "data-bot": "splash", "data-bot-kind": paused ? "paused" : "complete" },
    el("div", { class: "vn-art", "aria-hidden": "true" }, skyline(), paused ? null : el("span", { class: "vn-burst" }, icon("burst", { size: 220 }))),
    el("div", { class: "vn-caption" },
      el("p", { class: "story-kicker", text: paused ? "To be continued" : "The end… for now" }),
      el("h2", { class: "vn-title", text: paused ? "Saved" : `Issue #${n} complete` }),
      el("p", { class: "vn-text", text: paused
        ? `You can close the app. ${what ? `The crisis is waiting for you: ${what}.` : "The crisis is over; your hero still has to get home."}`
        : "Saved. You can close the app." }),
      paused ? null : el("div", { class: "vn-tally" },
        el("span", {}, el("strong", { text: String(beats) }), el("small", { text: "moments" })),
        el("span", {}, el("strong", { text: String(hero.state.karma) }), el("small", { text: "karma to spend" }))),
      el("div", { class: "vn-splash-actions" },
        paused
          ? el("button", { class: "btn primary big", "data-choice": "keep-playing", "data-bot": "next-issue", onclick: () => { splash = null; Journal.reopenSession(sessionId); soloActions.resume(); schedule(); } }, "Keep playing")
          : el("button", { class: "btn primary big", "data-choice": "next-issue", "data-bot": "next-issue", onclick: () => { splash = null; schedule(); } }, "Next issue"),
        el("a", { class: "btn ghost", href: `#/journal/${sessionId}` }, "Read this issue"), leave)));
}

/** What the numbers along the top mean, one plain line each. */
function explainNumbers() {
  const row = (name, text) => el("p", {}, el("strong", { text: `${name}: ` }), text);
  modal({ title: "What do these numbers mean?", size: "help-sheet",
    body: el("div", {},
      row("Health", "how much hurt your hero can take. At 0 they are knocked out."),
      row("Resolve", "your hero's staying power. You spend it to try a failed roll again. At 0 there are no second tries."),
      row("Crisis dial", "how bad tonight has got, from 0 to 10. Higher means harder."),
      row("Step", "how far through tonight's story you are: 1 the alert, 2 does it get worse, 3 step in, 4 deal with it, 5 a quiet scene, 6 home."),
      row("Round", "in a fight, everyone gets one turn each round.")),
    actions: [{ label: "Got it", variant: "primary" }] });
}

/** In a fight: who you are fighting and how much they have left. */
function foesEl(combat) {
  const foes = combat.combatants.filter((c) => c.side === "adversary");
  if (!foes.length) return null;
  return el("div", { class: "vn-foes", "aria-label": "Who you are fighting" }, ...foes.map((c) => el("span", { class: `vn-foe ${c.health > 0 ? "" : "down"}` },
    el("span", { class: "vn-foe-name", text: c.name }),
    el("span", { class: "vn-bar", "aria-hidden": "true" }, el("span", { style: `width:${c.maxHealth ? Math.max(0, Math.min(100, (100 * c.health) / c.maxHealth)) : 0}%` })),
    el("strong", { text: c.health > 0 ? `${c.health} of ${c.maxHealth}` : "down" }))));
}

/** The goal, always in sight while the crisis runs, with the one button that moves it. */
function goalEl(st, run, mounts) {
  const o = (st.objectives || []).find((x) => x.status !== "reached") || (st.objectives || [])[0];
  const more = (st.objectives || []).filter((x) => x.status !== "reached").length - 1;
  if (!o) return el("div", { class: "vn-goal none" },
    el("span", { class: "vn-goal-text", text: "No goal yet. Reaching one earns karma." }),
    el("button", { class: "btn tiny", "data-bot": "goal-set", onclick: () => run(() => soloActions.goal(mounts.board)) }, "Set a goal"));
  const ladder = OBJECTIVE_TIMER.ladder;
  const at = Math.max(0, ladder.findIndex((l) => l.key === o.status)), end = ladder.length - 1;
  const left = end - at;
  return el("div", { class: "vn-goal" },
    el("span", { class: "vn-goal-text" }, el("strong", { text: "Your goal: " }), o.name.replace(/\.$/, "") + (more > 0 ? ` (and ${more} more)` : "")),
    el("span", { class: "vn-goal-steps" },
      el("span", { class: "vn-pips", "aria-hidden": "true" }, ...Array.from({ length: end }, (_, i) => el("i", { class: i < at ? "on" : "" }))),
      el("small", { text: left ? `${left} step${left === 1 ? "" : "s"} to go` : "Reached!" })),
    left ? el("button", { class: "btn tiny", "data-bot": "goal-move", onclick: () => run(() => soloActions.move(mounts.board, "milestone")) }, "I got closer to my goal") : null);
}

/* ---------------------------------------------------------------- render */

export function renderStory(mount, { keepScroll = false } = {}) {
  storyMount = mount;
  screenChanged();
  clear(mount);
  const hero = Store.activeCharacter();
  if (!hero) {
    mount.append(el("div", { class: "empty" },
      el("h2", { text: "No hero yet" }),
      el("p", { text: "The story needs someone to follow." }),
      el("a", { class: "btn primary", href: "#/home" }, "Start Issue #1")));
    return;
  }
  void keepScroll;

  const combat = combatActions.combat();
  const fightOn = !!(combat?.active && combat.combatants?.length);
  const inIt = fightOn ? combat.combatants.map((c) => c.refId).filter(Boolean) : [];
  // Another hero's fight is not this one's: it is offered back, not played.
  const foreign = inIt.length && !inIt.includes(hero.id) ? Store.getCharacter(inIt[0]) : null;
  const fighting = fightOn && !foreign;
  const fate = Derived.fate(hero);
  if (draftFor !== hero.id) { draftFor = hero.id; draft = drafts()[hero.id] || ""; writing = false; last = null; lastHealth = null; }
  const st = soloActions.state();
  const cn = crisisNow();
  const step = soloActions.step();
  const sum = Derived.summary(hero);

  // ---- the open session; a session that closed since the last render brings up the splash.
  const j = Journal.load();
  // A session left open by another hero's game is theirs, not this hero's story.
  const anyOpen = Journal.openSession(j);
  const open = anyOpen && (!anyOpen.characterId || anyOpen.characterId === hero.id) ? anyOpen : null;
  if (watchedSession && !open && j.sessions.some((s) => s.id === watchedSession && s.endedAt)) splash = { sessionId: watchedSession };
  // A hero who died has their own last page: nothing is "to be continued".
  if (open || fate) splash = null;
  watchedSession = open?.id || null;
  const mine = (e) => !e.characterId || e.characterId === hero.id;
  const list = open ? j.entries.filter((e) => e.sessionId === open.id && mine(e)).sort((a, b) => (a.seq || 0) - (b.seq || 0)) : [];
  const latest = list.slice().reverse().find((e) => !e.detail?.minor) || null;

  // ---- HUD: the hero's tracks, the crisis dial, where you are, the menu. A change pulses.
  const status = { level: cn.level, step, timers: (st.timers || []).length, round: fighting ? combat.round : 0, health: hero.state.health, resolve: hero.state.resolve };
  const changed = (k) => last && last[k] !== status[k] ? "pulse" : "";
  const meter = (k, label, now, max) => el("span", { class: `vn-meter ${k} ${changed(k)}`, role: "button", tabindex: "0", title: `What is ${label}?`, "aria-label": `${label} ${now} of ${max}. What is this?`, onclick: explainNumbers,
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); explainNumbers(); } } },
    el("small", { text: label }),
    el("span", { class: "vn-bar" }, el("span", { style: `width:${max ? Math.max(0, Math.min(100, (100 * now) / max)) : 0}%` })),
    el("strong", { text: `${now}` }));
  // Bot readings (play-bots): the hero's tracks and attributes, the crisis level and the step.
  const A = sum.attributes || {};
  const strip = el("div", { class: "story-status vn-hud", role: "status", "data-bot": "hero-vitals",
    "data-bot-health": hero.state.health, "data-bot-healthmax": sum.maxHealth, "data-bot-resolve": hero.state.resolve, "data-bot-resolvemax": sum.maxResolve,
    "data-bot-karma": hero.state.karma, "data-bot-level": cn.level, "data-bot-step": step + 1, "data-bot-fighting": fighting ? "1" : "",
    "data-bot-timers": (st.timers || []).length, "data-bot-hero": hero.identity.heroName || "",
    ...Object.fromEntries(Object.entries(A).map(([k, v]) => [`data-bot-${k}`, v])) },
    meter("health", "Health", hero.state.health, sum.maxHealth),
    meter("resolve", "Resolve", hero.state.resolve, sum.maxResolve),
    el("span", { class: `story-dial ${changed("level")}` }, crisisDial(cn.level, `Crisis level ${cn.level} of 10`)),
    el("span", { class: `story-stat ${changed("step")}` }, el("small", { text: fighting ? "Round" : "Step" }),
      el("strong", { text: fighting ? `${combat.round}` : `${step + 1}/6` })),
    el("button", { class: "icon-btn vn-menu-btn", "data-bot": "menu", "aria-label": "Menu", "aria-expanded": sheetOpen === "vn-menu" ? "true" : "false", "aria-controls": "vn-menu", onclick: () => toggleSheet("vn-menu") }, icon("more", { size: 20 })));
  const hit = last && hero.state.health < (lastHealth ?? hero.state.health);
  last = status;
  lastHealth = hero.state.health;

  const overAndDone = fate === "dead" && !open && !fighting;   // nothing left to write about
  // ---- the stage: the splash, a waiting result, or the latest beat.
  const showing = splash ? `splash:${splash.sessionId}` : latest?.id || "cover";
  const animate = showing !== shownId;
  shownId = showing;
  const stage = el("div", { class: "vn-stage" },
    splash ? splashEl(hero, splash.sessionId) : sceneEl(latest, hero, { animate }),
    el("div", { class: "story-pending" }, ...pending));

  // ---- the balloon: what does your hero do? Tap to write; never required.
  const tag = open || !(st.alert || st.alertParts) ? tagFor(open ? latest : null) : "carryOn";
  const q = tag === "carryOn" ? momentFor(tag).q : promptFor(open ? latest : null);
  const ta = el("textarea", { class: "input story-text", rows: "3", placeholder: q, "aria-label": q, "data-bot": "story-text" });
  ta.value = draft;
  ta.addEventListener("input", () => setDraft(ta.value));
  const saveNote = () => {
    const text = ta.value.trim();
    if (!text) return;
    if (!open || !Journal.openSession()) soloActions.openSitting(hero.id);
    Journal.addNote(text, hero.id);
    setDraft(""); writing = false;
    if (storyMount?.isConnected) schedule();
  };
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveNote(); } });
  const write = el("div", { class: `story-write ${writing ? "open" : ""}`, id: "vn-write" },
    el("label", { class: "story-q", text: q }), ta,
    ideaChips(tag, { onPick: (text) => { ta.value = ta.value.trim() ? `${ta.value.trim()} ${text}` : text; setDraft(ta.value); ta.focus(); }, lead: "Anything goes, and you can skip it. Need an idea? Tap one to put it in the box:" }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn tiny primary", "data-bot": "write-it", onclick: saveNote }, icon("pen", { size: 14 }), " Write it"),
      el("button", { class: "btn tiny ghost", onclick: () => { writing = false; write.classList.remove("open"); } }, "Not now")));
  const balloon = el("button", { class: `vn-balloon ${writing ? "hidden" : ""}`, "data-bot": "balloon", "aria-controls": "vn-write", "aria-expanded": writing ? "true" : "false",
    onclick: () => { writing = true; write.classList.add("open"); balloon.classList.add("hidden"); ta.focus(); } },
    icon("pen", { size: 16 }), el("span", { text: draft ? `“${draft.slice(0, 40)}${draft.length > 40 ? "…" : ""}”` : q }));

  // ---- choices: big icon cards; the detail is in each card's description, not on screen.
  const boardMount = el("div", { class: "story-board-solo" });
  const combatMount = el("div", { class: "story-board-combat" });
  const mounts = { board: boardMount, combat: combatMount };
  // A crisis this hero did not start: ask first, never hand it over as if they had rolled it.
  const leftover = !fighting && !foreign && soloActions.leftover(hero);
  const owner = leftover ? Store.getCharacter(st.heroId) : null;
  const downToFate = fate && (!fighting || !combat.combatants.some((c) => c.side !== "adversary" && c.health > 0));
  const opts = downToFate ? fateChoices(hero, fate, !!open || fighting)
    : foreign ? foreignFightChoices(foreign, hero)
    : fighting ? fightChoices(combat, mounts)
    : leftover ? [
      choice("Start fresh", () => soloActions.startFresh(), { primary: true, key: "fresh", ico: "alert", hint: "Drop the old trouble and begin with new. You can undo it." }),
      ...(owner && Derived.fate(owner) !== "dead" ? [choice(`Go back to ${owner.identity.heroName || "the other hero"}`, () => Store.setActiveCharacter(owner.id), { key: "back-to", ico: "hero", hint: "Carry on with their story instead." })] : []),
      choice("Take it on", () => soloActions.adopt(hero), { key: "adopt", ico: "target", hint: "Your new hero takes over this crisis." })]
    : loopChoices(mounts);
  const run = async (fn) => {
    // Three quick presses are one press: the same move never starts twice on top of itself.
    const now = Date.now();
    if (now - lastRun < 250 && document.querySelector(".modal-backdrop")) return;
    lastRun = now;
    closeSheets(); try { await fn(); } catch (err) { console.error(err); showToast(String(err.message || err), { variant: "danger" }); } schedule(); };
  const up = fighting ? currentTurn(combat) : null;
  const choices = el("nav", { class: "story-choices", "aria-label": "What happens next" },
    el("p", { class: "story-kicker", text: foreign || downToFate ? "What happens next?" : fighting ? `Round ${combat.round} — ${up?.name ? `${up.name}'s turn` : "everyone has had a turn"}` : "What happens next?" }),
    ...opts.map((o) => el("button", { class: `story-choice ${o.primary ? "primary" : ""}`, "data-choice": o.key, "data-bot": "story-choice", "data-bot-key": o.key, "data-bot-primary": o.primary ? "1" : null, title: o.hint || o.label,
      "aria-description": o.hint || null, onclick: () => run(o.run) },
      el("span", { class: "choice-ico", "aria-hidden": "true" }, icon(o.ico, { size: 26 })),
      el("span", { class: "story-choice-text" }, el("strong", { text: o.label }), o.hint ? el("small", { text: o.hint }) : null))));
  const crisisOn = !fightOn && !leftover && !fate && !!st.alert;
  const goal = crisisOn && step === 3 ? goalEl(st, run, mounts) : null;
  // How a crisis ends is the player's call, so the button that says so stays in sight.
  const finish = crisisOn && (step === 3 || (step === 2 && st.struck))
    ? el("button", { class: "btn ghost story-finish", "data-choice": "resolve", "data-bot": "story-finish", onclick: () => run(() => soloActions.resolve(boardMount)) },
      icon("check", { size: 18 }), el("span", {}, el("strong", { text: "The danger is dealt with: close the crisis" }), el("small", { text: `You decide when your story says it is over.${(st.objectives || []).some((x) => x.status !== "reached") ? " The goal is extra: you can close without it." : ""}` }))) : null;

  // ---- the menu: everything that is not the next move.
  // A menu item that opens another sheet or the board keeps the screen as it is; one that runs a
  // move closes the menu first and redraws after, like a choice.
  const menuItem = (label, ico, onclick, extra = {}) => el("button", { class: "vn-menu-item", "data-bot": "menu-item", "data-bot-label": label, onclick: () => (extra.stay ? onclick() : run(onclick)), ...extra, stay: null },
    el("span", { class: "choice-ico", "aria-hidden": "true" }, icon(ico, { size: 20 })), el("span", { text: label }));
  const sheetAttrs = (cls) => ({ class: `vn-sheet ${cls}${sheetOpen === cls ? " open" : ""}`, id: cls, "aria-hidden": sheetOpen === cls ? "false" : "true" });
  const menu = el("div", { ...sheetAttrs("vn-menu"), "aria-label": "Menu" },
    el("div", { class: "vn-sheet-head" }, el("h2", { text: "Menu" }),
      el("button", { class: "icon-btn", "aria-label": "Close the menu", onclick: closeSheets }, icon("close", { size: 18 }))),
    el("div", { class: "vn-menu-grid" },
      menuItem("Story so far", "journal", () => toggleSheet("vn-backlog"), { "aria-controls": "vn-backlog", stay: true }),
      menuItem(fighting ? "The fight board" : "Timers & crises", "map", () => openBoard(fighting ? null : "solo-timers"), { "aria-controls": "story-board", stay: true }),
      menuItem("Which dice do I roll?", "die", () => openAttributeGuide()),
      fightOn || fate || leftover ? null : menuItem("Something else…", "question", () => soloActions.move(boardMount), { "data-choice": "else" }),
      !fighting && st.alert ? menuItem("Drop this crisis, start a new one", "alert", async () => {
        if (await confirmModal("Throw away the trouble you are in now and begin with something new? What you wrote is kept, and you can undo this straight after.",
          { title: "Start a fresh crisis", confirmLabel: "Clear the board", variant: "warn" })) soloActions.startFresh();
      }, { "data-choice": "fresh-menu" }) : null,
      !fightOn && !leftover && !fate && soloActions.inSession() && step !== 5 ? menuItem("Stop for tonight", "clock", () => soloActions.stop(boardMount), { "data-choice": "stop" }) : null,
      menuItem("My hero", "hero", () => { location.hash = "#/sheet"; }),
      menuItem("How do I play?", "learn", () => howToPlay()),
      menuItem("Leave to the title screen", "home", () => { location.hash = "#/home"; }),
      undoButton("vn-menu-item")),
    el("p", { class: "muted small", text: "Everything is saved as you play, so you can leave or close the app at any time. “Stop for tonight” also ends this chapter of the journal." }));

  // ---- the backlog: the open session, one beat per entry — the journal as it is being written.
  const stream = el("div", { class: "story-stream", role: "log", "aria-label": "The story so far" },
    ...(list.length ? list.map(beatEl) : [el("p", { class: "muted", text: "Nothing yet — this fills in as you play." })]));
  const backlog = el("div", { ...sheetAttrs("vn-backlog"), "aria-label": "The story so far" },
    el("div", { class: "vn-sheet-head" }, el("h2", { text: open ? (Journal.listSessions().find((s) => s.id === open.id)?.label || "Tonight") : "The story so far" }),
      el("button", { class: "icon-btn", "aria-label": "Close the story so far", onclick: closeSheets }, icon("close", { size: 18 }))),
    stream);

  // ---- the board drawer: everything the dashboard held, beside the story.
  const board = el("aside", { class: `story-board ${boardOpen ? "open" : ""}`, id: "story-board", "aria-label": "The board", "aria-hidden": boardOpen ? "false" : "true" },
    el("div", { class: "story-board-head" }, el("h2", { text: fighting ? "The fight and the board" : "The board" }),
      el("button", { class: "icon-btn story-board-close", "aria-label": "Close the board", "data-bot": "board-close", onclick: closeBoard }, icon("close", { size: 18 }))),
    fightOn ? combatMount : null, boardMount);
  // The board button in the HUD is for wide screens' parity with phones; the menu also opens it.
  strip.insertBefore(el("button", { class: "btn tiny story-board-btn", "aria-expanded": boardOpen ? "true" : "false", "aria-controls": "story-board",
    onclick: () => (boardOpen ? closeBoard() : openBoard()) }, icon("map", { size: 16 }), el("span", { class: "sr-only", text: "Board" })), strip.lastElementChild);

  const root = el("div", { class: `story vn${hit && !motionOff() ? " vn-hit" : ""}` },
    el("div", { class: "story-main" }, strip, fighting ? foesEl(combat) : null, stage, splash || overAndDone ? null : balloon, splash ? null : write, splash ? null : goal, splash ? null : choices, splash ? null : finish),
    board, menu, backlog);
  mount.append(root);
  if (hit && !motionOff()) setTimeout(() => root.classList.remove("vn-hit"), 450);
  // The board renders into the drawer once it is in the document (it looks up its own panels).
  if (fightOn) renderCombat(combatMount);
  renderSolo(boardMount);
  document.body.dataset.crisis = st.alert ? cn.phase.key : "";
  window.scrollTo(0, 0);
  keepFocus(mount);
}

/* Keyboard: a choice redraws the scene and removes the control that had focus, and the next Tab
   started from that stale spot (39–64 presses back to the cards on a desktop). Put focus on the
   screen instead, so Menu, the balloon and the cards are the next three stops. */
function keepFocus(mount) {
  const a = document.activeElement;
  if (!a || a === document.body || !a.isConnected) mount.focus({ preventScroll: true });
}
