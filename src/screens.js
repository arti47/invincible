// screens.js — home, rules library, compendium, roll log, settings & about.

import { el, clear, dieFace, dieEl } from "./core.js";
import { emblem, icon, iconFor, roleColour } from "./icons.js";
import { skyline, heroFigure, headquarters } from "./art.js";
import { modal, showToast, confirmModal, promptModal, chooseModal, announce, helpPanel } from "./ui.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import * as Store from "./store.js";
import { Settings, TOGGLES, applyTheme } from "./settings.js";
import { lifecycleButtons, openLifecycle, stageCard } from "./combat.js";
import { openTeamWizard, listPregens, instantiatePregen, quickHero } from "./wizard.js";
import { showNPC } from "./gm.js";
import { soloStageCard, crisisNow } from "./solo.js";
import { buyBaseUpgrade } from "./sheet.js";
import { NPC_RECIPE, NPC_HANDLING, CREATURE_NOTE } from "../data-npcs.js";
import { ADVERSARY_NOTE } from "../data-monsters.js";
import { PREGEN_NOTE } from "../data-pregens.js";
import * as Sync from "./sync.js";
import * as Journal from "./journal.js";
import { undoButton, undoLast } from "./undo.js";

/* ---------------------------------------------------------------- home */

/**
 * Home's comic cover: the series lockup, the issue number (sessions played so far + this one),
 * a price box carrying the live number that matters (crisis level in solo, karma otherwise),
 * the active hero striking a pose over the skyline, and a "Previously…" balloon quoting the last
 * thing written or closed in the journal. All of it is the player's own data; nothing is invented.
 */
function homeCover(c) {
  const solo = Settings.soloMode();
  const crisis = solo ? crisisNow() : null;
  const issue = Journal.issueNumber(Journal.openSession()?.id || null, { carryOn: !!crisis?.live });
  const last = Journal.entries({ characterId: c.id, kinds: ["note", "lifecycle"] })[0];
  const name = c.identity.heroName || c.identity.realName || "Your hero";
  const price = solo
    ? el("span", { class: `cover-price ${crisis.phase.key}`, "aria-label": `Crisis level ${crisis.level}, ${crisis.phase.name}` },
        el("small", { text: "Crisis" }), el("strong", { text: String(crisis.level) }))
    : el("span", { class: "cover-price", "aria-label": `Karma ${c.state.karma}` }, el("small", { text: "Karma" }), el("strong", { text: String(c.state.karma) }));
  const barcode = el("span", { class: "cover-barcode", "aria-hidden": "true" });
  barcode.innerHTML = `<svg viewBox="0 0 60 30">${Array.from({ length: 22 }, (_, i) => `<rect x="${i * 2.7}" y="0" width="${(i * 7) % 3 === 0 ? 1.8 : 0.9}" height="24"/>`).join("")}<text x="30" y="29.5">${String(issue).padStart(4, "0")}</text></svg>`;
  return el("section", { class: "cover span", "aria-label": `Issue ${issue} — ${name}` },
    el("div", { class: "cover-art", "aria-hidden": "true" }, skyline(), el("span", { class: "cover-hero" }, heroFigure(roleColour(c.identity.role)))),
    el("div", { class: "cover-top" },
      el("span", { class: "cover-issue", text: `#${issue}` }),
      price),
    el("p", { class: "cover-title", text: name }),
    last ? el("p", { class: "cover-balloon" }, el("strong", { text: "Previously… " }), el("span", { text: last.text.length > 140 ? `${last.text.slice(0, 137)}…` : last.text })) : null,
    barcode);
}

/**
 * Home is a title screen. Cold, it is one button — Play — which rolls a legal hero off the book's
 * own tables, switches Crisis Mode on and opens Issue #1 (`firstIssue`). With a hero, it is the
 * cover and one button into the game. The roster, the team, pregens and the quick reference live
 * on the Heroes & team screen (`renderHeroes`), a More tile, so the first thing anyone sees is
 * never a wall of panels.
 */
export function renderHome(mount) {
  clear(mount);
  const c = Store.activeCharacter();
  const chars = Store.listCharacters();

  if (!chars.length) {
    mount.append(el("section", { class: "title-screen span", "aria-label": "Invincible Player" },
      el("div", { class: "title-art", "aria-hidden": "true" }, skyline(), el("span", { class: "cover-hero" }, heroFigure("#ffd400"))),
      el("h1", { class: "title-logo" }, "Invincible", el("em", { text: "Player" })),
      el("p", { class: "title-tag", text: "You are the hero. The app rolls the dice and throws trouble at you." }),
      el("button", { class: "btn primary big title-play", "data-action": "first-issue", "data-bot": "play-first-issue", onclick: () => firstIssue() }, icon("play", { size: 26 }), " Play"),
      el("div", { class: "title-links" },
        el("a", { class: "btn ghost", href: "#/create" }, "Build my own hero"),
        el("button", { class: "btn ghost", onclick: () => openPregens() }, "Play a hero from the comic"),
        el("a", { class: "btn ghost", href: "#/learn" }, "Learn the rules first"))));
    return;
  }

  // One spine, not two. A solo player was being told to run the group lifecycle ("Start session"
  // -> "Start action scene") while the engine that actually generates their game sat on another
  // tab. When Crisis Mode is on, the solo thread is the thread.
  if (c) mount.append(homeCover(c));
  mount.append(Settings.soloMode() ? soloStageCard() : stageCard());

  // The table lifecycle stays on Home outside Crisis Mode: a human GM runs those beats from here.
  // In Crisis Mode the story owns the session (social scene, Stop for tonight, Head home).
  if (!Settings.soloMode()) mount.append(el("section", { class: "card", id: "session-controls" }, el("h3", { text: "Scene & session" }), lifecycleButtons()));

  mount.append(el("nav", { class: "title-links span", "aria-label": "Elsewhere" },
    el("a", { class: "btn ghost", href: "#/heroes" }, icon("hero", { size: 18 }), " Heroes & team"),
    el("a", { class: "btn ghost", href: "#/journal" }, icon("journal", { size: 18 }), " Journal"), undoButton()));
}

/**
 * Issue #1 from a cold start: a complete, legal hero rolled off the book's own tables (the same
 * quick build the wizard's "Build one for me" runs, with the Ch.9 solo allowance), Crisis Mode on
 * as an explicit choice, and straight into the story. Everything stays editable on the Hero tab.
 */
export function firstIssue() {
  // Issue #1 starts clean. Play is only offered with no hero at all, so any crisis still on the
  // board was left by a deleted hero or earlier play and belongs to nobody.
  localStorage.removeItem("invincible:solo");
  Settings.set("soloMode", true);
  document.dispatchEvent(new CustomEvent("nav-refresh"));
  const hero = quickHero({ solo: true });
  location.hash = "#/story";
  showToast(`Meet ${hero.identity.heroName || "your hero"}. To rename them: Menu, then My hero.`, { variant: "good", timeout: 6000 });
  return hero;
}

/** The roster, the team and the references that used to crowd Home. */
export function renderHeroes(mount) {
  clear(mount);
  const c = Store.activeCharacter();
  const chars = Store.listCharacters();
  const team = Store.getTeam();

  // The roster: who you play, then the three ways to get another hero.
  const roster = el("section", { class: "card hero-card" },
    el("h2", { text: chars.length ? "Your heroes" : "Make a hero" }),
    el("p", { class: "muted", text: "Pick who you play, or add another." }));
  if (chars.length) {
    const list = el("div", { class: "char-list" });
    for (const ch of chars) {
      const s = Derived.summary(ch);
      list.append(el("div", { class: `char-row ${ch.id === c?.id ? "active" : ""}` },
        el("button", { class: "char-pick", "data-bot": "hero-pick", "data-bot-id": ch.id, "data-bot-name": ch.identity.heroName || ch.identity.realName || "", onclick: () => { Store.setActiveCharacter(ch.id); location.hash = "#/sheet"; } },
          emblem(ch.identity.heroName || ch.identity.realName, ch.identity.role, { portrait: ch.identity.portraitUrl }),
          el("span", { class: "char-text" },
            el("strong", { text: ch.identity.heroName || ch.identity.realName || "Unnamed" }),
            el("span", { class: "muted small", text: `${R.findRank(ch.identity.rank)?.name} · H ${ch.state.health}/${s.maxHealth} · R ${ch.state.resolve}/${s.maxResolve} · Karma ${ch.state.karma}` }))),
        el("button", { class: "btn tiny danger", "aria-label": `Delete ${ch.identity.heroName || "this hero"}`, onclick: async () => {
          if (await confirmModal(`Delete ${ch.identity.heroName || "this hero"}? What you wrote about them stays in the journal. You can undo this straight after.`, { title: "Delete hero", variant: "danger", confirmLabel: "Delete" })) {
            const name = ch.identity.heroName || "The hero";
            Store.snapshot(`Delete ${name}`);
            Store.deleteCharacter(ch.id); renderHeroes(mount);
            showToast(`${name} is deleted.`, { timeout: 8000, action: { label: "Undo", onClick: undoLast } });
          }
        } }, "Delete")));
    }
    roster.append(list);
  }
  roster.append(el("div", { class: "row-actions" },
    el("a", { class: `btn ${chars.length ? "" : "primary"}`, href: "#/create" }, c ? "Create another hero" : "Create your hero"),
    el("button", { class: "btn", onclick: () => openPregens() }, "Play a hero from the comic"),
    el("button", { class: "btn ghost", onclick: () => openTeamWizard(() => renderHeroes(mount)) }, team ? "Edit team" : "Create a team")));
  mount.append(roster);

  if (team) {
    mount.append(el("section", { class: "card team-card" },
      el("h3", { class: "with-ico" }, el("span", { class: "head-ico", "aria-hidden": "true" }, icon("building", { size: 18 })), team.name || "Your team"),
      el("div", { class: "team-art" }, headquarters()),
      team.purpose ? el("p", { text: team.purpose }) : null,
      el("p", { class: "muted small", text: `${team.base?.location || "No base yet"} — ${(team.base?.upgrades || []).map((u) => u.name).join(", ") || "no upgrades"}` }),
      el("div", { class: "row-actions" },
        el("button", { class: "btn ghost", onclick: () => openTeamWizard(() => renderHeroes(mount)) }, "Edit team & base"),
        // The purchase lives in the karma dialog; someone looking at the base should still find it.
        el("button", { class: "btn ghost", onclick: () => buyBaseUpgrade(() => renderHeroes(mount)) },
          `Buy an upgrade — ${D.KARMA.costs.baseUpgrade} karma`))));
  }

  mount.append(el("section", { class: "card" },
    el("h3", { text: "Quick reference" }),
    el("p", { class: "muted small", text: "Roll dice equal to the attribute; one 6 succeeds and every extra 6 buys a stunt. Push once to re-roll everything that isn't a 6 or a 1 — each 1 then costs 1 stress." }),
    el("div", { class: "row-actions" },
      el("a", { class: "btn ghost", href: "#/rules" }, "Open the rules library"),
      el("a", { class: "btn ghost", href: "#/learn" }, "Tutorials"),
      el("a", { class: "btn ghost", href: "#/journal" }, "Journal"))));
}

async function openPregens() {
  const pregens = listPregens();
  const list = el("div", { class: "npc-list" });
  const m = modal({ title: "Published heroes", size: "wide",
    body: el("div", {},
      el("p", { class: "muted small", text: PREGEN_NOTE }),
      list),
    actions: [{ label: "Close", variant: "ghost" }] });
  for (const p of pregens) {
    list.append(el("div", { class: "npc-row" },
      el("button", { class: "npc-pick", onclick: () => showNPC({ ...p, group: "Hero" }) },
        el("strong", { text: p.name }), el("p", { class: "muted small", text: `${p.role} · ${p.descriptor}` })),
      el("button", { class: "btn tiny primary", onclick: async () => { m.close(); await instantiatePregen(p); } }, "Play")));
  }
}

/* ---------------------------------------------------------------- rules library */

/** Where each rule is played in the app. Gated screens are only offered while they exist. */
const RULE_TOOL_MAP = {
  initiative: "combat", actions: "combat", slugfest: "combat", shooting: "combat", wrecking: "combat",
  minions: "combat", huge: "combat", banter: "combat", challenges: "combat", stunts: "combat",
  damage: "sheet", death: "sheet", crits: "sheet", recovery: "sheet", powers: "sheet", resources: "sheet",
  karma: "sheet", reputation: "sheet", resolution: "sheet", push: "sheet", help: "sheet", opposed: "combat",
  lifecycle: "home",
};
const TOOL_LABEL = { combat: "Run it on the Action screen", sheet: "Use it on the Hero tab", home: "Open the session controls on Home" };
const RULE_TOOLS = Object.fromEntries(Object.entries(RULE_TOOL_MAP).map(([id, r]) => [id, [`#/${r}`, TOOL_LABEL[r]]]));
/** A glossary word leads where it is played: solo words to the Solo screen (or to Settings to turn it on). */
const glossTool = (g) => (/\(solo\)/i.test(g.term)
  ? (Settings.soloMode() ? ["#/solo", "Play it on the Solo screen"] : ["#/settings", "Turn on Crisis Mode in Settings"])
  : ruleTool(g.rule));
/** In Crisis Mode the session controls live on the Solo screen, not Home. */
const ruleTool = (id) => (RULE_TOOL_MAP[id] === "home" && Settings.soloMode() ? ["#/solo", "Run the session on the Solo screen"] : RULE_TOOLS[id]);

/** Which chapter tab the rules library shows; survives re-renders in the session. */
let rulesChapter = "All";

export function renderRules(mount, anchor) {
  clear(mount);
  const search = el("input", { class: "input sticky-search", type: "search", placeholder: "Search the rules…", "aria-label": "Search the rules" });
  const results = el("div", { class: "rules-list" });
  // A manual's chapter tabs: the chapters the library actually cites, in book order.
  const chapters = [...new Set(D.RULES_LIBRARY.map((e) => e.chapter))].sort((a, b) => parseFloat(a.slice(3)) - parseFloat(b.slice(3)));
  const tabRail = el("div", { class: "segmented chapter-rail", role: "radiogroup", "aria-label": "Show rules from a chapter" });
  const drawRail = () => {
    clear(tabRail);
    for (const ch of ["All", ...chapters]) {
      tabRail.append(el("button", { class: `chip selectable ${rulesChapter === ch ? "selected" : ""}`, role: "radio", "aria-checked": rulesChapter === ch ? "true" : "false",
        onclick: () => { rulesChapter = ch; drawRail(); draw(); } }, ch === "All" ? "All chapters" : ch));
    }
  };
  drawRail();
  const draw = () => {
    clear(results);
    const entries = R.searchRules(search.value).filter((e) => rulesChapter === "All" || anchor === e.id || e.chapter === rulesChapter);
    if (!entries.length) results.append(el("p", { class: "muted", text: "Nothing matches." }));
    for (const e of entries) {
      results.append(el("details", { class: "rule-entry", id: `rule-${e.id}`, open: anchor === e.id },
        el("summary", {}, el("strong", { text: e.title }), el("span", { class: "muted small", text: ` ${e.chapter}` })),
        // The one rule here the app does not run: say so, and say how to play it with what there is.
        e.id === "chases" ? el("div", { class: "app-note" },
          el("p", {}, el("strong", { text: "The app does not run chases yet. " }), "To play one by hand:"),
          el("ol", {},
            el("li", { text: "Write down how far apart you are, in zones. Two or three is a good start." }),
            el("li", { text: "Each round, press the round yellow dice button and roll AGILITY for your hero." }),
            el("li", {}, "Roll real dice for the other side, as many as its AGILITY. An ordinary person has 2; for anyone else, look in the ", el("a", { href: "#/compendium", class: "rules-link" }, "Compendium"), "."),
            el("li", { text: "Whoever has more 6s wins the round. Move the distance by one zone for each 6 they have over the other side: closer if the chaser won, further if not." }),
            el("li", { text: "On a tie, nothing changes. At zero they are caught. At about five they get away." }))) : null,
        el("p", { text: e.body }),
        // Reading a rule should be one tap from the screen that runs it.
        ruleTool(e.id) ? el("p", { class: "cite" }, el("a", { class: "rules-link tool-link", href: ruleTool(e.id)[0] }, `${ruleTool(e.id)[1]} →`)) : null));
    }
    if (anchor) {
      const node = results.querySelector(`#rule-${CSS.escape(anchor)}`);
      // The page is still being put together here: scroll once it stands, or it opens at the top.
      if (node) requestAnimationFrame(() => node.scrollIntoView({ block: "start" }));
    }
  };
  search.addEventListener("input", draw);
  draw();

  // Newcomers hit the words before they hit the rules, so the glossary sits above the library and
  // answers to the same search box.
  const glossary = el("div", { class: "glossary" });
  const drawGlossary = () => {
    clear(glossary);
    const q = search.value.trim().toLowerCase();
    const hits = q
      ? D.GLOSSARY.filter((g) => g.term.toLowerCase().includes(q) || g.def.toLowerCase().includes(q))
      : D.GLOSSARY;
    if (!hits.length) { glossary.append(el("p", { class: "muted small", text: "No word matches." })); return; }
    for (const g of hits) {
      glossary.append(el("details", { class: "gloss-entry", open: !!q && hits.length <= 3 },
        el("summary", {}, el("strong", { text: g.term })),
        el("p", { class: "small", text: g.def }),
        el("p", { class: "cite" }, el("a", { class: "rules-link", href: `#/rules/${g.rule}` }, "the full rule"),
          glossTool(g) ? " · " : "", glossTool(g) ? el("a", { class: "rules-link tool-link", href: glossTool(g)[0] }, `${glossTool(g)[1]} →`) : "")));
    }
  };
  search.addEventListener("input", drawGlossary);
  drawGlossary();

  mount.append(
    el("section", { class: "card" },
      el("h2", { text: "Rules library" }),
      el("p", { class: "muted small", text: "Search both the words and the rules. If a term in the app is unfamiliar, it is almost certainly explained below." })),
    // Outside any card, so it stays pinned under the HUD for the whole length of the library.
    el("div", { class: "searchbar" }, search),
    el("section", { class: "card", id: "glossary" },
      el("h3", { text: `Words you'll see (${D.GLOSSARY.length})` }),
      el("p", { class: "muted small", text: "Plain-English definitions of everything the app calls by name." }),
      glossary),
    el("section", { class: "card manual" }, el("h3", { text: "The rules" }), tabRail, results),
    orphanedRules(),
    referenceTables());
}

function referenceTables() {
  const card = el("section", { class: "card" }, el("h3", { text: "Reference tables" }));
  card.append(detailsTable("Attribute scores", [["Score", "Description"]].concat(
    Object.entries(D.SCORE_DESCRIPTIONS).map(([k, v]) => [k, v]))));
  card.append(detailsTable("Hero ranks", [["Rank", "Points", "Max", "Powers", "Reputation"]].concat(
    D.RANKS.map((r) => [r.name, r.points, r.attrMax, r.powers, r.reputation]))));
  card.append(detailsTable("Lifting by STRENGTH", [["STRENGTH", "Can lift"]].concat(
    Object.entries(D.LIFT_TABLE).map(([k, v]) => [k, v]))));
  card.append(detailsTable("Standard of living", [["Resources", "Lifestyle"]].concat(
    Object.entries(D.STANDARD_OF_LIVING).map(([k, v]) => [k, v]))));
  card.append(detailsTable("Recovery", [["Time", "Health", "Resolve"]].concat(
    D.RECOVERY.map((r) => [r.span, r.health, r.resolve]))));
  card.append(detailsTable("Critical injuries", [["Roll", "Injury", "Healing"]].concat(
    D.CRITICAL_INJURIES.map((c) => [c.roll, `${c.name} ${c.desc}`, c.healing]))));
  card.append(detailsTable("Zone terrain", [["Terrain", "Min STRENGTH", "Attack bonus"]].concat(
    D.ZONE_TERRAIN.map((t) => [t.name, t.minStrength, `+${t.bonus}`]))));
  card.append(detailsTable("Weapons", [["Weapon", "Bonus", "Damage", "Range", "Cost", "Features"]].concat(
    D.WEAPONS.map((w) => [w.name, `+${w.bonus}`, w.damage || "—", w.range ? (Array.isArray(w.range) ? w.range.join("/") : w.range) : "—", `${w.cost}${w.restricted ? " R" : ""}`, (w.features || []).join(", ") || "—"]))));
  card.append(detailsTable("Body armor", [["Armor", "Rating", "Cost", "Notes"]].concat(
    D.BODY_ARMOR.map((a) => [a.name, a.armor, `${a.cost}${a.restricted ? " R" : ""}`, a.note]))));
  card.append(detailsTable("Vehicles", [["Vehicle", "Type", "Pass.", "Man.", "Speed", "Dur.", "Armor", "Cost"]].concat(
    D.VEHICLES.map((v) => [v.name, v.type, v.passengers ?? "—", v.maneuver ?? "—", v.speed, v.durability, v.armor, v.cost ?? "—"]))));
  card.append(detailsTable("Conditions", [["Condition", "Effect", "Removal"]].concat(
    D.CONDITIONS.map((c) => [c.name, c.desc, c.removal]))));
  return card;
}

/**
 * Rules text that was extracted but had no route to the player: hazards, falling, weapon features,
 * vehicle handling, the time ladder crit healing uses, and the NPC-building recipe a solo player
 * needs because they are their own GM. Rendered from the data verbatim rather than re-summarised.
 */
function orphanedRules() {
  const card = el("section", { class: "card", id: "more-rules" }, el("h3", { text: "More rules" }),
    el("p", { class: "muted small", text: "Corners of the rules the other screens do not need often enough to show inline." }));

  card.append(detailsTable("Hazards", [["Hazard", "Rule"]].concat(
    Object.entries(D.HAZARDS).map(([k, v]) => [titleise(k), v]))));

  card.append(detailsTable("Falling", [["From", "Damage"]].concat([
    ["Elevated", D.FALLING.elevated], ["Sky high", D.FALLING.sky], ["In orbit", D.FALLING.orbit],
    ["Avoiding it", D.FALLING.roll]])));

  card.append(detailsTable("Weapon features", [["Feature", "What it does"]].concat(
    Object.entries(D.WEAPON_FEATURES).map(([k, v]) => [titleise(k), v]))));

  card.append(el("details", {}, el("summary", { text: "Vehicles in play" }),
    el("ul", { class: "small" }, ...D.VEHICLE_RULES.map((t) => el("li", { text: t })))));

  card.append(detailsTable("Healing times", [["Category"]].concat(D.TIME_CATEGORIES.map((t) => [t]))));

  card.append(el("details", {}, el("summary", { text: "Base upgrades — buying them later" }),
    el("ul", { class: "small" }, ...D.BASE_UPGRADE_RULES.map((t) => el("li", { text: t })))));

  // What a session is made of. The lifecycle bundles act on these; the shapes themselves were
  // never shown, so nothing told a new player what a briefing or an act is.
  card.append(el("details", {}, el("summary", { text: "The shape of a session" }),
    el("ul", { class: "small" }, ...D.LIFECYCLE.sceneTypes.map((t) => el("li", {},
      el("strong", { text: `${t.name}: ` }), t.desc))),
    el("p", { class: "muted small", text: D.LIFECYCLE.flow }),
    el("h4", { class: "section", text: "An adventure in three acts" }),
    el("ul", { class: "small" }, ...D.LIFECYCLE.actStructure.map((t) => el("li", { text: t })))));

  card.append(el("details", {}, el("summary", { text: "Building an NPC (you are the GM in solo play)" }),
    el("ol", { class: "small" }, ...NPC_RECIPE.map((r) => el("li", {},
      el("strong", { text: `${r.step}: ` }), r.desc))),
    el("h4", { class: "section", text: "Running them" }),
    el("ul", { class: "small" }, ...NPC_HANDLING.map((t) => el("li", { text: t })))));

  return card;
}

const titleise = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

function detailsTable(title, rows) {
  const [head, ...body] = rows;
  return el("details", {}, el("summary", { text: title }),
    el("div", { class: "table-scroll" },
      el("table", { class: "data-table" },
        el("tr", {}, ...head.map((h) => el("th", { text: String(h) }))),
        ...body.map((r) => el("tr", {}, ...r.map((cell) => el("td", { text: String(cell) })))))));
}

/* ---------------------------------------------------------------- compendium */

export function renderCompendium(mount) {
  clear(mount);
  const all = R.compendium();
  const search = el("input", { class: "input sticky-search", type: "search", placeholder: "Search NPCs, creatures, adversaries and heroes…", "aria-label": "Search the compendium" });
  const list = el("div", { class: "npc-list" });
  // One group at a time reads faster than eleven thousand pixels of everything.
  const groupNames = ["All", ...new Set(all.map((n) => n.group))];
  const filter = el("div", { class: "segmented", role: "radiogroup", "aria-label": "Show" });
  const drawFilter = () => {
    clear(filter);
    for (const g of groupNames) {
      filter.append(el("button", { class: `chip ${compendiumGroup === g ? "selected" : ""}`, role: "radio", type: "button",
        "aria-checked": compendiumGroup === g ? "true" : "false",
        onclick: () => { compendiumGroup = g; drawFilter(); draw(); } }, g));
    }
  };
  const draw = () => {
    clear(list);
    const q = search.value.trim().toLowerCase();
    const groups = {};
    for (const n of all) {
      if (compendiumGroup !== "All" && n.group !== compendiumGroup) continue;
      if (q && !n.name.toLowerCase().includes(q) && !(n.desc || n.descriptor || "").toLowerCase().includes(q)) continue;
      (groups[n.group] = groups[n.group] || []).push(n);
    }
    for (const [group, items] of Object.entries(groups)) {
      list.append(el("h4", { class: "section", text: `${group} (${items.length})` }));
      // Ch.6 prints one caveat over the animal list; it belongs with the animals, not in a data file.
      if (group === "Creatures") list.append(el("p", { class: "muted small", text: CREATURE_NOTE }));
      if (group === "Adversaries") list.append(el("p", { class: "muted small", text: ADVERSARY_NOTE }));
      for (const n of items) {
        list.append(el("button", { class: "npc-row", "data-group": n.group, onclick: () => showNPC(n) },
          el("span", { class: "npc-avatar" }, icon(iconFor(n.group) || "npcs", { size: 22 })),
          el("div", { class: "npc-main" }, el("strong", { text: n.name }), el("p", { class: "muted small", text: n.desc || n.descriptor || "" })),
          el("span", { class: "tap-hint", "aria-hidden": "true" }, icon("chevron", { size: 14 }))));
      }
    }
  };
  search.addEventListener("input", draw);
  drawFilter();
  draw();
  mount.append(el("section", { class: "card" },
    el("h2", { text: "Compendium" }),
    el("p", { class: "muted small", text: "A list of people, animals, enemies and heroes to look up. Nothing here has to be done: use it to pick someone to fight or meet." }),
    search, filter, list));
}
let compendiumGroup = "All";

/* ---------------------------------------------------------------- roll log */


/* ---------------------------------------------------------------- journal screen */

const journalView = { kinds: null, allHeroes: false, query: "", openSessions: null };

/**
 * The campaign record, written as you play. Prose is the point, so the page reads like a diary:
 * sessions newest first, entries inside one oldest first, and the compose box where the next
 * entry goes. Mechanical entries are a projection of the raw log — consecutive dice collapse into
 * a single expandable row rather than flooding the page.
 */
export function renderJournal(mount, arg) {
  clear(mount);
  const chars = Store.listCharacters();
  const active = Store.activeCharacter();
  if (arg === "dice" && journalView.kinds === null) journalView.kinds = ["roll"];
  // "Read this issue" names the session: open it unfolded, the player's own writing first.
  const reading = arg && Journal.load().sessions.some((s) => s.id === arg) ? arg : null;
  if (reading && journalView.reading !== reading) { journalView.kinds = null; journalView.query = ""; journalView.openSessions = new Set([reading]); }
  journalView.reading = reading;

  const scope = journalView.allHeroes || !active ? null : active.id;
  const open = Journal.openSession();
  if (journalView.openSessions === null) journalView.openSessions = new Set(open ? [open.id] : []);

  mount.append(journalHeader(mount, chars, scope, open));

  let groups = Journal.grouped({ characterId: scope, kinds: journalView.kinds });
  if (journalView.query.trim()) {
    const hits = new Set(Journal.search(journalView.query, { characterId: scope }).map((e) => e.id));
    groups = groups.map((g) => ({ ...g, entries: g.entries.filter((e) => hits.has(e.id)) }))
      .filter((g) => g.entries.length);
  }

  if (!groups.length && !open) {
    mount.append(el("div", { class: "empty" },
      el("h3", { text: journalView.query ? "Nothing matches" : "Nothing written yet" }),
      el("p", { text: journalView.query ? "Try a different word." : "Start a session, then write the first entry." }),
      journalView.query ? null : el("div", { class: "row-actions" },
        el("a", { class: "btn primary", href: Settings.soloMode() ? "#/story" : "#/home" },
          Settings.soloMode() ? "Play" : "Play — start a session on Home"))));
    return;
  }

  // An open session always shows, even before anything has landed in it.
  if (open && !groups.some((g) => g.session?.id === open.id)) {
    groups.unshift({ session: open, title: Journal.sessionTitle(open, Journal.load().sessions.length), entries: [] });
  }

  for (const g of groups) mount.append(sessionCard(g, mount, open));
  if (reading && !journalView.query) mount.querySelector(".session.reading")?.scrollIntoView?.({ block: "start" });
}

function journalHeader(mount, chars, scope, open) {
  const st = Journal.stats();
  const card = el("section", { class: "card" },
    el("h2", { text: "Journal" }),
    helpPanel([
      "Your record of the campaign. Write whatever you like as you play — the dice, the solo checks and the scene boundaries file themselves around what you write.",
      "Sessions read newest first; inside a session the story reads top to bottom, the way it happened.",
      "Runs of dice collapse into one line. Tap it to see every roll. Tap any entry for its actions.",
    ]),
    el("p", { class: "stat-line", text: `${st.written} written · ${st.entries} entries · ${st.sessions} session${st.sessions === 1 ? "" : "s"}` }));

  const search = el("input", { class: "input", type: "search", placeholder: "Search the journal…",
    "aria-label": "Search the journal", value: journalView.query });
  search.addEventListener("input", () => {
    journalView.query = search.value;
    if (search.value.trim()) journalView.openSessions = "all";
    const at = search.selectionStart;
    renderJournal(mount);
    const again = document.querySelector('#screen input[type="search"]');
    if (again) { again.focus(); again.setSelectionRange(at, at); }
  });
  card.append(search);

  const filters = el("div", { class: "segmented", role: "radiogroup", "aria-label": "Show" });
  const chip = (label, kinds) => {
    const on = JSON.stringify(journalView.kinds) === JSON.stringify(kinds);
    return el("button", { class: `chip selectable ${on ? "selected" : ""}`,
      onclick: () => { journalView.kinds = on && kinds ? null : kinds; renderJournal(mount); } }, label);
  };
  filters.append(chip("Everything", null), chip("Written only", ["note"]), chip("Dice only", ["roll"]),
    chip("Solo", ["solo"]), chip("Scenes", ["lifecycle", "state"]));
  card.append(filters);

  const row = el("div", { class: "row-actions" },
    open
      ? el("button", { class: "btn ghost", onclick: () => { Journal.endSession(); renderJournal(mount); } }, "Close session")
      : el("button", { class: "btn", onclick: async () => {
          const t = await promptModal("Name this session, or leave blank.", { title: "Start a session" });
          if (t === null) return;
          Journal.startSession(t, Store.activeCharacterId());
          journalView.openSessions = new Set([Journal.openSession()?.id]);
          renderJournal(mount);
        } }, "Start a session"),
    el("button", { class: "btn ghost", onclick: () => openSessionPicker(mount) }, "Sessions…"),
    el("button", { class: "btn ghost", onclick: () => exportMarkdown(scope) }, "Export markdown"));
  card.append(row);

  if (chars.length > 1) {
    card.append(el("label", { class: "check" },
      el("input", { type: "checkbox", checked: journalView.allHeroes,
        onchange: (e) => { journalView.allHeroes = e.target.checked; renderJournal(mount); } }),
      " Show every hero's journal"));
  }
  return card;
}

const sessionIsOpen = (id) =>
  journalView.openSessions === "all" || (journalView.openSessions && journalView.openSessions.has(id));

/** A session heads its pages like a comic cover corner: issue number over the date it began. */
function issueBadge(session) {
  const n = Journal.issueNumber(session.id);
  const d = new Date(session.startedAt);
  return el("span", { class: "issue-badge", "aria-hidden": "true" },
    el("span", { class: "issue-no", text: `#${n}` }),
    el("span", { class: "issue-date", text: d.toLocaleDateString([], { month: "short", day: "numeric" }) }));
}

function sessionCard(g, mount, openSession) {
  const id = g.session?.id || "__loose";
  const isCurrent = openSession && g.session?.id === openSession.id;
  const expanded = sessionIsOpen(id) || isCurrent;
  const isReading = !!g.session && journalView.reading === g.session.id;
  const card = el("section", { class: `card session ${isCurrent ? "current" : ""} ${isReading ? "reading" : ""}` });

  const head = el("button", { class: "session-head", "aria-expanded": expanded ? "true" : "false",
    onclick: () => {
      if (journalView.openSessions === "all") journalView.openSessions = new Set([id]);
      else if (journalView.openSessions.has(id)) journalView.openSessions.delete(id);
      else journalView.openSessions.add(id);
      renderJournal(mount);
    } },
    el("span", { class: `session-caret ${expanded ? "open" : ""}`, "aria-hidden": "true" }, icon("chevron", { size: 16 })),
    g.session ? issueBadge(g.session) : null,
    el("span", {}, el("strong", { text: g.title }),
      el("span", { class: "muted small", text: ` · ${g.entries.length} entr${g.entries.length === 1 ? "y" : "ies"}${isCurrent ? " · open" : ""}` })));
  // The disclosure pattern: the button lives INSIDE a heading, so a screen-reader user can jump
  // between sessions by heading instead of only by walking the controls.
  card.append(el("h3", { class: "session-title" }, head));

  if (!expanded) return card;

  if (g.session) {
    const closed = !!g.session.endedAt;
    card.append(el("div", { class: "chosen-actions session-tools" },
      el("button", { class: "btn tiny ghost", onclick: async () => {
        const t = await promptModal("Name this session — an issue title works well.",
          { title: "Rename session", value: g.session.title || "" });
        if (t !== null) { Journal.retitleSession(g.session.id, t); renderJournal(mount); }
      } }, "Rename"),
      // Resuming a closed session files new entries under it again.
      closed ? el("button", { class: "btn tiny", onclick: () => {
        Journal.reopenSession(g.session.id);
        journalView.openSessions = new Set([g.session.id]);
        showToast(`Writing into "${g.title}" again.`, { variant: "good" });
        renderJournal(mount);
      } }, "Reopen") : null,
      el("button", { class: "btn tiny ghost", onclick: () => exportMarkdown(null, g.session.id) }, "Export"),
      el("button", { class: "btn tiny danger", onclick: () => wipeSession(g, mount) }, "Wipe")));
  }

  // Oldest first: a session reads the way it happened.
  let chronological = g.entries.slice().reverse();
  if (isReading) {
    const own = chronological.filter((e) => e.kind === "note" || e.note);
    card.append(el("h4", { class: "section", text: "What you wrote" }));
    if (own.length) for (const e of own) card.append(entryRow(e, mount));
    else card.append(el("p", { class: "muted small", text: "You did not write anything this time. That is fine: the app kept the rest." }));
    card.append(el("h4", { class: "section", text: "Everything that happened" }));
    chronological = chronological.filter((e) => !own.includes(e));
  }
  for (const item of Journal.aggregate(chronological)) {
    card.append(item.burst ? burstRow(item, mount) : entryRow(item, mount));
  }

  if (isCurrent) card.append(composeBox(mount));
  return card;
}

/** A run of dice as one line, expandable to every roll. */
function burstRow(burst, mount) {
  const wrap = el("div", { class: "jr-entry jr-burst" });
  const body = el("div", { class: "jr-burst-detail", hidden: true });
  const head = el("button", { class: "jr-burst-head", onclick: () => {
    body.hidden = !body.hidden;
    head.querySelector(".session-caret").classList.toggle("open", !body.hidden);
  } },
    el("span", { class: "session-caret", "aria-hidden": "true" }, icon("chevron", { size: 16 })),
    el("span", { class: "jr-when", text: new Date(burst.from).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }),
    el("span", { text: Journal.burstSummary(burst) }));
  for (const e of burst.entries) body.append(entryRow(e, mount, { compact: true }));
  wrap.append(head, body);
  return wrap;
}

/** Drawn icons for the journal's entry kinds (the KINDS glyphs stay as the text fallback). */
const JR_ICONS = { note: "pen", roll: "die", solo: "solo", lifecycle: "play", state: "hero" };

/** Where an automatic entry came from, so the record leads back to the screen that made it. */
function entrySource(e) {
  if (e.kind === "solo") return Settings.soloMode() ? ["#/story", "Back to the story"] : null;
  if (e.kind === "roll") return ["#/sheet", "Open the Hero tab"];
  if (e.kind === "lifecycle") return Settings.soloMode() ? ["#/story", "Back to the story"] : ["#/home", "Session controls on Home"];
  return null;
}

function entryRow(e, mount, { compact = false } = {}) {
  const meta = Journal.KINDS[e.kind] || { name: e.kind, icon: "•" };
  const isOracle = e.kind === "solo" && (e.detail?.tag === "oracle" || /→|answer|Engine|oracle/i.test(e.text));
  const row = el("div", { class: `jr-entry jr-${e.kind} ${compact ? "compact" : ""} ${isOracle ? "jr-oracle" : ""}` });

  const main = el("button", { class: "jr-main", onclick: () => {
    const acts = row.querySelector(".jr-actions");
    if (acts) acts.hidden = !acts.hidden;
  } },
    el("span", { class: "jr-head" },
      el("span", { class: "jr-icon", "aria-hidden": "true" }, icon(JR_ICONS[e.kind] || "burst", { size: 14 })),
      el("span", { class: "jr-when", text: new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }),
      compact ? null : el("span", { class: "jr-kind", text: meta.name })),
    el("span", { class: e.kind === "note" ? "jr-text written" : "jr-text", text: e.text }));
  row.append(main);

  if (e.kind === "roll" && e.detail?.dice?.length) {
    row.append(el("div", { class: "dice-row small" }, ...e.detail.dice.map((v, i) =>
      dieEl(v, i))));
  }
  if (e.detail?.fine) row.append(el("p", { class: "muted small fine", text: e.detail.fine }));
  if (e.note) row.append(el("p", { class: "jr-note", text: e.note }));

  // Actions stay out of the way until the entry is tapped.
  row.append(el("div", { class: "jr-actions chosen-actions", hidden: true },
    isOracle ? el("button", { class: "btn tiny primary", onclick: () => {
      const box = document.querySelector("#jr-compose");
      if (box) { box.value = `${box.value}${box.value ? "\n\n" : ""}`; box.focus(); box.scrollIntoView({ block: "center" }); }
    } }, "Write from this") : null,
    entrySource(e) ? el("a", { class: "btn tiny ghost", href: entrySource(e)[0] }, entrySource(e)[1]) : null,
    el("button", { class: "btn tiny ghost", onclick: async () => {
      const n = await promptModal("Your own words about this moment.",
        { title: e.note ? "Edit note" : "Add a note", value: e.note || "", multiline: true });
      if (n !== null) { Journal.annotate(e.id, n); renderJournal(mount); }
    } }, e.note ? "Edit note" : "Note"),
    e.kind === "note" ? el("button", { class: "btn tiny ghost", onclick: async () => {
      const t = await promptModal("Edit this entry.", { title: "Edit", value: e.text, multiline: true });
      if (t !== null) { Journal.editEntry(e.id, t); renderJournal(mount); }
    } }, "Edit") : null,
    el("button", { class: "btn tiny ghost", onclick: async () => {
      if (await confirmModal("Remove this from the journal?", { title: "Remove", confirmLabel: "Remove", variant: "danger" })) {
        Journal.removeEntry(e.id); renderJournal(mount);
      }
    } }, "Remove")));
  return row;
}

/** Always present at the foot of the open session — no dialog, no mode. */
function composeBox(mount) {
  const ta = el("textarea", { class: "input", id: "jr-compose", rows: 3,
    placeholder: "What just happened? Write it however you like…", "aria-label": "Write a journal entry" });
  const save = () => {
    const text = ta.value.trim();
    if (!text) return;
    Journal.addNote(text, Store.activeCharacterId());
    ta.value = "";
    renderJournal(mount);
    const again = document.querySelector("#jr-compose");
    if (again) again.focus();
  };
  ta.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); save(); }
  });
  return el("div", { class: "jr-compose" }, ta,
    el("div", { class: "row-actions" },
      el("button", { class: "btn primary", onclick: save }, "Save entry"),
      el("span", { class: "muted small", text: "⌘/Ctrl + Enter" })));
}

/**
 * Wipe one session. Destroying a session heading should never silently destroy the writing under
 * it, so the choice is explicit — and either way it is undoable, since store.snapshot covers the
 * journal.
 */
async function wipeSession(g, mount) {
  const n = g.entries.length;
  const written = g.entries.filter((e) => e.kind === "note" || e.note).length;
  const choice = await modal({ title: `Wipe "${g.title}"?`,
    body: el("div", {},
      el("p", { text: `${n} entr${n === 1 ? "y" : "ies"} in this session${written ? `, ${written} of them written by you` : ""}.` }),
      el("p", { class: "muted small", text: "Keep my writing removes the session heading but leaves its entries in the journal, unfiled. Delete everything removes both." })),
    actions: [
      { label: "Cancel", value: null, variant: "ghost" },
      { label: "Keep my writing", value: "keep", variant: "" },
      { label: "Delete everything", value: "all", variant: "danger" },
    ] }).promise;
  if (!choice) return;
  Store.snapshot(`Wipe ${g.title}`);
  const res = Journal.deleteSession(g.session.id, { keepEntries: choice === "keep" });
  journalView.openSessions = null;
  renderJournal(mount);
  showToast(choice === "keep"
    ? `Session removed; ${res.entries} entr${res.entries === 1 ? "y" : "ies"} kept.`
    : `Session and ${res.entries} entr${res.entries === 1 ? "y" : "ies"} deleted.`,
    { variant: "warn", timeout: 9000,
      action: { label: "Undo", onClick: () => { Store.undo(); renderJournal(mount); showToast("Restored."); } } });
}

/** Pick any session to resume or wipe without scrolling to find it. */
async function openSessionPicker(mount) {
  const list = Journal.listSessions();
  if (!list.length) { showToast("No sessions yet.", { variant: "warn" }); return; }
  const pick = await chooseModal("Which session?", list.map((s) => ({
    label: s.label,
    hint: `${s.entries} entr${s.entries === 1 ? "y" : "ies"} · ${s.endedAt ? "closed" : "open"}`,
    value: s.id })));
  if (!pick) return;
  const chosen = list.find((s) => s.id === pick);
  if (!chosen.endedAt) {
    journalView.openSessions = new Set([pick]);
    renderJournal(mount);
    return;
  }
  const what = await chooseModal(chosen.label, [
    { label: "Reopen and write into it", hint: "New entries file under this session again", value: "reopen" },
    { label: "Just show it", hint: "Expand it where it sits", value: "show" },
  ]);
  if (!what) return;
  if (what === "reopen") {
    Journal.reopenSession(pick);
    showToast(`Writing into "${chosen.label}" again.`, { variant: "good" });
  }
  journalView.openSessions = new Set([pick]);
  renderJournal(mount);
}

function exportMarkdown(characterId, sessionId = null) {
  const hero = characterId ? Store.getCharacter(characterId) : null;
  const md = Journal.toMarkdown({ characterId, sessionId,
    heroName: hero?.identity?.heroName || hero?.identity?.realName || null });
  const blob = new Blob([md], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: `journal-${new Date().toISOString().slice(0, 10)}.md` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Journal exported as markdown.", { variant: "good" });
}

/* ---------------------------------------------------------------- settings & about */

export function renderSettings(mount) {
  clear(mount);
  const card = el("section", { class: "card" }, el("h2", { text: "Settings" }));
  const GROUP_ICONS = { Theme: "theme", Features: "settings", Backup: "journal", "Mission data": "hazard", Multiplayer: "npcs", About: "info" };
  const group = (title, ...kids) => {
    card.append(el("h3", { class: "section with-ico" }, el("span", { class: "head-ico small-ico", "aria-hidden": "true" }, icon(GROUP_ICONS[title] || "info", { size: 14 })), title));
    const g = el("div", { class: `settings-group ${title === "Mission data" ? "danger-zone" : ""}` }, ...kids.filter(Boolean));
    card.append(g);
    return g;
  };

  const themeRow = el("div", { class: "segmented", role: "radiogroup", "aria-label": "Theme" });
  for (const t of ["system", "light", "dark", "golden"]) {
    themeRow.append(el("button", { class: `chip selectable ${Settings.theme() === t ? "selected" : ""}`, role: "radio",
      "aria-checked": Settings.theme() === t ? "true" : "false",
      onclick: () => { Settings.setTheme(t); renderSettings(mount); } }, t === "system" ? "Follow system" : t === "golden" ? "Golden Age" : t));
  }
  group("Theme", themeRow);

  const features = group("Features");
  for (const t of TOGGLES) {
    const input = el("input", { type: "checkbox", role: "switch", checked: Settings.enabled(t.key), "data-bot": "setting", "data-bot-key": t.key, "data-bot-on": Settings.enabled(t.key) ? "1" : "", onchange: (e) => {
      Settings.set(t.key, e.target.checked);
      // A toggle that adds a screen offers the way to it.
      const opens = { soloMode: ["#/solo", "Open the Solo screen"], gmScreen: ["#/gm", "Open the GM screen"] }[t.key];
      showToast(`${t.name} ${e.target.checked ? "on" : "off"}.`,
        e.target.checked && opens ? { timeout: 6000, action: { label: opens[1], onClick: () => { location.hash = opens[0]; } } } : {});
      document.dispatchEvent(new CustomEvent("nav-refresh"));
    } });
    features.append(el("label", { class: "toggle-row" }, input,
      el("span", {}, el("strong", { text: t.name }), el("span", { class: "muted small", text: t.desc }))));
  }

  group("Backup", el("div", { class: "row-actions" },
    el("button", { class: "btn", onclick: exportJson }, "Export JSON"),
    el("button", { class: "btn", onclick: () => importJson(mount) }, "Import JSON"),
    el("button", { class: "btn ghost", onclick: copyJson }, "Copy to clipboard"), undoButton()));

  group("Clear play data",
    el("p", { class: "muted small", text: "Clear the current mission removes the action scene, challenges, the solo crisis board and the dice rolls, and resets each hero's scene and session flags — your journal writing stays. Wipe everything also erases the whole journal. Heroes, the team, karma and advancement are always kept. Either can be undone once." }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn danger", onclick: () => wipeMission(mount, false) }, "Clear the current mission"),
      el("button", { class: "btn danger", onclick: () => wipeMission(mount, true) }, "Wipe everything, including the journal")));

  group("Multiplayer", Sync.renderSyncPanel());

  group("About",
    el("p", { class: "muted small", text: "A personal play aid for Invincible — Superhero Roleplaying, built from the core rules. Mechanics only; all effect text is paraphrased. No setting or adventure content." }),
    el("details", {}, el("summary", { text: "House aids (not official rules)" }),
      el("ul", {}, ...D.HOUSE_AIDS.map((h) => el("li", { text: h })))),
    el("details", {}, el("summary", { text: "Known source gaps" }),
      el("ul", {},
        el("li", { text: "The social hooks table is missing rows 25–41; rolls there are re-rolled." }),
        el("li", { text: "Two Ch.7 complication rows (61–63, 64–66) carry identical text in the source; both are kept as printed." }),
        el("li", { text: "The starter-set pregens (Metro Mayhem) were not supplied." }))));
  mount.append(card);
}

async function wipeMission(mount, journal) {
  const ok = await confirmModal(journal
    ? "This erases the action scene, every challenge, the solo crisis board and the WHOLE journal — every session and everything you wrote — and resets each hero's scene and session flags. Heroes, the team and karma are kept. It can be undone once."
    : "This clears the action scene, every challenge, the solo crisis board and the dice rolls, and resets each hero's scene and session flags. Your journal writing, heroes, the team and karma are kept. It can be undone once.",
    { title: journal ? "Wipe everything, including the journal" : "Clear the current mission", confirmLabel: journal ? "Wipe everything" : "Clear it", variant: "danger" });
  if (!ok) return;
  const c = Store.wipeMissionData({ journal });
  showToast(`${journal ? "Everything wiped, journal included" : "Mission cleared"} — ${c.rollLog} roll(s), ${c.tasks} challenge(s), ${c.heroes} hero(es) reset.`, {
    variant: "good", timeout: 8000,
    action: { label: "Undo", onClick: () => { Store.undo(); showToast("Mission data restored."); renderSettings(mount); } },
  });
  renderSettings(mount);
}

export function exportJson() {
  const data = Store.exportBackupString();
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: `invincible-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Backup downloaded.", { variant: "good" });
}

async function copyJson() {
  try { await navigator.clipboard.writeText(Store.exportBackupString()); showToast("Backup copied to the clipboard.", { variant: "good" }); }
  catch { showToast("Could not access the clipboard — use Export JSON instead.", { variant: "warn" }); }
}

async function importJson(mount) {
  const input = el("input", { type: "file", accept: "application/json" });
  const area = el("textarea", { class: "input", rows: 6, placeholder: "…or paste the backup JSON here" });
  const m = modal({ title: "Import backup",
    body: el("div", {}, el("p", { text: "Pick the backup file, then choose how to bring it in. Either can be undone straight after." }),
      el("p", {}, el("strong", { text: "Replace: " }), "everything here becomes what is in the backup: heroes, team, journal, crisis, fight and settings."),
      el("p", {}, el("strong", { text: "Merge: " }), "only its heroes are added to yours. Your journal, crisis, fight, team and settings stay as they are."), input, area),
    actions: [
      { label: "Cancel", value: null, variant: "ghost" },
      { label: "Merge", value: "merge", variant: "" },
      { label: "Replace", value: "replace", variant: "warn" },
    ] });
  const mode = await m.promise;
  if (!mode) return;
  let text = area.value.trim();
  if (!text && input.files?.[0]) text = await input.files[0].text();
  if (!text) { showToast("Nothing to import.", { variant: "warn" }); return; }
  try {
    const n = Store.importBackup(text, { merge: mode === "merge" });
    showToast(mode === "merge" ? `${n === 1 ? "1 hero" : `${n} heroes`} added.` : "The backup is in place.", { variant: "good", timeout: 8000, action: { label: "Undo", onClick: undoLast } });
    applyTheme();
    document.dispatchEvent(new CustomEvent("nav-refresh"));
  } catch (e) {
    showToast(e.message || "Import failed.", { variant: "danger" });
  }
}
