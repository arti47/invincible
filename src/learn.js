// learn.js — the Learn screen: a first-time-player tutorial and a Crisis Mode solo tutorial.
// Every demo runs on a disposable copy of TUTORIAL_HERO. Nothing here touches the player's
// characters, and no demo roll is written to the shared roll log.

import { el, clear, dieEl, d6, d66, roll2d6, pool, countSixes, countOnes, tableLookup, STORAGE_PREFIX } from "./core.js";
import { showToast, announce, helpPanel } from "./ui.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import * as S from "../data-solo.js";
import { Settings } from "./settings.js";
import { TUTORIAL_HERO, TUTORIAL_INDEX } from "../data-tutorial.js";

/* ---------------------------------------------------------------- the example hero */

/** A real, legal character built from the tutorial spec — never saved. */
export function exampleHero() {
  const c = Derived.blankCharacter({ id: "tutorial_example" });
  c.identity = { ...c.identity, ...TUTORIAL_HERO, pregen: false };
  c.attributes = { ...TUTORIAL_HERO.attributes };
  c.powers = TUTORIAL_HERO.powers.map((p) => ({ ...p }));
  c.talents = TUTORIAL_HERO.talents.map((t) => ({ ...t }));
  c.state.health = Derived.maxHealth(c);
  c.state.resolve = Derived.maxResolve(c);
  return c;
}

let activeTab = "basics";

/* A star per chapter the player has marked read — a per-device convenience, never game state. */
const DONE_KEY = `${STORAGE_PREFIX}learn-done`;
function doneSet() { try { return new Set(JSON.parse(localStorage.getItem(DONE_KEY) || "[]")); } catch { return new Set(); } }
function setDone(id, on) {
  const s = doneSet(); on ? s.add(id) : s.delete(id);
  try { localStorage.setItem(DONE_KEY, JSON.stringify([...s])); } catch { /* storage unavailable */ }
}
function starRow(tut) {
  const done = doneSet();
  const n = tut.chapters.length;
  const got = tut.chapters.filter((_, i) => done.has(`${tut.key}:${i}`)).length;
  return el("p", { class: "learn-stars", role: "img", "aria-label": `${got} of ${n} chapters read` },
    ...tut.chapters.map((_, i) => el("span", { class: `star ${done.has(`${tut.key}:${i}`) ? "on" : ""}`, "aria-hidden": "true", text: "★" })),
    el("small", { class: "muted", text: ` ${got} of ${n} chapters read` }));
}

/** Lets another screen deep-link a specific tutorial — the Solo screen points at the solo walkthrough. */
export function setLearnTab(key) {
  if (TUTORIAL_INDEX.some((t) => t.key === key)) activeTab = key;
}

/* ---------------------------------------------------------------- render */

export function renderLearn(mount) {
  clear(mount);
  const hero = exampleHero();

  mount.append(el("section", { class: "card" },
    el("h2", { text: "Learn" }),
    el("p", { class: "muted small", text: "Step-by-step tutorials with worked examples. The demo buttons roll real dice on an example hero — your own characters are never touched." }),
    el("div", { class: "segmented", role: "tablist", "aria-label": "Tutorials" }, ...TUTORIAL_INDEX.map((t) => el("button", {
      class: `chip selectable ${activeTab === t.key ? "selected" : ""}`, role: "tab", "aria-selected": activeTab === t.key ? "true" : "false",
      onclick: () => { activeTab = t.key; renderLearn(mount); },
    }, t.name))),
    el("p", { class: "muted small", text: TUTORIAL_INDEX.find((t) => t.key === activeTab).desc }),
    starRow(TUTORIAL_INDEX.find((t) => t.key === activeTab))));

  mount.append(heroCard(hero));

  const tut = TUTORIAL_INDEX.find((t) => t.key === activeTab);
  tut.chapters.forEach((ch, i) => mount.append(chapterCard(ch, i === 0, hero, mount, `${tut.key}:${i}`)));

  if (activeTab === "walkthrough") {
    mount.append(el("section", { class: "card" },
      el("h3", { text: "Now play one" }),
      el("p", { class: "small", text: "The Solo screen's top card always names the step you are on, and \"What did your hero just do?\" rolls the right checks for you." }),
      el("div", { class: "row-actions" },
        el("a", { class: "btn primary", href: "#/solo", onclick: () => enableSolo(false) }, "Open the Solo screen"))));
  } else if (activeTab === "solo") {
    mount.append(el("section", { class: "card" },
      el("h3", { text: "Ready to play" }),
      el("p", { class: "small", text: "This turns on solo play, the same as pressing Play on the title screen." }),
      el("div", { class: "row-actions" },
        el("button", { class: "btn primary", onclick: () => enableSolo(true) }, "Turn on Crisis Mode"),
        el("a", { class: "btn", href: "#/solo", onclick: () => enableSolo(false) }, "Open the Solo screen"))));
  } else {
    mount.append(el("section", { class: "card" },
      el("h3", { text: "Ready to play" }),
      el("p", { class: "small", text: "That is everything you need to start. Build a hero and the app applies the rules for you; the rules library is there when you want the detail." }),
      el("div", { class: "row-actions" },
        el("a", { class: "btn primary", href: "#/create" }, "Create your hero"),
        el("a", { class: "btn", href: "#/rules" }, "Rules library"))));
  }
}

/**
 * Where an "In the app" pointer sends you. The pointer names a screen in words; this turns that
 * into a link, so the tutorial and the screen it describes are one tap apart. Crisis Mode pointers
 * go to Settings while the mode is off, because the Solo screen does not exist until then.
 */
function appTarget(text) {
  const solo = Settings.soloMode();
  if (/^(On the )?Hero\b/.test(text)) return { href: "#/sheet", label: "Open the Hero tab" };
  if (/Action screen/.test(text)) return { href: "#/combat", label: "Open the Action screen" };
  if (/Solo screen|Crises panel|Crisis Mode header/.test(text)) {
    return solo ? { href: "#/solo", label: "Open the Solo screen" } : { href: "#/settings", label: "Turn on Crisis Mode in Settings" };
  }
  if (/^Home\b/.test(text)) return { href: "#/home", label: "Open Home" };
  if (/wizard/.test(text)) return { href: "#/create", label: "Open the creation wizard" };
  return null;
}

function enableSolo(toast = true) {
  Settings.set("soloMode", true);
  document.dispatchEvent(new CustomEvent("nav-refresh"));
  if (toast) showToast("Crisis Mode on — the Play tab now opens it.", { variant: "good", timeout: 6000 });
}

function heroCard(hero) {
  const s = Derived.summary(hero);
  return el("section", { class: "card" },
    el("h3", { text: `Example hero — ${TUTORIAL_HERO.heroName}` }),
    helpPanel([
      "Every worked example below uses this hero, so the numbers always line up.",
      TUTORIAL_HERO.note,
      "She is not in your roster and nothing you do here changes her.",
    ]),
    el("div", { class: "stat-tiles", role: "img", "aria-label": D.ATTRIBUTES.map((a) => `${a.short} ${hero.attributes[a.key]}`).join(" · ") },
      ...D.ATTRIBUTES.map((a) => el("span", { class: "stat-tile" },
        el("span", { class: "stat-abbr", text: a.short }), el("span", { class: "stat-val", text: String(hero.attributes[a.key]) })))),
    el("p", { class: "muted small", text: `${D.ATTRIBUTES.map((a) => `${a.short} is ${a.name.toLowerCase()}`).join(", ")}. The number is how many dice the hero rolls.` }),
    el("p", { class: "stat-line", text: `Health ${s.maxHealth} · Resolve ${s.maxResolve} · Damage in a punch-up (Slugfest) ${s.slugfest} · Armor ${s.armor.value} · ${R.findRank(hero.identity.rank).name}` }),
    el("p", { class: "stat-line", text: `Powers: ${hero.powers.map((p) => R.powerDisplayName(p)).join(", ")} · Talents: ${hero.talents.map((t) => t.name).join(", ")}` }));
}

function chapterCard(ch, open, hero, mount, id) {
  const read = doneSet().has(id);
  const card = el("section", { class: `card tut-chapter ${read ? "read" : ""}` },
    el("h3", { text: ch.title }),
    el("p", { class: "muted", text: ch.intro }));
  const list = el("ol", { class: "tutorial-steps" });
  for (const step of ch.steps) {
    const li = el("li", {}, el("p", { text: step.text }));
    if (step.example) li.append(el("p", { class: "tut-example" }, el("strong", { text: "Example: " }), step.example));
    if (step.app) {
      const go = appTarget(step.app);
      li.append(el("p", { class: "tut-app" }, el("strong", { text: "In the app: " }), step.app,
        go ? el("a", { class: "tut-go", href: go.href }, ` ${go.label} →`) : null));
    }
    // A recorded roll from the worked session: the dice exactly as they fell.
    if (step.roll) li.append(el("div", { class: "tut-roll" }, dice(step.roll.faces),
      el("p", { class: "small", text: step.roll.caption })));
    if (step.demo) {
      const out = el("div", { class: "tut-demo-out", "aria-live": "polite" });
      li.append(el("button", { class: "btn tiny primary", onclick: () => runDemo(step.demo, out, hero) }, "Try it"), out);
    }
    list.append(li);
  }
  card.append(list);
  card.append(el("div", { class: "row-actions" }, el("button", {
    class: `btn tiny ${read ? "ghost" : ""}`, "aria-pressed": read ? "true" : "false",
    onclick: () => { setDone(id, !read); renderLearn(mount); },
  }, read ? "★ Read — mark unread" : "☆ Mark this chapter read")));
  return card;
}

/* ---------------------------------------------------------------- demos */

const dice = (faces) => el("div", { class: "dice-row" },
  ...faces.map((v, i) => dieEl(v, i)));

function say(out, ...nodes) { clear(out); out.append(...nodes.filter(Boolean)); }

function runDemo(kind, out, hero) {
  const DEMOS = {
    pool: () => {
      const faces = pool(hero.attributes.fighting);
      const six = countSixes(faces);
      say(out, dice(faces), el("p", { class: six ? "good" : "bad",
        text: six ? `${six} six${six === 1 ? "" : "es"} — success${six > 1 ? `, with ${six - 1} stunt(s)` : ""}.` : "No 6s — the attempt fails, but the story still moves." }));
      announce(`Rolled ${six} successes.`);
    },
    push: () => {
      const first = pool(hero.attributes.fighting);
      const kept = first.filter((v) => v === 6 || v === 1);
      const rerolled = pool(first.length - kept.length);
      const after = [...kept, ...rerolled];
      const cost = countOnes(after);
      say(out,
        el("p", { class: "small", text: `First roll — ${countSixes(first)} six(es):` }), dice(first),
        el("p", { class: "small", text: `Keep the 6s and the 1s, re-roll the other ${first.length - kept.length}:` }), dice(after),
        el("p", { class: countSixes(after) ? "good" : "bad", text: `${countSixes(after)} six(es) now.` }),
        el("p", { class: cost ? "warn" : "muted", text: cost ? `${cost} one(s) showing → ${cost} Resolve spent.` : "No 1s — the push was free." }));
    },
    attack: () => {
      const faces = pool(hero.attributes.fighting);
      const six = countSixes(faces);
      const dmg = Derived.slugfestDamage(hero);
      say(out, dice(faces),
        el("p", { class: six ? "good" : "bad", text: six ? `Hit for ${dmg} damage, before the target's armor.` : "Miss." }),
        six > 1 ? el("p", { class: "small", text: `${six - 1} stunt(s): ${D.SLUGFEST_STUNTS.slice(0, 3).map((s) => s.name).join(", ")}…` }) : null);
    },
    damage: () => {
      const armor = Derived.armorRating(hero).value;
      const raw = 9 + d6();
      const after = Math.max(0, raw - armor);
      const hp = Derived.maxHealth(hero);
      const left = hp - after;
      if (left > 0) {
        say(out, el("p", { text: `${raw} damage − ${armor} armor = ${after}. Health ${hp} → ${left}. Still standing.` }));
        return;
      }
      const excess = after - hp;
      const die = d6();
      const entry = R.critEntry(die + excess, Settings.familyFriendly());
      say(out,
        el("p", { text: `${raw} damage − ${armor} armor = ${after}, against ${hp} Health → broken, with ${excess} to spare.` }),
        el("p", { class: "small", text: `Critical injury: D6 (${die}) + ${excess} excess = ${die + excess}.` }),
        el("p", { class: "bad" }, el("strong", { text: `${entry.roll}. ${entry.name} ` }), entry.desc),
        el("p", { class: "muted small", text: `Healing time: ${entry.healing}` }));
    },
    eventCheck: () => {
      const v = roll2d6();
      const entry = tableLookup(S.EVENT_CHECK.entries, v);
      say(out, el("p", { class: "lede", text: `2D6 → ${v}` }), el("p", { text: entry.text }));
    },
    binary: () => {
      const a = d6(), b = d6(), v = Math.min(a, b);
      const entry = tableLookup(S.BINARY_ENGINE.entries, v);
      say(out, dice([a, b]), el("p", { class: "small", text: "\"No\" was likely, so keep the lowest." }),
        el("p", { class: "lede", text: entry.text }));
    },
    complex: () => {
      const dr = d66(), sr = d66();
      say(out, el("p", { class: "lede big", text: `${S.COMPLEX_ENGINE.directives[dr]} ${S.COMPLEX_ENGINE.subjects[sr]}` }),
        el("p", { class: "muted small", text: `Directive ${dr} · Subject ${sr}` }));
    },
    crisisTimer: () => {
      const ladder = S.CRISIS_TIMER.ladder;
      const rung = ladder[0];
      const faces = pool(rung.dice);
      const six = countSixes(faces);
      const next = ladder[Math.min(ladder.length - 1, six)];
      say(out, el("p", { class: "small", text: `Starting at ${rung.name} — ${rung.dice} threat dice.` }), dice(faces),
        el("p", { class: six ? "warn" : "good", text: `${six} six(es) → now ${next.name}.` }),
        next.key === "now" ? el("p", { class: "bad", text: "It happens. Crisis level +1, and this timer is done." }) : null);
    },
    objective: () => {
      const rung = S.OBJECTIVE_TIMER.ladder[1];
      const faces = pool(rung.dice);
      const six = countSixes(faces), ones = countOnes(faces), net = six - ones;
      const idx = 1 + (net > 0 ? net : net < 0 ? -1 : 0);
      const to = S.OBJECTIVE_TIMER.ladder[Math.max(0, Math.min(S.OBJECTIVE_TIMER.ladder.length - 1, idx))];
      say(out, el("p", { class: "small", text: `${rung.name} — ${rung.dice} progress dice.` }), dice(faces),
        el("p", { text: `${six} six(es) − ${ones} one(s) = ${net}.` }),
        el("p", { class: net > 0 ? "good" : net < 0 ? "bad" : "muted",
          text: net > 0 ? `Advances to ${to.name}.` : net < 0 ? `Pushed back to ${to.name}.` : "No progress this time." }));
    },
    enableSolo: () => {
      enableSolo();
      say(out, el("p", { class: "good", text: "Crisis Mode is on. The Play tab now opens it." }));
    },
  };
  (DEMOS[kind] || (() => say(out, el("p", { class: "muted", text: "No demo for this step." }))))();
}
