// sheet.js — the live character sheet, persistent resource header and all in-play tracking.

import { el, clear, clamp, uid, dieEl, STORAGE_PREFIX } from "./core.js";
import { emblem, icon, iconFor, roleColour } from "./icons.js";
import { attributeHex, heroFigure, shatter } from "./art.js";
import { modal, showToast, confirmModal, promptModal, chooseModal, announce, helpPanel, sfx } from "./ui.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import * as Store from "./store.js";
import * as Roller from "./roller.js";
import { usePower, useTalent, showRollResult, whenRolled, chargePush, askManualFaces, spendStress, PUSH_LABEL, pushNote } from "./power-automation.js";
import { Settings } from "./settings.js";
import * as Journal from "./journal.js";
import { askTalentSubject, openTeamWizard } from "./wizard.js";
import { NPC_PROFILES } from "../data-npcs.js";

/* ---------------------------------------------------------------- persistent header */

export function renderResourceHeader(mount) {
  const c = Store.activeCharacter();
  clear(mount);
  // The active hero's role tints the chrome (hero header band, HUD rule, cover) — rec 27.
  const rootStyle = document.documentElement.style;
  if (c?.identity?.role) { rootStyle.setProperty("--role", roleColour(c.identity.role)); document.documentElement.dataset.role = c.identity.role; }
  else { rootStyle.removeProperty("--role"); delete document.documentElement.dataset.role; }
  if (!c) { mount.hidden = true; return; }
  mount.hidden = false;
  const s = Derived.summary(c);
  const prev = renderResourceHeader.last || {};
  const pill = (label, value, max, kind) => el("button", {
    class: `res-pill ${kind}`, "aria-label": `${label} ${value} of ${max}`,
    onclick: () => openVitalEditor(kind),
  }, el("span", { class: "res-label", text: label }),
    el("span", { class: `res-value ${prev[kind] !== undefined && prev[kind] !== value ? "tick" : ""}`, "aria-live": "polite", text: `${value}/${max}` }),
    el("span", { class: "res-meter", style: `width:${max ? Math.round((100 * value) / max) : 0}%` }));
  const flat = (label, value, title, extra = "") => el("span", { class: `res-pill flat ${extra}`, title },
    el("span", { class: "res-label", text: label }), el("span", { class: "res-value", text: String(value) }));
  renderResourceHeader.last = { health: c.state.health, resolve: c.state.resolve };

  mount.append(
    // Bot reading (play-bots, table modes): invisible; the active hero's numbers.
    el("div", { class: "hud", "data-bot": "hero-hud", "data-bot-id": c.id, "data-bot-hero": c.identity.heroName || c.identity.realName || "",
      "data-bot-health": c.state.health, "data-bot-healthmax": s.maxHealth, "data-bot-resolve": c.state.resolve, "data-bot-resolvemax": s.maxResolve,
      "data-bot-karma": c.state.karma, "data-bot-crits": (c.state.crits || []).filter((x) => !x.healed).length,
      ...Object.fromEntries(Object.entries(Derived.effectiveAttributes(c)).map(([k, v]) => [`data-bot-${k}`, v])) },
      el("a", { class: "hud-who", href: "#/sheet", "aria-label": `Open ${c.identity.heroName || "your hero"}` },
        emblem(c.identity.heroName || c.identity.realName, c.identity.role, { portrait: c.identity.portraitUrl }),
        el("span", { class: "hud-name", text: c.identity.heroName || c.identity.realName || "Hero" })),
      el("div", { class: "res-bar" },
        pill("Health", c.state.health, s.maxHealth, "health"),
        pill("Resolve", c.state.resolve, s.maxResolve, "resolve"),
        flat("Karma", c.state.karma, "Karma"),
        flat("Rep", s.reputation, "Reputation: how famous your hero is", "extra"),
        flat("Res", s.resources, "Resources", "extra"),
        s.armor.value ? flat("Armor", s.armor.value, s.armor.sources.map((x) => x.name).join(", "), "extra") : null),
      // Jot without leaving whatever screen you are on.
      el("button", { class: "icon-btn res-pill journal", "aria-label": "Write a journal entry", title: "Write a journal entry",
        onclick: () => quickJournal(c) }, el("span", { class: "res-value" }, icon("pen", { size: 18 })))),
    el("div", { class: "hud-flags" },
      c.state.broken ? el("span", { class: "res-pill danger", text: "BROKEN" }) : null,
      c.state.resolve === 0 ? el("span", { class: "res-pill warn", text: "STRESSED OUT" }) : null,
      c.state.dying?.active ? el("span", { class: "res-pill danger blink", text: "DYING" }) : null));
  // Sticky sub-headers (sheet tabs, search bars) sit just under the HUD, whatever its height.
  requestAnimationFrame(() => document.documentElement.style.setProperty("--hud-h", `${mount.offsetHeight}px`));
}

/**
 * Jump to the journal's compose box. Writing is inline there, so this navigates and focuses
 * rather than opening yet another dialog.
 */
async function quickJournal(c) {
  if (location.hash.startsWith("#/journal")) {
    const box = document.querySelector("#jr-compose");
    if (box) { box.focus(); box.scrollIntoView({ behavior: "smooth", block: "center" }); return; }
  }
  if (!Journal.openSession()) Journal.startSession("", c?.id || null);
  location.hash = "#/journal";
  setTimeout(() => {
    const box = document.querySelector("#jr-compose");
    if (box) { box.focus(); box.scrollIntoView({ behavior: "smooth", block: "center" }); }
  }, 220);
}

function openVitalEditor(kind) {
  const c = Store.activeCharacter();
  if (!c) return;
  const max = kind === "health" ? Derived.maxHealth(c) : Derived.maxResolve(c);
  const value = c.state[kind];
  const input = el("input", { class: "input", type: "number", min: "0", max: String(max), value: String(value) });
  const body = el("div", {},
    el("p", { text: `${kind === "health" ? "Health" : "Resolve"}: ${value} of ${max}.` }),
    input,
    el("div", { class: "chiprow" },
      ...[-3, -2, -1, 1, 2, 3].map((delta) => el("button", { class: "chip", onclick: () => { input.value = String(clamp(Number(input.value) + delta, 0, max)); } }, delta > 0 ? `+${delta}` : String(delta)))),
    kind === "resolve" ? el("p", { class: "muted small", text: "At 0 Resolve you are stressed out: you act normally but cannot push rolls or take stress for power effects." })
      : el("p", { class: "muted small", text: "At 0 Health you are broken and roll a critical injury." }));
  const m = modal({
    title: kind === "health" ? "Health" : "Resolve", body,
    actions: [{ label: "Cancel", value: null, variant: "ghost" },
      { label: "Apply", variant: "primary", onClick: () => Number(input.value) }],
  });
  m.promise.then((v) => {
    if (v === null || v === undefined || Number.isNaN(v)) return;
    const before = c.state[kind];
    if (kind === "health" && v < before) {
      applyDamageFlow(before - v);
      return;
    }
    Store.setVital(kind, v);
    announce(`${kind} ${v} of ${max}`);
  });
}

/** Damage entry routes through the engine so crits and the dying procedure fire correctly. */
export function applyDamageFlow(amount, { ignoreArmor = false, doubled = false } = {}) {
  const c = Store.activeCharacter();
  if (!c) return;
  let outcome = null;
  Store.updateCharacter((ch) => {
    outcome = Roller.applyDamage(ch, amount, { ignoreArmor, doubled });
  }, { id: c.id });
  if (!outcome) return;
  Journal.record({ kind: "state", characterId: c.id,
    text: outcome.crit
      ? `${outcome.damageTaken} damage — broken. Critical injury: ${outcome.crit.entry.name}`
      : `${outcome.damageTaken} damage taken${outcome.absorbed ? ` (${outcome.absorbed} absorbed)` : ""}` });
  if (outcome.crit) {
    const entry = outcome.crit.entry;
    showToast(`Broken! Critical injury: ${entry.name}`, { variant: "danger", timeout: 6000 });
    openCritDialog(outcome.crit);
  } else {
    showToast(`${outcome.damageTaken} damage taken${outcome.absorbed ? ` (${outcome.absorbed} absorbed by armor)` : ""}.`);
  }
  announce(`Damage applied: ${outcome.damageTaken}.`);
}

function openCritDialog(crit) {
  const entry = crit.entry;
  const body = el("div", {},
    el("p", { class: "crit-name", text: `${entry.roll}. ${entry.name}` }),
    el("p", { text: entry.desc }),
    el("p", { class: "muted", text: `Healing time: ${entry.healing}` }),
    entry.dying ? el("p", { class: "bad", text: `You die within ${entry.dying.toLowerCase()} unless someone stabilises you: advanced medical gear and a REASON roll — one attempt only.` }) : null,
    entry.noRally ? el("p", { class: "warn", text: "You cannot rally with this injury." }) : el("p", { class: "muted", text: "You may rally on your turn: a full action and a PRESENCE roll, regaining 1 Health per 6." }),
    el("p", { class: "cite" }, el("a", { href: "#/rules/crits", class: "rules-link" }, "Rules: Critical injuries")));
  sfx(body, "KRAK!", "krak");
  modal({ title: "Critical injury", body, actions: [{ label: "OK", variant: "primary" }] });
}

/* ---------------------------------------------------------------- the sheet */

export function renderSheet(mount) {
  const c = Store.activeCharacter();
  clear(mount);
  if (!c) {
    mount.append(el("div", { class: "empty" },
      el("h2", { text: "No hero yet" }),
      el("p", { text: "Create a hero, or start from a published character." }),
      el("a", { class: "btn primary", href: "#/create" }, "Create a hero")));
    return;
  }
  const s = Derived.summary(c);

  const panes = {
    overview: [vitalsCard(c, s), attributesCard(c, s), conditionsCard(c), identityCard(c, s)],
    powers: [powersCard(c)],
    kit: [talentsCard(c), drawbacksCard(c), inventoryCard(c, s)],
    notes: [notesCard(c), advancementCard(c)],
  };
  const tabs = [["overview", "Overview"], ["powers", "Powers"], ["kit", "Talents & Gear"], ["notes", "Notes"]];
  if (!panes[sheetTab]) sheetTab = "overview";
  const paneEls = {};
  for (const [key] of tabs) paneEls[key] = el("div", { class: "sheet-pane", id: `pane-${key}`, role: "tabpanel", "data-pane": key, hidden: key !== sheetTab }, ...panes[key]);
  const bar = el("div", { class: "segmented sheet-tabs", role: "tablist", "aria-label": "Hero sheet sections" });
  for (const [key, label] of tabs) {
    bar.append(el("button", { class: `chip ${key === sheetTab ? "selected" : ""}`, role: "tab", type: "button",
      "aria-selected": key === sheetTab ? "true" : "false", "aria-controls": `pane-${key}`,
      onclick: () => {
        sheetTab = key;
        for (const b of bar.children) { const on = b.getAttribute("aria-controls") === `pane-${key}`; b.classList.toggle("selected", on); b.setAttribute("aria-selected", on ? "true" : "false"); }
        for (const [k, p] of Object.entries(paneEls)) p.hidden = k !== key;
      } }, label));
  }

  // The sheet is the character, not a game driver: "what now" lives on Play (and Home's bar).
  mount.append(heroHead(c, s), bar, ...tabs.map(([k]) => paneEls[k]));
}

/** Which sheet section is showing; survives re-renders within the session. */
let sheetTab = "overview";

/** The trading-card header: emblem or portrait, name, who they are, and both tracks as boxes. */
function heroHead(c, s) {
  const rank = R.findRank(c.identity.rank);
  // Power cells: each point a cell; a low track pulses, so danger reads before the number does.
  const track = (label, value, max, kind) => el("div", { class: `track ${kind} ${max && value > 0 && value / max <= 0.25 ? "low" : ""}`, role: "img", "aria-label": `${label} ${value} of ${max}` },
    el("span", { class: "track-label", text: label }),
    el("span", { class: "track-boxes" }, ...Array.from({ length: max }, (_, i) => el("span", { class: `track-box ${i < value ? "on" : ""}` }))),
    el("span", { class: "track-value", text: `${value}/${max}` }));
  // Cover-art header: the hero's sessions so far as an issue number, a role silhouette behind.
  const issue = Journal.listSessions().filter((x) => x.characterId === c.id).length;
  return el("section", { class: `hero-head ${c.state.broken ? "is-broken" : ""} ${c.state.dying?.active ? "is-dying" : ""}` },
    el("span", { class: "head-figure", "aria-hidden": "true" }, heroFigure(roleColour(c.identity.role))),
    el("span", { class: "head-issue", "aria-hidden": "true" }, el("small", { text: "No." }), el("strong", { text: String(Math.max(1, issue)) })),
    c.state.broken ? el("span", { class: "head-shatter", "aria-hidden": "true" }, shatter()) : null,
    el("div", { class: "identity-head" },
      emblem(c.identity.heroName || c.identity.realName, c.identity.role, { portrait: c.identity.portraitUrl }),
      el("div", { style: "min-width:0;flex:1" },
        el("h2", { text: c.identity.heroName || "Unnamed hero" }),
        el("p", { class: "muted", text: [c.identity.realName, c.identity.role, rank?.name].filter(Boolean).join(" · ") }),
        c.identity.pregen ? el("span", { class: "chip warn", text: "Published stat block" }) : null)),
    el("div", { class: "tracks" },
      track("Health", c.state.health, s.maxHealth, "health"),
      track("Resolve", c.state.resolve, s.maxResolve, "resolve")));
}

function identityCard(c, s) {
  return el("section", { class: "card" },
    el("h3", { text: "Profile" }),
    helpPanel(["Who your hero is beyond the numbers: archetype, occupation, power source, drive, flaw, personality and the key relationships that feed karma at the end of a session."]),
    el("div", { class: "kv-grid" },
      kv("Archetype", c.identity.archetype || "—"),
      kv("Occupation", c.identity.occupation || "—"),
      kv("Power source", (c.identity.powerSources || []).join(", ") || "—"),
      kv("Drive", c.identity.drive || "—"),
      kv("Flaw", c.identity.flaw || "—"),
      kv("Personality", (c.identity.personality || []).join(", ") || "—"),
      kv("Lift limit", s.lift),
      kv("Identity", c.identity.identitySecret ? "Secret" : "Public")),
    (c.identity.keyRelationships || []).length
      ? el("div", { class: "relationships" }, el("h4", { text: "Key relationships" }),
        ...c.identity.keyRelationships.map((k, i) => el("p", {},
          el("strong", { text: k.name || "Unnamed" }), " — ", k.text,
          el("button", { class: "btn tiny ghost", onclick: async () => {
            const name = await promptModal("Who is this?", { title: "Key relationship", value: k.name || "" });
            if (name !== null) Store.updateCharacter((ch) => { ch.identity.keyRelationships[i].name = name; });
          } }, "Name"))))
      : null,
    // Only the scene-entry action belongs here. Karma is spent between sessions, so its control
    // sits in the advancement card at the foot of the sheet, where the sequence of play puts it.
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => rollReputation(c) }, "Reputation roll"),
      // The team is shared state the hero belongs to; reach it from the hero, not only from Home.
      el("button", { class: "btn ghost", onclick: () => openTeamWizard() }, Store.getTeam() ? `Team: ${Store.getTeam().name || "your team"}` : "Create a team")));
}

/** End of the sheet, end of the session: karma is only spendable between sessions (§3.3). */
function advancementCard(c) {
  return el("section", { class: "card" },
    el("h3", { text: "Between sessions" }),
    el("p", { class: "muted small", text: `Karma ${c.state.karma}. Earned at the end of a session and spent only between sessions, in a safe location.` }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => openKarma(c) }, "Karma & advancement")));
}

const kv = (k, v) => el("div", { class: "kv" }, el("span", { class: "k", text: k }), el("span", { class: "v", text: String(v) }));

function vitalsCard(c, s) {
  const critList = (c.state.crits || []).filter((x) => !x.healed);
  const fate = Derived.fate(c);
  const name = c.identity.heroName || "Your hero";
  const fateNote = fate === "dead" ? el("div", { class: "fate" },
    el("p", { class: "bad", text: `${name} has died. Their story is over.` }),
    el("div", { class: "row-actions" },
      el("a", { class: "btn primary", href: "#/heroes" }, "Play another hero"),
      el("button", { class: "btn ghost", onclick: () => {
        Store.snapshot(`Bring ${name} back`);
        Store.updateCharacter((ch) => { ch.state.dead = false; ch.state.dying = { active: false }; ch.state.crits = (ch.state.crits || []).filter((x) => x.roll < 12); ch.state.health = Math.max(1, ch.state.health); ch.state.broken = false; }, { id: c.id });
        showToast(`${name} is back, with 1 Health.`, { variant: "good", action: { label: "Undo", onClick: () => { Store.undo(); } } });
      } }, "Bring them back")),
    el("p", { class: "muted small", text: "Bring them back if this was a mistake, or if your story has a way (the IMMORTALITY power, for one)." }))
    : fate === "dying" ? el("p", { class: "bad", text: `${name} is dying. There is one try to save them: press Try to save them.` }) : null;
  return el("section", { class: "card" },
    el("h3", { text: "Vitals" }), fateNote,
    helpPanel(["Health is physical punishment, Resolve is mental strain. At 0 Health you are broken and roll a critical injury; at 0 Resolve you are stressed out and cannot push rolls.", "Take damage routes through the dice engine so armor, critical injuries and the dying procedure fire correctly — prefer it over editing the number directly.", "Rest & recover applies the book's recovery table: Health returns after an action scene, Resolve in a social scene."]),
    el("div", { class: "vitals" },
      vitalStepper("Health", c.state.health, s.maxHealth, "health"),
      vitalStepper("Resolve", c.state.resolve, s.maxResolve, "resolve")),
    el("div", { class: "row-actions" },
      el("button", { class: "btn danger", onclick: () => promptDamage() }, "Take damage"),
      el("button", { class: "btn", onclick: () => promptStress() }, "Take stress"),
      c.state.broken && !fate ? el("button", { class: "btn primary", onclick: () => doRally(c) }, "Rally") : null,
      c.state.dying?.active ? el("button", { class: "btn danger", onclick: () => doStabilise(c) }, "Try to save them (stabilise)") : null,
      // Ch.9: stressed out in solo play, you may rally "aided" by a memory — that roll lives on the Solo screen.
      Settings.soloMode() && c.state.resolve <= 0 ? el("a", { class: "btn", href: "#/solo" }, "Rally on a memory — Solo screen") : null,
      el("button", { class: "btn ghost", onclick: () => openRecovery(c) }, "Rest & recover")),
    critList.length ? el("div", { class: "crits" }, el("h4", { text: "Critical injuries" }),
      ...critList.map((x) => el("div", { class: "crit-row" },
        el("span", { text: x.healing && x.healing !== "—" ? `${x.name} Lasts ${String(x.healing).toLowerCase()} of story time, then press Healed.` : x.name }),
        el("button", { class: "btn tiny ghost", onclick: () => {
          Store.updateCharacter((ch) => { const t = ch.state.crits.find((y) => y.id === x.id); if (t) t.healed = true; });
          showToast(`${x.name} healed.`);
        } }, "Healed")))) : null,
    s.crit.movementFullAction ? el("p", { class: "warn small", text: "Ground movement is a full action while your leg is crushed." }) : null,
    s.altForms.length ? el("div", { class: "altform" },
      el("h4", { text: "Alternate form" }),
      ...s.altForms.map((f) => el("button", {
        class: `btn ${c.state.altForm?.active && c.state.altForm.source === f.name ? "warn" : "ghost"}`,
        onclick: () => toggleAltForm(f),
      }, c.state.altForm?.active && c.state.altForm.source === f.name ? `Revert from ${f.name}` : `Activate ${f.name}`))) : null);
}

function vitalStepper(label, value, max, kind) {
  return el("div", { class: `vital ${kind}` },
    el("span", { class: "vital-label", text: label }),
    el("div", { class: "stepper" },
      el("button", { class: "icon-btn", "aria-label": `Lose 1 ${label}`, onclick: () => {
        if (kind === "health") applyDamageFlow(1, { ignoreArmor: true });
        else Store.setVital(kind, value - 1);
      } }, "−"),
      // "9/9" alone reads as "nine slash nine, button" and says neither which track it is nor
      // that tapping opens an editor.
      el("button", {
        class: "vital-value", "aria-live": "polite",
        "aria-label": `${label} ${value} of ${max} — set ${label}`,
        title: `Set ${label}`,
        onclick: () => openVitalEditor(kind),
      }, `${value}/${max}`),
      el("button", { class: "icon-btn", "aria-label": `Regain 1 ${label}`, onclick: () => Store.setVital(kind, value + 1) }, "+")));
}

async function promptDamage() {
  const input = el("input", { class: "input", type: "number", min: "1", value: "1" });
  const ignore = el("input", { type: "checkbox" });
  const dbl = el("input", { type: "checkbox" });
  const m = modal({ title: "Take damage",
    body: el("div", {}, el("p", { text: "Armor is applied automatically." }), input,
      el("label", { class: "check" }, ignore, " Ignore armor (piercing / vulnerable)"),
      el("label", { class: "check" }, dbl, " Double damage stunt")),
    actions: [{ label: "Cancel", value: null, variant: "ghost" }, { label: "Apply", variant: "danger", onClick: () => Number(input.value) }] });
  const v = await m.promise;
  if (v) applyDamageFlow(v, { ignoreArmor: ignore.checked, doubled: dbl.checked });
}

async function promptStress() {
  const v = Number(await promptModal("How much stress?", { title: "Take stress", value: "1",
    hints: ["Stress is damage to your Resolve — fear, strain, exhaustion. It is spent to push rolls and to power some abilities.",
      "At 0 Resolve you are stressed out: you can still act, but you cannot push a roll or take stress for a power."] }));
  if (v > 0) { const c = Store.activeCharacter(); spendStress(c, v, "manual"); showToast(`${v} stress taken.`); }
}

function doRally(c) {
  const check = Roller.canRally(c);
  if (!check.ok) { showToast(check.reason, { variant: "warn" }); return; }
  Store.updateCharacter((ch) => {
    const res = Roller.rally(ch);
    if (res.ok) setTimeout(() => showRollResult(ch, res.roll), 0);
  }, { id: c.id });
}

/**
 * The one try to save a dying hero (Ch.4: medical gear and a REASON roll, once). In solo play nobody
 * else decides what a failure means, so the hero dies; with a GM it stays the GM's call.
 */
export function doStabilise(c) {
  let res = null;
  // The try was made and its result never settled (the app was closed for a long time): it stands.
  if (Settings.soloMode() && c.state.dying?.active && c.state.dying.stabiliseAttempted) { settleSaving({ sixes: 0 }, { id: c.id }); return; }
  Store.updateCharacter((ch) => { res = Roller.stabilise(ch, ch, { gearBonus: Roller.medicalGear(ch) }); }, { id: c.id });
  if (!res.ok) { showToast(res.reason, { variant: "warn" }); return; }
  showRollResult(Store.getCharacter(c.id), res.roll, { after: { name: "stabilise", id: c.id } });
}
function settleSaving(r, { id }) {
  const saved = r.sixes > 0;
  const solo = Settings.soloMode();
  const name = Store.getCharacter(id)?.identity.heroName || "Your hero";
  Store.updateCharacter((ch) => {
    // A second try at the roll (a push) can still save them.
    if (saved) ch.state.dying = { ...ch.state.dying, active: false, stabilised: true };
    else if (solo) { ch.state.dead = true; ch.state.dying = { ...ch.state.dying, active: false }; }
  }, { id });
  const text = saved ? `${name} is saved. They live.` : solo ? `Nobody could save ${name}. They die.` : `The try to save ${name} failed, and there is only one.`;
  Journal.record({ kind: "state", characterId: id, text, detail: { tag: saved ? "saved" : "died" } });
  showToast(text, { variant: saved ? "good" : "danger", timeout: 6000 });
}
whenRolled("stabilise", settleSaving);

/** Rest does nothing for the dead or the dying; say what does. Returns whether this hero can rest. */
export function canRest(c) {
  const fate = c ? Derived.fate(c) : null;
  if (!fate) return true;
  const name = c.identity.heroName || "Your hero";
  showToast(fate === "dead" ? `${name} has died. Rest cannot bring them back.` : `${name} is dying. Try to save them first.`, { variant: "danger", timeout: 6000 });
  return false;
}

function toggleAltForm(f) {
  Store.updateCharacter((ch) => {
    const active = ch.state.altForm?.active && ch.state.altForm.source === f.name;
    ch.state.altForm = { active: !active, mode: f.mode, source: f.name };
    if (!active) ch.state.resolve = Math.max(0, ch.state.resolve - 1); // transforming costs 1 stress
    const mh = Derived.maxHealth(ch), mr = Derived.maxResolve(ch);
    ch.state.health = Math.min(ch.state.health, mh);
    ch.state.resolve = Math.min(ch.state.resolve, mr);
  });
  showToast("Form changed (1 stress). Reduced scores apply while out of form.");
}

function attributesCard(c, s) {
  const grid = el("div", { class: "attr-grid" });
  for (const a of D.ATTRIBUTES) {
    const pool = Derived.attributePool(c, a.key);
    const mod = Derived.attributeModifier(c, a.key);
    grid.append(el("button", { class: "attr-card", onclick: () => rollAttribute(c, a.key) },
      el("span", { class: "attr-abbr", text: a.short }),
      el("span", { class: "attr-score", text: String(s.attributes[a.key]) }),
      el("span", { class: "attr-desc", text: D.SCORE_DESCRIPTIONS[s.attributes[a.key]] }),
      mod ? el("span", { class: "attr-mod warn", text: `${mod > 0 ? "+" : ""}${mod} → ${pool} dice` }) : el("span", { class: "attr-mod", text: `${pool} dice` })));
  }
  return el("section", { class: "card" },
    el("h3", { text: "Attributes" }),
    helpPanel(["Your six attributes are your dice pools. Tap one to roll it — pool size equals the score, and a single 6 succeeds.", "Critical injuries and active conditions are already subtracted from the number of dice shown; a pool never drops below 1.", "Attack opens the four attack types, each rolling the attribute the rules require."]),
    el("p", { class: "muted small", text: "Tap to roll. Critical injuries and conditions are applied automatically." }),
    el("div", { class: "attr-hex" }, attributeHex(s.attributes, 12,
      D.ATTRIBUTES.map((a) => `${a.name} ${s.attributes[a.key]}`).join(", "))),
    grid,
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => openAttackDialog(c) }, "Attack"),
      el("button", { class: "btn", onclick: () => openAttributeGuide(c) }, "Which one do I roll?"),
      el("button", { class: "btn ghost", onclick: () => openBanter(c) }, "Action banter")));
}

/**
 * "Which attribute do I roll?" — the six, each with its live pool, what it covers, and the uses
 * the rules actually define. Expand one to read them, then roll it without leaving the dialog.
 * This is the answer to being stuck mid-scene, so it opens from the Sheet and from the Solo screen.
 */
/** What each score is for, in the words a newcomer would use. */
const PLAIN_ATTR = { fighting: "hit, grab or block up close", agility: "dodge, sneak, shoot, balance", strength: "lift, break, hold on",
  reason: "work it out, fix, first aid", intuition: "notice, search, sense danger", presence: "persuade, scare, stay calm" };

export function openAttributeGuide(c = Store.activeCharacter()) {
  if (!c) { showToast("No hero yet.", { variant: "warn" }); return null; }
  const body = el("div", { class: "attr-guide" },
    el("p", { class: "small", text: "Tap the one that fits what your hero is trying. One 6 and it works; each extra 6 adds something good. No 6: it fails, and the story goes on." }));

  for (const a of D.ATTRIBUTES) {
    const pool = Derived.attributePool(c, a.key);
    const mod = Derived.attributeModifier(c, a.key);
    const use = D.ATTRIBUTE_USES[a.key];
    const detail = el("details", { class: "attr-use" },
      el("summary", { "data-bot": "attr-pick", "data-bot-attr": a.key, "data-bot-pool": pool },
        el("span", { class: "attr-use-name" }, a.name, el("small", { text: PLAIN_ATTR[a.key] })),
        el("span", { class: "attr-use-pool", text: `${pool} dice` }),
        mod ? el("span", { class: "attr-use-mod warn", text: `${mod > 0 ? "+" : ""}${mod}` }) : null),
      el("p", { class: "attr-use-when", text: use.when }),
      el("ul", { class: "small" }, ...use.uses.map((u) => el("li", {},
        u.text, " ",
        el("a", { class: "rules-link", href: `#/rules/${u.rule}` }, "rules")))),
      el("div", { class: "row-actions" },
        el("button", { class: "btn primary", "data-bot": "attr-roll", "data-bot-attr": a.key, onclick: () => { m.close(); rollAttribute(c, a.key); } }, `Roll ${a.name}`)));
    // Opened near the foot of the list, its Roll button sat under the edge of the screen.
    detail.addEventListener("toggle", () => { if (detail.open) detail.scrollIntoView?.({ block: "center" }); });
    body.append(detail);
  }

  const m = modal({ title: "Which attribute do I roll?", body, size: "wide",
    actions: [{ label: "Close", variant: "ghost" }] });
  return m;
}

/**
 * Never ask a newcomer for a number they have no way of knowing. "The target's PRESENCE score?"
 * is unanswerable unless you own the book; this offers the book's own 1-12 scale in words, the
 * option to read it off any Ch.6 profile, and a typed number for anyone who does know.
 * Returns a number, or null if cancelled.
 */
export async function askAttributeScore(attrKey, { title = "How good are they?", who = "them" } = {}) {
  const attr = D.ATTRIBUTES.find((a) => a.key === attrKey);
  const label = attr ? attr.name : String(attrKey).toUpperCase();
  const rung = (n, text) => ({ label: `${text} — ${n}`, hint: `${D.SCORE_DESCRIPTIONS[n]}. Rolls ${n} dice.`, value: n });
  const pick = await chooseModal(`${label} — how good is ${who}?`, [
    rung(2, "An ordinary person"),
    rung(3, "Trained at this"),
    rung(4, "Dangerous"),
    rung(5, "Elite"),
    rung(7, "Superhuman"),
    { label: "Look it up on an NPC", hint: `Read ${label} straight off a Chapter 6 profile`, value: "__npc" },
    { label: "I know the number", hint: "Type it in", value: "__type" },
  ], { allowCancel: true });
  if (pick === null || pick === undefined) return null;

  if (pick === "__npc") {
    const chosen = await chooseModal(`${label} — pick the profile`, NPC_PROFILES
      .filter((p) => p.attrs && p.attrs[attrKey])
      .map((p) => ({ label: p.name, hint: `${label} ${p.attrs[attrKey]}${p.minion ? " · minions" : ""}`, value: p.name })));
    if (!chosen) return null;
    const profile = NPC_PROFILES.find((p) => p.name === chosen);
    return profile?.attrs?.[attrKey] || null;
  }
  if (pick === "__type") {
    const n = Number(await promptModal(`${label} score?`, { title,
      value: "3", hints: ["The scale runs 1 to 12. An untrained person is 2, and 6 or more is superhuman."] }));
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return Number(pick);
}

export async function rollAttribute(c, attr, opts = {}) {
  const help = opts.help !== undefined ? opts.help : await askHelp(attr);
  if (help === null) return null;                       // the player backed out of the roll
  const manual = Settings.manualDice() ? await askManualFaces() : null;
  const r = Roller.roll(c, attr, `${attr.toUpperCase()} roll`, { ...opts, help, manualFaces: manual });
  showRollResult(c, r);
  return r;
}

/**
 * Who could plausibly be helping right now: allies on the action-scene board, or a solo ally
 * group that still has people in it. Alone, the question is never asked — a hero rolling by
 * themselves should not be interrogated about helpers who do not exist.
 */
function helpersAvailable() {
  const combat = Store.getCombat();
  const onBoard = (combat?.combatants || []).filter((c) => c.side === "hero" && c.health > 0).length;
  if (onBoard > 1) return true;
  try {
    const solo = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}solo`) || "{}");
    return (solo.allies || []).some((a) => (a.rung ?? a.step ?? 1) > 0);
  } catch { return false; }
}

/**
 * Help (§3.1): up to three allies at +1 die each, or +2 from a Supportive one. `buildPool` has
 * always accepted this and no caller ever passed it, so the rule was implemented and unreachable
 * — nowhere in the app could a hero take a die from someone helping them.
 */
export async function askHelp(attr) {
  if (!helpersAvailable()) return 0;             // nobody to help; do not ask
  const pick = await chooseModal(`Is anyone helping with this ${attr.toUpperCase()} roll?`, [
    { label: "No — rolling alone", hint: "Just your own dice", value: "0" },
    { label: "One ally helping", hint: "+1 die", value: "1" },
    { label: "Two allies helping", hint: "+2 dice", value: "2" },
    { label: "Three allies helping", hint: "+3 dice — the most the rules allow", value: "3" },
    { label: "A Supportive ally", hint: "+2 dice from one helper with the Supportive talent", value: "2" },
  ]);
  if (pick === null || pick === undefined) return null;
  return Number(pick) || 0;
}

async function openAttackDialog(c) {
  const kind = await chooseModal("What kind of attack?", [
    { label: "Slugfest (FIGHTING)", hint: "Same zone, full action", value: "slugfest" },
    { label: "Shooting (AGILITY)", hint: "At range, full action", value: "shooting" },
    { label: "Charge (STRENGTH)", hint: "Full + quick action, cannot be blocked", value: "charge" },
    { label: "Grapple (FIGHTING)", hint: "Blockable, no weapon", value: "grapple" },
  ]);
  if (!kind) return;
  const weapons = R.weaponItems(c.inventory.items);
  let weapon = null;
  if (weapons.length) {
    const pick = await chooseModal("Weapon?", [{ label: "Unarmed / powers", value: null },
      ...weapons.map((w) => ({ label: w.name, hint: `Bonus +${w.bonus || 0}, Damage ${w.damage || "—"}`, value: w.name }))]);
    weapon = weapons.find((w) => w.name === pick) || null;
  }
  const huge = await confirmModal("Is the target a huge creature?", { title: "Target", confirmLabel: "Huge creature", cancelLabel: "Normal target" });

  // The defence is declared BEFORE the attacker rolls (§3.2) — so it is asked for here, not after.
  const kindDef = Roller.ATTACK_KINDS[kind];
  const defKind = kindDef.blockable ? "block" : kindDef.dodgeable ? "dodge" : null;
  let defence = null;
  if (defKind && !huge) {
    const declared = await confirmModal(
      defKind === "block"
        ? "Declared before you roll: does the target spend a quick action to block? Each defender 6 cancels one of yours, and extra 6s become a counterattack."
        : "Declared before you roll: does the target spend a quick action to dodge? Each defender 6 cancels one of yours, and extra 6s let them move a zone each.",
      { title: defKind === "block" ? "Block?" : "Dodge?", confirmLabel: defKind === "block" ? "They block" : "They dodge", cancelLabel: "No defence" });
    if (declared) {
      const n = await askAttributeScore(defKind === "block" ? "fighting" : "agility",
        { title: "Defender", who: "the defender" });
      if (n > 0) defence = { kind: defKind, dice: n };
    }
  }

  const manual = Settings.manualDice() ? await askManualFaces() : null;
  const r = Roller.makeAttack(c, kind, { weapon, huge, manualFaces: manual });
  let resolved = null;
  if (defence) {
    const dr = Roller.rollRaw(defence.dice, defence.kind === "block" ? "Block (FIGHTING)" : "Dodge (AGILITY)", { pushable: false });
    resolved = { ...defence, roll: dr, ...(defence.kind === "block" ? Roller.resolveBlock(r, dr) : Roller.resolveDodge(r, dr)) };
  }
  showAttackResult(c, r, { huge, defence: resolved });
}

export function showAttackResult(c, r, { huge = false, defence = null } = {}) {
  const stunts = r.meta.stunts || [];
  const effective = defence ? defence.remainingSixes : r.sixes;
  const available = Math.max(0, effective - 1);
  const body = el("div", {},
    el("div", { class: "dice-row" }, ...r.dice.map((v, i) => dieEl(v, i))),
    defence ? el("div", {},
      el("p", { class: "muted small", text: `${defence.kind === "block" ? "Block" : "Dodge"}: ${defence.roll.sixes} six${defence.roll.sixes === 1 ? "" : "es"} cancelling yours.` }),
      el("div", { class: "dice-row" }, ...defence.roll.dice.map((v, i) => dieEl(v, i)))) : null,
    el("p", { class: `outcome ${effective ? "good" : "bad"}`, text: effective ? `Hit — ${r.meta.damage} damage (${r.meta.damageSource})` : defence ? `Stopped — the ${defence.kind} cancelled it` : "Miss" }),
    effective ? el("p", { class: "muted", text: `${available} stunt${available === 1 ? "" : "s"} available. Knockback, Bang Heads and Slam deal half your base STRENGTH (${Roller.stuntDamage(c)}), not Slugfest Damage.` }) : null,
    defence?.note ? el("p", { class: "warn", text: defence.note }) : null,
    huge ? el("p", { class: "warn small", text: "Huge creature: Knockback, Stun, Slam, Suppressed and Deadly Hit are unavailable, and it cannot be grappled." }) : null,
    el("div", { class: "stunt-list" }, ...stunts.map((s) => el("details", {}, el("summary", { text: s.name }), el("p", { text: s.desc })))),
    el("p", { class: "cite" }, el("a", { href: "#/rules/stunts", class: "rules-link" }, "Rules: Stunts")));
  const pushCheck = Roller.canPush(c, r);
  if (pushCheck.ok) body.append(pushNote(r, c.state.resolve));
  const actions = [{ label: "Done", variant: "primary" }];
  if (pushCheck.ok) actions.unshift({ label: PUSH_LABEL, variant: "warn", keepOpen: true, onClick: async (close) => {
    const manual = Settings.manualDice() ? await askManualFaces() : null;
    const res = Roller.pushRoll(c, r, manual);
    if (!res.ok) { showToast(res.reason, { variant: "warn" }); return; }
    await chargePush(c, res.stress, "pushing the attack");
    close();
    // The push re-rolls the attack; the declared defence stands and is re-resolved against it.
    const again = defence
      ? { ...defence, ...(defence.kind === "block" ? Roller.resolveBlock(r, defence.roll) : Roller.resolveDodge(r, defence.roll)) }
      : null;
    showAttackResult(Store.activeCharacter(), r, { huge, defence: again });
  } });
  announce(effective ? `Hit for ${r.meta.damage}.` : "Miss.");
  return modal({ title: r.label, body, actions });
}

async function openBanter(c) {
  const p = await askAttributeScore("presence", { title: "Action banter", who: "your target" });
  if (!p) return;
  const res = Roller.banter(c, p);
  if (!res.ok) { showToast(res.reason, { variant: "warn" }); return; }
  modal({ title: "Action banter",
    body: el("div", {},
      el("div", { class: "dice-row" }, ...res.roll.dice.map((v, i) => dieEl(v, i))),
      el("p", { text: `You rolled ${res.roll.sixes} successes against ${res.opposing.sixes}.` }),
      el("p", { class: res.stress ? "good" : "bad", text: res.stress ? `The target takes ${res.stress} stress.` : "No effect this round." }),
      el("p", { class: "muted small", text: "One banter per target per round; it never works on huge creatures." })),
    actions: [{ label: "Done", variant: "primary" }] });
}

function rollReputation(c) {
  const res = Roller.rollReputation(c);
  modal({ title: "Reputation",
    body: el("div", {},
      res.roll ? el("div", { class: "dice-row" }, ...res.roll.dice.map((v) => el("span", { class: `die ${v === 6 ? "six" : ""}`, text: String(v) }))) : null,
      el("p", { class: res.recognised ? "good" : "muted", text: res.note }),
      el("p", { class: "muted small", text: "This is not an attribute roll and cannot be pushed." })),
    actions: [{ label: "Done", variant: "primary" }] });
}

/* ---------------------------------------------------------------- powers, talents, drawbacks */

function powersCard(c) {
  const list = el("div", { class: "power-list" });
  for (const p of c.powers || []) {
    const def = R.findPower(p.name);
    list.append(el("button", { class: "power-row", "data-type": def?.type || "", onclick: () => usePower(c, p) },
      def?.type ? el("span", { class: "ptype", title: def.type }, icon(iconFor(def.type), { size: 22 }), el("span", { class: "ptype-name", text: def.type })) : null,
      el("div", { class: "power-main" },
        el("strong", { text: R.powerDisplayName(p) }),
        def ? el("p", { class: "muted small", text: def.summary.slice(0, 140) + (def.summary.length > 140 ? "…" : "") }) : el("p", { class: "warn small", text: p.note || "Not in the rules library." }),
        (p.boosts || []).length ? el("p", { class: "small", text: `Boosts: ${p.boosts.join(", ")}` }) : null,
        (p.limits || []).length ? el("p", { class: "small warn", text: `Limits: ${p.limits.join(", ")}` }) : null),
      el("span", { class: "tap-hint" }, "Use ", icon("chevron", { size: 12 }))));
  }
  if (!(c.powers || []).length) list.append(el("p", { class: "muted", text: "No powers recorded." }));
  return el("section", { class: "card" }, el("h3", { text: `Powers (${(c.powers || []).length})` }), list);
}

function talentsCard(c) {
  const list = el("div", { class: "chiprow" });
  for (const t of c.talents || []) {
    const def = R.findTalent(t.name);
    // A subject-bearing talent is meaningless unnamed, and old saves predate the wizard asking.
    const subject = t.subject || R.talentSubject(t.name);
    const label = (subject ? `${R.findTalent(t.name)?.name || t.name} (${subject})` : t.name) + (t.rank > 1 ? ` ×${t.rank}` : "");
    list.append(el("button", { class: "chip selectable", title: def?.desc || "", onclick: () => useTalent(c, t.name) }, label));
    if (def?.needsSubject && !subject) {
      list.append(el("button", { class: "chip warn", title: "This talent only works inside a chosen subject.",
        onclick: async () => {
          const pick = await askTalentSubject(def.name);
          if (!pick) return;
          Store.updateCharacter((ch) => { const x = ch.talents.find((y) => y.name === t.name); if (x) x.subject = pick; });
          showToast(`${def.name}: ${pick}`, { variant: "good" });
        } }, "Choose a subject"));
    }
  }
  if (!(c.talents || []).length) list.append(el("span", { class: "muted", text: "No talents." }));
  return el("section", { class: "card" }, el("h3", { text: "Talents" }),
    el("p", { class: "muted small", text: "What your hero is especially good at. Tap one to read or use it. Those that always work are already counted in your dice." }), list);
}

function drawbacksCard(c) {
  if (!(c.drawbacks || []).length) return el("span", {});
  return el("section", { class: "card" }, el("h3", { text: "Drawbacks" }),
    ...c.drawbacks.map((d) => {
      const def = R.findDrawback(d.name);
      return el("details", { class: "drawback" }, el("summary", { text: d.name }),
        el("p", { text: def?.desc || d.detail || "" }),
        d.detail && def ? el("p", { class: "muted small", text: d.detail }) : null,
        el("button", { class: "btn tiny ghost", onclick: async () => {
          const detail = await promptModal("Define the specifics for this drawback.", { title: d.name, value: d.detail || "" });
          if (detail !== null) Store.updateCharacter((ch) => { const t = ch.drawbacks.find((x) => x.name === d.name); if (t) t.detail = detail; });
        } }, "Define"));
    }));
}

function conditionsCard(c) {
  const grid = el("div", { class: "chiprow" });
  for (const cond of D.CONDITIONS) {
    if (cond.key === "broken" || cond.key === "stressedOut") continue;
    const on = !!c.state.conditions[cond.key];
    grid.append(el("button", { class: `chip selectable cond-chip ${on ? "selected warn" : ""}`, title: cond.desc, onclick: () => {
      Store.updateCharacter((ch) => { ch.state.conditions[cond.key] = !on; if (on && cond.key === "afflicted") ch.state.conditions.afflictedPotent = false; });
      showToast(on ? `${cond.name} cleared.` : `${cond.name}: ${cond.desc}`, { timeout: 5000 });
    } }, iconFor(cond.key) ? icon(iconFor(cond.key), { size: 16 }) : null, cond.name));
  }
  const pen = Derived.conditionPenalty(c);
  return el("section", { class: "card" },
    el("h3", { text: "Conditions" }),
    helpPanel(["Temporary states from powers, stunts and hazards. Tap to toggle one on or off.", "Anything with a dice penalty is applied automatically to every affected roll — you do not subtract it yourself.", "Afflicted is the heaviest: −3 dice (−4 if Potent) to all attribute rolls, including the PRESENCE roll to shake it off."]),
    grid,
    pen.notes.length ? el("p", { class: "warn small", text: pen.notes.join(" · ") }) : el("p", { class: "muted small", text: "No conditions active." }),
    c.state.conditions.afflicted ? el("button", { class: "btn", onclick: () => shakeOffAffliction(c) }, "Shake off (PRESENCE, no action)") : null);
}

async function shakeOffAffliction(c) {
  const manual = Settings.manualDice() ? await askManualFaces() : null;
  const r = Roller.roll(c, "presence", "Shake off Affliction", { manualFaces: manual, passive: false });
  if (r.sixes > 0) {
    Store.updateCharacter((ch) => { ch.state.conditions.afflicted = false; ch.state.conditions.afflictedPotent = false; });
    showToast("Affliction shaken off.", { variant: "good" });
  } else showToast("Still afflicted — one attempt per round, on your own turn.", { variant: "warn" });
  showRollResult(c, r);
}

/* ---------------------------------------------------------------- inventory & purchases */

function inventoryCard(c, s) {
  const list = el("div", { class: "inv-list" });
  for (const item of c.inventory.items || []) {
    list.append(el("div", { class: `inv-row ${item.equipped ? "equipped" : ""}` },
      el("div", {},
        el("strong", { text: `${item.name}${item.qty > 1 ? ` ×${item.qty}` : ""}` }),
        el("p", { class: "muted small", text: [
          item.bonus ? `Bonus +${item.bonus}` : null,
          item.damage ? `Damage ${item.damage}` : null,
          item.range ? `Range ${Array.isArray(item.range) ? item.range.join("/") : item.range}` : null,
          item.armor ? `Armor ${item.armor}` : null,
          (item.features || []).join(", ") || null,
          item.note || null,
        ].filter(Boolean).join(" · ") })),
      el("div", { class: "chosen-actions" },
        (item.armor || item.damage) ? el("button", { class: "btn tiny", onclick: () => {
          Store.updateCharacter((ch) => { const t = ch.inventory.items.find((x) => x.id === item.id); if (t) t.equipped = !t.equipped; });
        } }, item.equipped ? "Unequip" : "Equip") : null,
        el("button", { class: "btn tiny danger", onclick: () => {
          // A bought item can cost a roll to get back; keep it one tap away.
          let at = -1;
          Store.updateCharacter((ch) => { at = ch.inventory.items.findIndex((x) => x.id === item.id); ch.inventory.items = ch.inventory.items.filter((x) => x.id !== item.id); });
          showToast(`${item.name} dropped.`, { action: { label: "Undo", onClick: () =>
            Store.updateCharacter((ch) => { ch.inventory.items.splice(Math.max(0, at), 0, item); }) } });
        } }, "Drop"))));
  }
  if (!(c.inventory.items || []).length) list.append(el("p", { class: "muted", text: "Nothing carried. You don't add up weight in this game: carry what makes sense." }));

  return el("section", { class: "card" },
    el("h3", { text: "Gear" }),
    helpPanel(["What you are carrying. This game has no encumbrance — the GM simply disallows the absurd.", "Buying compares your Resources against an item's Cost: higher buys it outright, equal needs a roll of at least one 6, lower needs a loan.", "Restricted items need the Streetwise talent no matter how wealthy you are."]),
    el("p", { class: "stat-line", text: `Resources ${s.resources} — ${D.STANDARD_OF_LIVING[s.resources]}` }),
    c.state.loan ? el("div", { class: "loan-line" },
      el("p", { class: "warn small", text: `Repaying a loan: Resources are 1 step lower for ${c.state.loan.steps === 2 ? "a few months" : "a few weeks"}.` }),
      el("button", { class: "btn tiny", onclick: () => {
        Store.updateCharacter((ch) => { ch.state.loan = null; }, { id: c.id });
        showToast("Loan over — Resources back up a step.", { variant: "good" });
      } }, "That time has passed — end the loan")) : null,
    list,
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => openGearCatalogue(c) }, "Buy / add gear"),
      el("button", { class: "btn ghost", onclick: () => openPriceList() }, "Price list")));
}

async function openGearCatalogue(c) {
  const items = R.allGear();
  const search = el("input", { class: "input", type: "search", placeholder: "Search gear, weapons, vehicles…" });
  const list = el("div", { class: "gear-list" });
  const body = el("div", {}, search, list);
  const m = modal({ title: "Gear", body, size: "wide", actions: [{ label: "Close", variant: "ghost" }] });
  // Each row says up front whether this hero can get it, so a first-timer is not left tapping
  // items one by one to find out (§3.16: higher Resources automatic, equal a roll, lower a loan).
  const res = Derived.resources(c);
  const streetwise = R.hasTalent(c, "Streetwise");
  const verdict = (item) => {
    if (!item.cost) return { text: "Free to add", cls: "good" };
    const chk = R.purchaseCheck({ resources: res, cost: item.cost, restricted: !!item.restricted, streetwise });
    return { automatic: { text: "You can afford it", cls: "good" }, roll: { text: "Needs a lucky roll", cls: "" },
      unaffordable: { text: "Needs a loan", cls: "warn" }, restricted: { text: "Needs Streetwise", cls: "warn" } }[chk.mode]
      || { text: "", cls: "" };
  };
  const draw = () => {
    clear(list);
    const q = search.value.trim().toLowerCase();
    let shown = 0;
    for (const item of items) {
      if (q && !item.name.toLowerCase().includes(q) && !item.category.toLowerCase().includes(q)) continue;
      shown++;
      const v = verdict(item);
      list.append(el("button", { class: "gear-row", onclick: () => { m.close(); attemptPurchase(c, item); } },
        el("div", {}, el("strong", { text: item.name }),
          el("p", { class: "muted small", text: [item.category, item.cost ? `Cost ${item.cost}` : null, item.restricted ? "Restricted" : null,
            item.damage ? `Damage ${item.damage}` : null, item.armor ? `Armor ${item.armor}` : null,
            item.durability !== undefined ? `Durability ${item.durability}` : null,
            (item.features || []).join(", ") || null, item.note || null].filter(Boolean).join(" · ") }),
          v.text ? el("span", { class: `chip tiny gear-verdict ${v.cls}`, text: v.text }) : null),
        el("span", { class: "tap-hint" }, "Buy ", icon("chevron", { size: 12 }))));
    }
    if (!shown) list.append(el("p", { class: "muted", text: `Nothing matches "${search.value}". Try a shorter word, or clear the search to see everything.` }));
  };
  search.addEventListener("input", draw);
  draw();
}

async function attemptPurchase(c, item) {
  if (!item.cost) { addItem(c, item); showToast(`${item.name} added.`); return; }
  const res = Derived.resources(c);
  const check = R.purchaseCheck({ resources: res, cost: item.cost, restricted: !!item.restricted, streetwise: R.hasTalent(c, "Streetwise") });
  // Offer only the loans that are legal for this hero AND reach the Cost; a button that can only
  // refuse is a dead end.
  const loans = check.mode === "unaffordable" ? [1, 2].filter((l) => {
    const k = R.purchaseCheck({ resources: res, cost: item.cost, restricted: !!item.restricted, streetwise: R.hasTalent(c, "Streetwise"), loan: l });
    return k.allowed;
  }) : [];
  const biggest = R.purchaseCheck({ resources: res, cost: item.cost, restricted: false, streetwise: R.hasTalent(c, "Streetwise"), loan: 2 });
  const noLoan = check.mode === "unaffordable" && !loans.length
    ? (biggest.mode === "noLoan" ? biggest.reason : "Even the largest loan (+2) does not reach this Cost — it is out of reach for now.")
    : null;
  const body = el("div", {},
    el("p", { text: `${item.name} — Cost ${item.cost}. Your Resources: ${res}.` }),
    el("p", { class: check.allowed ? "muted" : "warn", text: check.reason }),
    loans.length ? el("p", { class: "muted small", text: "A loan adds to what you can spend now, but drops your Resources one step for a few weeks (+1) or a few months (+2). If the loan only matches the Cost you still roll." }) : null,
    noLoan ? el("p", { class: "warn small", text: noLoan }) : null,
    el("p", { class: "cite" }, el("a", { href: "#/rules/resources", class: "rules-link" }, "Rules: Resources and purchases")));
  const actions = [{ label: "Cancel", value: null, variant: "ghost" }];
  if (check.allowed) actions.push({ label: check.mode === "automatic" ? "Take it" : "Roll Resources", variant: "primary", value: "buy" });
  else for (const l of loans) actions.push({ label: l === 1 ? "Borrow (+1, a few weeks)" : "Borrow more (+2, a few months)", variant: "warn", value: `loan${l}` });
  const choice = await modal({ title: "Purchase", body, actions }).promise;
  if (!choice) return;
  const loan = choice === "loan1" ? 1 : choice === "loan2" ? 2 : 0;
  // A roll is needed when Resources (with any loan) only equal the Cost; others may add dice then.
  const rolling = R.purchaseCheck({ resources: res, cost: item.cost, restricted: !!item.restricted, streetwise: R.hasTalent(c, "Streetwise"), loan }).mode === "roll";
  const pooledDice = rolling ? await askPooledDice(c) : 0;
  if (pooledDice === null) return;
  const result = Roller.purchase(c, item, { loan, pooledDice });
  if (!result.ok) { showToast(result.reason, { variant: "warn" }); return; }
  if (result.success) { addItem(c, item); showToast(`${item.name} acquired.`, { variant: "good" }); if (loan) applyLoan(c, loan); return; }
  const tryBarter = await confirmModal("The purchase failed. Make one PRESENCE roll to barter?", { title: "Barter?", confirmLabel: "Barter" });
  if (!tryBarter) return;
  const b = Roller.barter(c, item);
  if (b.success) { addItem(c, item); showToast(`${item.name} acquired after haggling.`, { variant: "good" }); if (loan) applyLoan(c, loan); }
  else showToast("Both rolls failed — you cannot try to buy that item again for a few days.", { variant: "danger" });
}

function applyLoan(c, loan) {
  // The step is recorded as a loan, not written into the base, so it can end (state.loan).
  Store.updateCharacter((ch) => { ch.state.loan = { steps: loan, at: Date.now() }; }, { id: c.id });
  showToast(`Loan taken: Resources drop 1 step for ${loan === 1 ? "a few weeks" : "a few months"}. End it on the Hero tab when that time has passed.`, { variant: "warn", timeout: 7000 });
}

/** Ask who is chipping in: other heroes add dice equal to their own Resources (Ch.4 pooling rule). */
async function askPooledDice(c) {
  const others = Store.listCharacters().filter((x) => x.id !== c.id);
  const pick = await chooseModal("Is anyone chipping in?", [
    { label: "Just me", hint: "Roll your own Resources dice", value: "none" },
    ...others.map((o) => ({ label: `With ${o.identity.heroName || o.identity.realName || "a teammate"}`, hint: `+${Derived.resources(o)} dice (their Resources)`, value: `hero:${o.id}` })),
    { label: "Someone else chips in", hint: "An ally or contact adds dice equal to their Resources", value: "other" },
  ]);
  if (pick === null || pick === undefined) return null;
  if (pick === "none") return 0;
  if (pick === "other") {
    const n = Number(await promptModal("How many dice do they add? (their Resources score)", { title: "Chipping in", value: "2",
      hints: ["Their Resources score, from 1 (destitute) to 8 (opulent)."] }));
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.floor(n)) : 0;
  }
  const o = others.find((x) => `hero:${x.id}` === pick);
  return o ? Derived.resources(o) : 0;
}

function addItem(c, item) {
  Store.updateCharacter((ch) => {
    ch.inventory.items.push({
      id: uid("item"), name: item.name, qty: 1, equipped: false,
      bonus: item.bonus || 0, damage: item.damage || 0, range: item.range || null,
      armor: item.armor || 0, features: item.features || [], note: item.note || "", cost: item.cost || 0,
    });
  }, { id: c.id });
}

function openPriceList() {
  modal({ title: "Price list",
    body: el("div", {}, ...Object.entries(D.PRICE_LADDER).map(([cost, items]) =>
      el("p", {}, el("strong", { text: `Cost ${cost}: ` }), items))),
    actions: [{ label: "Close", variant: "ghost" }] });
}

/* ---------------------------------------------------------------- notes */

function notesCard(c) {
  const ta = el("textarea", { class: "input", rows: 5, placeholder: "Notes, contacts, leads…" });
  ta.value = c.notes || "";
  ta.addEventListener("change", () => Store.updateCharacter((ch) => { ch.notes = ta.value; }));
  return el("section", { class: "card" }, el("h3", { text: "Notes" }),
    el("p", { class: "muted small", text: "Anything you want to remember about this hero — contacts, leads, promises made. Saved as you type, and included in the JSON backup." }),
    ta,
    // Notes are what you keep; the journal is what happened. They belong a tap apart.
    el("div", { class: "row-actions" },
      el("a", { class: "btn ghost", href: "#/journal" }, "Open the journal"),
      el("button", { class: "btn ghost", onclick: () => quickJournal(c) }, "Write a journal entry")));
}

/* ---------------------------------------------------------------- rest & recovery */

export function openRecovery(c) {
  if (!canRest(c)) return null;
  const s = Derived.summary(c);
  const body = el("div", {},
    el("p", { class: "muted", text: "Health returns after an action scene; Resolve returns in a social scene." }),
    el("table", { class: "data-table" },
      el("tr", {}, el("th", { text: "Time" }), el("th", { text: "Health" }), el("th", { text: "Resolve" })),
      ...D.RECOVERY.map((r) => el("tr", {}, el("td", { text: r.span }), el("td", { text: r.health }), el("td", { text: r.resolve })))),
    // Ordered by time span, exactly like the table above it: round → minutes → hours.
    el("p", { class: "stage-label", text: "An action round" }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => {
        const r = Roller.roll(c, "presence", "Recover Resolve");
        Store.updateCharacter((ch) => { ch.state.resolve = Math.min(Derived.maxResolve(ch), ch.state.resolve + r.sixes); });
        showToast(r.sixes ? `Full action: ${r.sixes} Resolve recovered.` : "No 6s — no Resolve recovered.");
      } }, "Full action: PRESENCE roll, 1 Resolve per 6")),
    el("p", { class: "stage-label", text: "A few minutes" }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => {
        Store.updateCharacter((ch) => { ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + Derived.effectiveAttributes(ch).strength); ch.state.broken = ch.state.health <= 0; });
        showToast(`Health restored equal to your STRENGTH (${s.attributes.strength}).`);
      } }, "After the action scene: Health = STRENGTH"),
      el("button", { class: "btn", onclick: () => {
        Store.updateCharacter((ch) => { ch.state.resolve = Math.min(Derived.maxResolve(ch), ch.state.resolve + Derived.effectiveAttributes(ch).presence); });
        showToast(`Social scene: Resolve restored equal to your PRESENCE (${s.attributes.presence}).`);
      } }, "Social scene: Resolve = PRESENCE")),
    el("p", { class: "stage-label", text: "A few hours" }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn", onclick: () => {
        Store.updateCharacter((ch) => { ch.state.health = Derived.maxHealth(ch); ch.state.broken = false; });
        showToast("All Health restored after a few hours' rest.");
      } }, "Rest: all Health"),
      el("button", { class: "btn", onclick: () => {
        Store.updateCharacter((ch) => { ch.state.resolve = Derived.maxResolve(ch); });
        showToast("All Resolve restored after a long social scene.");
      } }, "Social scene with a break: all Resolve")),
    el("p", { class: "muted small", text: "Recovering all your Health does not remove critical injuries — those heal on their own schedule." }),
    el("p", { class: "cite" }, el("a", { href: "#/rules/recovery", class: "rules-link" }, "Rules: Recovery")));
  return modal({ title: "Rest & recovery", body, actions: [{ label: "Close", variant: "ghost" }] });
}

/* ---------------------------------------------------------------- karma */

/**
 * Buying a base upgrade after creation (§3.8): 10 karma, 20 if nobody on the team meets the
 * upgrade's Resources or occupation prerequisite. Prerequisites that are OTHER upgrades can never
 * be bought around, so those are refused outright rather than sold at double.
 */
export async function buyBaseUpgrade(redraw) {
  const team = Store.getTeam();
  if (!team) return;
  const owned = (team.base.upgrades || []);
  const options = D.BASE_UPGRADES.map((u) => {
    const have = owned.filter((x) => x.name === u.name).length;
    const cost = Store.baseUpgradeCost(u.name);
    const blocked = !Store.upgradePrereqSatisfied(u.name);
    const maxed = have >= (u.repeat || 1);
    return {
      label: u.name + (have ? ` ×${have}` : ""),
      hint: blocked ? `Needs ${u.prereq} first` : maxed ? "Already at its limit"
        : `${cost} karma${cost > D.KARMA.costs.baseUpgrade ? " — nobody meets the prerequisite" : ""} · ${u.desc}`,
      value: (blocked || maxed) ? null : u.name,
    };
  }).filter((o) => o.value);
  if (!options.length) { showToast("Nothing left to buy for this base.", { variant: "warn" }); return; }

  const pick = await chooseModal("Which upgrade?", options);
  if (!pick) return;
  const cost = Store.baseUpgradeCost(pick);

  // The team may pool karma, so any hero with enough can pay for it.
  const payers = Store.listCharacters().filter((x) => x.state.karma >= cost && x.state.session.spendUnlocked);
  if (!payers.length) {
    showToast(`Nobody can pay ${cost} karma right now — spending is only open between sessions.`, { variant: "warn", timeout: 6000 });
    return;
  }
  const payerId = payers.length === 1 ? payers[0].id : await chooseModal("Who pays? The team may pool karma.",
    payers.map((x) => ({ label: x.identity.heroName || x.identity.realName || "Hero", hint: `${x.state.karma} karma`, value: x.id })));
  if (!payerId) return;

  let msg = null;
  Store.updateCharacter((ch) => {
    const res = Store.karmaSpend(ch, { kind: "baseUpgrade", label: `Base upgrade: ${pick}`, cost });
    if (!res.ok) msg = res.reason;
  }, { id: payerId });
  if (msg) { showToast(msg, { variant: "warn", timeout: 6000 }); return; }

  team.base.upgrades = [...(team.base.upgrades || []), { name: pick, at: Date.now() }];
  Store.saveTeam(team);
  Journal.record({ kind: "state", text: `Base upgrade bought: ${pick} (${cost} karma)` });
  showToast(`${pick} added to the base. Installing it takes at least a day of work.`, { variant: "good", timeout: 6000 });
  if (redraw) redraw();
}

export function openKarma(c) {
  const body = el("div", { class: "karma-panel" });
  const draw = () => {
    clear(body);
    const ch = Store.activeCharacter();
    body.append(
      el("p", { class: "stat-line", text: `Karma: ${ch.state.karma}${ch.state.session.spendUnlocked ? " · spending unlocked" : " · spending locked until the session ends"}` }),
      // Say how to unlock it, in the words of the mode being played.
      ch.state.session.spendUnlocked ? "" : el("p", { class: "muted small" }, Settings.soloMode()
        ? "Karma is spent between issues: close the crisis, then Head home. "
        : "Karma is spent between sessions. Use End session on Home when tonight's game is over. ",
        el("a", { class: "rules-link karma-unlock", href: Settings.soloMode() ? "#/solo" : "#/home" },
          Settings.soloMode() ? "Go to the Solo screen →" : "Go to the session controls →")),
      el("h4", { class: "section", text: "Spend karma" }),
      el("div", { class: "chiprow column" },
        spendButton(`One more point in an attribute, up to ${R.findRank(ch.identity.rank)?.attrMax || "your rank's limit"}`, D.KARMA.costs.attributeStep, "attribute"),
        spendButton(`One more point in an attribute already at ${R.findRank(ch.identity.rank)?.attrMax || "your rank's limit"} or more`, D.KARMA.costs.attributeStepAboveRank, "attribute"),
        spendButton("Make a power stronger (its next level)", D.KARMA.costs.powerLevel, "power"),
        spendButton("Add an extra to a power (a boost)", D.KARMA.costs.powerBoost, "boost"),
        spendButton("A new power (say how your hero got it)", D.KARMA.costs.newPower, "power"),
        spendButton("A new talent", D.KARMA.costs.talent, "talent"),
        spendButton("Remove a drawback", D.KARMA.costs.removeDrawback, "drawback")),
      el("h4", { class: "section", text: "Team base" }),
      Store.getTeam()
        ? el("div", { class: "chiprow column" }, el("button", { class: "chip wide", onclick: () => buyBaseUpgrade(draw) },
          `Base upgrade — ${D.KARMA.costs.baseUpgrade} karma (${D.KARMA.costs.baseUpgradeNoPrereq} without a prerequisite)`))
        : el("p", { class: "muted small" }, "No team yet. Create one on ", el("a", { href: "#/heroes" }, "Heroes & team"), " to buy base upgrades."),
      Store.trainingDiscount() ? el("p", { class: "muted small", text: `Training at your base makes these ${Math.round(Store.trainingDiscount() * 100)}% cheaper.` }) : "",
      el("h4", { class: "section", text: "Advancement log" }),
      el("ul", { class: "muted small" }, ...(ch.advancementLog || []).slice(-10).reverse().map((a) => el("li", { text: `${new Date(a.at).toLocaleDateString()} — ${a.label} (${a.cost} karma)` }))),
      el("p", { class: "cite" }, el("a", { href: "#/rules/karma", class: "rules-link" }, "Rules: Karma")));
  };

  function spendButton(label, cost, kind) {
    const trained = Store.trainingDiscount() > 0;
    const final = Store.discountedCost(cost, { personal: true, trained });
    const short = final - Store.activeCharacter().state.karma;
    return el("button", { class: `chip wide ${short > 0 ? "muted" : ""}`, onclick: async () => {
      // Same gate as the spend itself, asked before the player names what they would buy.
      const pre = Store.karmaSpend(structuredClone(Store.activeCharacter()), { kind, label, cost: final });
      if (!pre.ok) { showToast(pre.reason, { variant: "warn" }); return; }
      const detail = await promptModal(`What are you improving? (${final} karma)`, { title: label });
      if (detail === null) return;
      let msg = null;
      Store.updateCharacter((ch) => {
        const res = Store.karmaSpend(ch, { kind, label: `${label}: ${detail}`, cost: final });
        if (!res.ok) msg = res.reason;
      });
      if (msg) showToast(msg, { variant: "warn" });
      else { showToast(`${final} karma spent.`, { variant: "good" }); draw(); }
    } }, `${label} — ${final} karma${short > 0 ? ` (${short} more needed)` : " (you can afford this)"}`);
  }

  draw();
  return modal({ title: "Karma & advancement", body, size: "wide", actions: [{ label: "Close", variant: "ghost" }] });
}
