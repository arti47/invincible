// wizard.js — character creation (14 steps, Ch.2), the team wizard (Ch.7) and pregen instantiation.

import { el, clear, d3, d6, d66, clamp, uid, deepClone, pickOne, putItem, STORAGE_PREFIX } from "./core.js";
import { modal, showToast, confirmModal, chooseModal, promptModal, announce, selectField } from "./ui.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import { blankCharacter, normalizeCharacter, creationBudget, validateCharacter, maxHealth, maxResolve, ATTR_KEYS } from "./derived.js";
import * as Store from "./store.js";
import { PREGENS } from "../data-pregens.js";
import { Settings } from "./settings.js";
import { icon, iconFor } from "./icons.js";
import { attributeHex, skyline } from "./art.js";

const STEPS = [
  "Rank", "Archetype & Role", "Attributes", "Powers", "Power sources",
  "Talents & Drawbacks", "Occupation", "Personality", "Names & Team",
];

let draft = null;
let step = 0;
let host = null;

/** A half-made hero is kept on the device: a reload, a wrong tap or the Back button loses nothing. */
const DRAFT_KEY = `${STORAGE_PREFIX}wizard`;
let untouched = "";
function keepDraft() {
  if (!draft) return;
  const now = JSON.stringify(draft);
  if (step > 0 || now !== untouched) putItem(DRAFT_KEY, JSON.stringify({ draft, step }));
}
function savedDraft() {
  try { const s = JSON.parse(localStorage.getItem(DRAFT_KEY)); return s?.draft?.attributes ? s : null; } catch { return null; }
}
let carriedOn = false;

export function startWizard(mount, { fromPregen = null } = {}) {
  host = mount;
  const saved = fromPregen ? null : savedDraft();
  carriedOn = !!saved;
  if (saved) { draft = saved.draft; step = clamp(saved.step || 0, 0, STEPS.length - 1); render(); return; }
  draft = fromPregen ? pregenToCharacter(fromPregen) : blankCharacter();
  if (!fromPregen) draft.identity.solo = Settings.soloMode();   // Crisis Mode heroes build with the Ch.9 allowance
  step = fromPregen ? STEPS.length - 1 : 0;
  untouched = JSON.stringify(draft);
  render();
}

function startOver() {
  const kept = localStorage.getItem(DRAFT_KEY);
  localStorage.removeItem(DRAFT_KEY);
  startWizard(host);
  showToast("A new, empty hero.", { timeout: 7000, action: { label: "Undo", onClick: () => { if (kept) putItem(DRAFT_KEY, kept); startWizard(host); } } });
}

export function isActive() { return !!draft; }

function render() {
  if (!host) return;
  clear(host);
  keepDraft();
  const budget = creationBudget(draft);
  host.append(
    el("div", { class: "wizard", oninput: keepDraft, onchange: keepDraft },
      carriedOn ? el("div", { class: "card tight wizard-resumed" },
        el("p", { class: "small", text: "This is the hero you started earlier, just as you left it." }),
        el("button", { class: "btn tiny ghost", onclick: startOver }, "Start over")) : null,
      // Each step opens on a full-bleed "origin" panel: the step number lettered big over the city.
      el("div", { class: "origin-panel" },
        el("span", { class: "origin-art", "aria-hidden": "true" }, skyline()),
        el("span", { class: "origin-no", "aria-hidden": "true", text: String(step + 1) }),
        el("p", { class: "stage-label", text: `Step ${step + 1} of ${STEPS.length} — ${STEPS[step]}` })),
      el("div", { class: "wizard-progress", role: "progressbar", "aria-valuemin": "1", "aria-valuemax": String(STEPS.length), "aria-valuenow": String(step + 1), "aria-label": "Creation progress" },
        el("span", { style: `width:${Math.round((100 * (step + 1)) / STEPS.length)}%` })),
      el("div", { class: "wizard-steps", role: "list" },
        ...STEPS.map((s, i) => el("button", {
          class: `wizard-step ${i === step ? "current" : ""} ${i < step ? "done" : ""}`,
          role: "listitem", "aria-current": i === step ? "step" : null,
          onclick: () => { step = i; carriedOn = false; render(); },
        }, `${i + 1}. ${s}`))),
      el("div", { class: "wizard-body" }, renderStep(budget)),
      el("div", { class: "wizard-nav" },
        el("button", { class: "btn ghost", disabled: step === 0, onclick: () => { step = Math.max(0, step - 1); render(); } }, "Back"),
        el("span", { class: "budget", text: `${budget.remaining} attribute point${budget.remaining === 1 ? "" : "s"} left · ${budget.powerDelta > 0 ? `${budget.powerSlots} power slots, ${budget.powerDelta} of them paid with points` : `${budget.powerSlots}/${budget.rank.powers} power slots`}` }),
        step < STEPS.length - 1
          // On the first screen "Build one for me" is the bright one: one next step at a time.
          ? el("button", { class: step === 0 && !carriedOn ? "btn" : "btn primary", onclick: () => { step = Math.min(STEPS.length - 1, step + 1); carriedOn = false; render(); } }, "Next")
          : el("button", { class: "btn primary", "data-bot": "wizard-create", onclick: finish }, "Create hero"))));
}

function renderStep(budget) {
  switch (step) {
    case 0: return stepRank();
    case 1: return stepArchetype();
    case 2: return stepAttributes(budget);
    case 3: return stepPowers(budget);
    case 4: return stepSources();
    case 5: return stepTalents();
    case 6: return stepOccupation();
    case 7: return stepPersonality();
    default: return stepFinish();
  }
}

/**
 * "Build one for me." A first-time player faces nine steps, sixty-nine powers and fifty-one
 * talents before they can roll a die. This fills a complete, legal hero by rolling the book's own
 * D3/D6 lists off a chosen archetype — the same tables the steps offer — and drops them on the
 * last step to name it. Everything stays editable; nothing here is a shortcut around the rules.
 */
export function rollWholeHero(target = draft) {
  const arche = pickOne(D.ARCHETYPES);
  applyArchetype(arche, target);                                  // rank-scaled attributes + powers

  // Power source: the archetype publishes three, or roll the D66 table.
  const src = Math.random() < 0.7
    ? arche.sources[d3() - 1]
    : (D.POWER_SOURCES.find((e) => e.roll === d66()) || D.POWER_SOURCES[0]).name;
  target.identity.powerSources = [src];

  // One hero talent (the archetype's D6 list) and one occupation talent (the occupation's D3).
  const occ = R.findOccupation(arche.occupations[d3() - 1]) || D.OCCUPATIONS[0];
  target.identity.occupation = occ.name;
  target.identity.resourcesBase = occ.resources;
  // A talent is taken once unless its own text says otherwise, and the archetype's D6 list and the
  // occupation's D3 list overlap — so every pick goes through one guard that refuses a duplicate.
  // Lists name the same talent two ways — "Knowledgeable (Technology)" and "Knowledgeable" — so
  // the guard compares the base name, which is what the legality check counts.
  const baseName = (n) => String(n).replace(/\s*\(.*\)\s*$/, "").trim();
  target.talents = [];
  const takeTalent = (...candidates) => {
    for (const name of candidates) {
      if (!name) continue;
      if (target.talents.some((t) => baseName(t.name) === baseName(name))) continue;
      // A subject-bearing talent needs one; the quick build rolls the book's D6 list for it.
      const def = R.findTalent(baseName(name));
      const subject = R.talentSubject(name) || (def?.needsSubject ? D.KNOWLEDGEABLE_SUBJECTS[d6() - 1].name : null);
      target.talents.push(subject ? { name: def?.name || baseName(name), subject, rank: 1 } : { name, rank: 1 });
      return true;
    }
    return false;
  };
  takeTalent(arche.talents[d6() - 1], ...arche.talents);
  takeTalent(occ.talents[d3() - 1], ...occ.talents, ...arche.talents);
  if (target.identity.solo) takeTalent(...D.SOLO_BUILD.talentPicks, ...arche.talents);

  target.drawbacks = [];
  target.identity.keyRelationships = [{ name: "", text: occ.relationships[d3() - 1] }];

  // Personality is two traits; drive and flaw are one each (D6 / D3 off the archetype).
  const traits = [...arche.personality];
  const first = traits.splice(d6() - 1, 1)[0];
  const second = pickOne(traits);
  target.identity.personality = [first, second];
  target.identity.drive = arche.drives[d3() - 1];
  target.identity.flaw = arche.flaws[d3() - 1];
  target.identity.heroName = arche.names[d3() - 1];

  // Any leftover points go into the archetype's strongest suit, never past the rank maximum.
  const rank = R.findRank(target.identity.rank);
  let guard = 0;
  while (creationBudget(target).remaining > 0 && guard++ < 40) {
    const best = ATTR_KEYS
      .filter((k) => target.attributes[k] < rank.attrMax)
      .sort((a, b) => target.attributes[b] - target.attributes[a])[0];
    if (!best) break;
    target.attributes[best] += 1;
  }
  target.state.health = maxHealth(target);
  target.state.resolve = maxResolve(target);
  return { archetype: arche, occupation: occ };
}

/**
 * A whole hero with no wizard on screen — the cold-start "Play" button. The same quick build as
 * "Build one for me" (book tables only), normalised, saved and made active. Legal by construction:
 * the build spends the budget exactly; `validateCharacter` is the harness's check of that.
 */
export function quickHero({ solo = true } = {}) {
  const c = blankCharacter();
  c.identity.solo = !!solo;
  rollWholeHero(c);
  const n = normalizeCharacter(c);
  n.state.health = maxHealth(n);
  n.state.resolve = maxResolve(n);
  const saved = Store.saveCharacter(n);
  Store.setActiveCharacter(saved.id);
  return saved;
}

async function quickBuild() {
  const ok = await confirmModal(
    "This rolls a complete, legal hero for you: an archetype, attributes, powers, a power source, talents, an occupation, personality, a drive and a flaw. You can change any of it afterwards — every step stays open.",
    { title: "Build one for me", confirmLabel: "Roll me a hero", cancelLabel: "I'll choose" });
  if (!ok) return;
  const { archetype, occupation } = rollWholeHero();
  step = STEPS.length - 1;
  render();
  showToast(`${archetype.name} · ${occupation.name} — everything is filled in. Name them and press Create hero.`,
    { variant: "good", timeout: 8000 });
}

/* ---------------------------------------------------------------- step 1: rank */

function stepRank() {
  const wrap = el("div", {});
  wrap.append(el("div", { class: "card tight quick-build" },
    el("h4", { text: "Never played this before?" }),
    el("p", { class: "muted small", text: "There are nine steps and a lot of lists. You do not have to read any of them — the app can roll a complete, legal hero from the book's own tables and let you change whatever you like afterwards. It becomes a new hero next to the ones you have." }),
    el("div", { class: "row-actions" },
      el("button", { class: "btn primary", "data-bot": "wizard-quick", onclick: () => quickBuild() }, "Build one for me"))));
  wrap.append(el("p", { class: "lede", text: "Your rank sets your attribute points, your maximum score, how many powers you start with and your Reputation. Global Guardian is the default, and the right choice if you are unsure." }));

  // Crisis Mode build allowance (Ch.9): a solo hero starts with 2 extra attribute points and an
  // extra free talent. It is a property of the hero, so it is chosen here, not read off a toggle.
  wrap.append(el("label", { class: "card tight toggle-row" },
    el("input", {
      type: "checkbox", checked: !!draft.identity.solo,
      onchange: (e) => { draft.identity.solo = e.target.checked; render(); },
    }),
    el("div", {},
      el("strong", { text: "Building this hero for solo play (Crisis Mode)" }),
      el("p", { class: "muted small", text: `+${D.SOLO_BUILD.extraAttributePoints} attribute points and +${D.SOLO_BUILD.extraFreeTalents} free talent. ${D.SOLO_BUILD.rankNote}` }),
      el("p", { class: "muted small", text: `${D.SOLO_BUILD.powerNote} Favour ${D.SOLO_BUILD.favourPowers.join(", ")}; avoid ${D.SOLO_BUILD.avoidPowers.join(", ")}. Talents: ${D.SOLO_BUILD.talentPicks.join(", ")}.` }),
      el("p", { class: "muted small", text: D.SOLO_BUILD.karmaNote }))));
  D.RANKS.forEach((rank, tier) => {
    wrap.append(el("button", {
      class: `card selectable rank-card tier-${tier + 1} ${draft.identity.rank === rank.key ? "selected" : ""}`,
      onclick: () => { draft.identity.rank = rank.key; render(); },
    },
      // Power tier as stars: one per step up the rank ladder.
      el("span", { class: "rank-stars", "aria-hidden": "true" }, ...Array.from({ length: tier + 1 }, () => icon("burst", { size: 18 }))),
      el("h3", { text: rank.name }),
      el("p", { text: rank.desc }),
      el("p", { class: "stat-line", text: `${rank.points} attribute points · max ${rank.attrMax} · ${rank.powers} powers · Reputation ${rank.reputation} · ${rank.baseUpgrades} base upgrade${rank.baseUpgrades === 1 ? "" : "s"}` }),
      // What a rank actually plays like: the trouble it faces, and the vehicles it may run (T-31).
      el("p", { class: "muted small", text: `Typically faces: ${(rank.situations || []).join(", ")}.` })));
  });
  return wrap;
}

/* ---------------------------------------------------------------- step 2: archetype */

function stepArchetype() {
  const wrap = el("div", {});
  wrap.append(el("p", { class: "lede", text: "An archetype is an optional template you customise freely. All sixteen from the rulebook are here — building from scratch is always legal too." }));
  wrap.append(selectField("Archetype",
    [{ value: "", label: "No archetype — build from scratch" },
      ...D.ARCHETYPES.map((a) => ({ value: a.name, label: a.name, hint: a.role }))],
    draft.identity.archetype,
    (v) => {
      if (!v) { draft.identity.archetype = ""; render(); return; }
      const a = R.findArchetype(v);
      if (a) applyArchetype(a);
      render();
    }));

  const chosen = R.findArchetype(draft.identity.archetype);
  if (chosen) {
    wrap.append(el("div", { class: "card tight" },
      el("p", { text: chosen.blurb }),
      el("p", { class: "stat-line", text: `Role: ${chosen.role}` }),
      el("p", { class: "stat-line", text: `Suggested powers: ${chosen.powers.join(", ")}` }),
      el("p", { class: "muted small", text: "Selecting an archetype fills your attributes and powers with its suggestions — change any of them freely in the next steps." })));
  } else {
    wrap.append(el("p", { class: "muted small", text: "Building from scratch: choose your role, attributes, powers and talents freely." }));
  }

  wrap.append(selectField("Role", D.ROLES.map((r) => ({ value: r.name, label: r.name, hint: r.desc })),
    draft.identity.role, (v) => { draft.identity.role = v; render(); }, { placeholder: "Choose a role…" }));
  return wrap;
}

function applyArchetype(a, target = draft) {
  target.identity.archetype = a.name;
  target.identity.role = a.role;
  const rank = R.findRank(target.identity.rank);

  // Powers first. Their slot count decides how many attribute points the trade leaves: each slot
  // over the rank's allowance costs 2 points, each slot given up returns 2 (§3.4). Scaling the
  // array to rank.points instead would ignore that and leave the budget over- or under-spent.
  target.powers = a.powers.slice(0, rank.powers).map((p) => {
    const parsed = R.parsePowerRef(p);
    return { name: parsed.name, level: parsed.level || 0, boosts: parsed.boost ? [parsed.boost] : [], limits: [], note: parsed.note || "" };
  });
  target.identity.reputationBase = rank.reputation;

  // Suggested arrays are tuned for Global Guardian; re-point proportionally to what is available.
  const suggested = { ...a.attributes };
  const total = ATTR_KEYS.reduce((n, k) => n + suggested[k], 0);
  const points = creationBudget(target).available;
  const scaled = {};
  for (const k of ATTR_KEYS) scaled[k] = clamp(Math.max(1, Math.round(suggested[k] * points / total)), 1, rank.attrMax);
  balanceTo(scaled, points, rank.attrMax);
  target.attributes = scaled;
}

/** Testable entry point: apply an archetype to any character at any rank. */
export function applyArchetypeTo(character, archetype, rankKey) {
  if (rankKey) character.identity.rank = rankKey;
  applyArchetype(archetype, character);
  return character;
}

function balanceTo(attrs, target, max) {
  let total = ATTR_KEYS.reduce((n, k) => n + attrs[k], 0);
  let guard = 200;
  while (total !== target && guard-- > 0) {
    const keys = ATTR_KEYS.slice().sort((a, b) => attrs[b] - attrs[a]);
    if (total > target) {
      const k = keys.find((k2) => attrs[k2] > 1);
      if (!k) break;
      attrs[k] -= 1; total -= 1;
    } else {
      const k = keys.reverse().find((k2) => attrs[k2] < max);
      if (!k) break;
      attrs[k] += 1; total += 1;
    }
  }
}

/* ---------------------------------------------------------------- step 3: attributes */

function stepAttributes(budget) {
  const wrap = el("div", {});
  const rank = budget.rank;
  wrap.append(el("p", { class: "lede", text: `Spend ${rank.points} points, nothing above ${rank.attrMax}. Trade 2 points for an extra power, gain 2 for each power you give up (minimum one), pay 1 point per extra talent or power source, and gain 1 point per drawback (maximum two).` }));

  const left = budget.remaining;
  wrap.append(el("p", { class: left > 0 ? "stat-line" : left === 0 ? "good" : "bad",
    text: left >= 0 ? `${left} point${left === 1 ? "" : "s"} left to spend.`
      : `Over budget by ${-left} point(s) — raise a power/talent trade or lower a score.` }));

  for (const attr of D.ATTRIBUTES) {
    const v = draft.attributes[attr.key];
    // A score may only rise while points remain: the budget can never be overspent (§3.4).
    const atMax = v >= rank.attrMax;
    const noPoints = left <= 0;
    wrap.append(el("div", { class: "attr-row" },
      el("div", { class: "attr-name" }, el("strong", { text: attr.name }), el("span", { class: "muted", text: attr.desc })),
      el("div", { class: "stepper" },
        el("button", { class: "icon-btn", disabled: v <= 1, "aria-label": `Decrease ${attr.name}`,
          onclick: () => { draft.attributes[attr.key] = Math.max(1, v - 1); render(); } }, "−"),
        el("span", { class: "attr-value", text: `${v}` }),
        el("button", {
          class: "icon-btn", disabled: atMax || noPoints,
          "aria-label": `Increase ${attr.name}`,
          title: atMax ? `${rank.name} caps attributes at ${rank.attrMax}.` : noPoints ? "No attribute points left." : null,
          onclick: () => {
            if (atMax) { showToast(`${rank.name} caps attributes at ${rank.attrMax}.`, { variant: "warn" }); return; }
            if (noPoints) { showToast("No points left. Lower another score, add a drawback, or give up a power.", { variant: "warn", timeout: 5000 }); return; }
            draft.attributes[attr.key] = v + 1;
            render();
          },
        }, "+")),
      el("span", { class: "score-desc", text: D.SCORE_DESCRIPTIONS[v] }),
      // The score against the rank's ceiling, drawn as a track of cells.
      el("span", { class: "attr-track", "aria-hidden": "true" },
        ...Array.from({ length: rank.attrMax }, (_, i) => el("span", { class: i < v ? "on" : "" })))));
  }

  const c = normalizeCharacter(draft);
  // The shape of the hero as the points go in — the same hexagon the Hero tab shows.
  wrap.append(el("div", { class: "attr-hex wizard-hex" }, attributeHex(draft.attributes, rank.attrMax,
    D.ATTRIBUTES.map((a) => `${a.name} ${draft.attributes[a.key]}`).join(", "))));
  wrap.append(el("div", { class: "derived-preview" },
    el("span", { text: `Health ${maxHealth(c)}` }),
    el("span", { text: `Resolve ${maxResolve(c)}` }),
    el("span", { text: `Slugfest Damage ${Derived.slugfestDamage(c)}` }),
    el("span", { text: `Lift ${Derived.liftLimit(c)}` })));
  return wrap;
}

/* ---------------------------------------------------------------- step 4: powers */

function stepPowers(budget) {
  const wrap = el("div", {});
  wrap.append(el("p", { class: "lede", text: `Power slots used: ${budget.powerSlots} of ${budget.rank.powers}. Each level above basic and each boost costs a slot; a limit is free and either raises the level one step or grants a boost for that power. Massive powers need Cosmic Champion rank; Monstrous is never available at creation.` }));

  const chosen = el("div", { class: "chosen-list" });
  draft.powers.forEach((p, i) => {
    const def = R.findPower(p.name);
    chosen.append(el("div", { class: "chosen" },
      el("div", {},
        el("strong", { text: R.powerDisplayName(p) }),
        def ? el("p", { class: "muted small", text: def.summary }) : el("p", { class: "warn small", text: "Not in the rules library." }),
        (p.boosts || []).length ? el("p", { class: "small", text: `Boosts: ${p.boosts.join(", ")}` }) : null,
        (p.limits || []).length ? el("p", { class: "small", text: `Limits: ${p.limits.join(", ")}` }) : null),
      el("div", { class: "chosen-actions" },
        def && def.levels ? el("button", { class: "btn tiny", onclick: () => cyclePowerLevel(i) }, "Level") : null,
        def && (def.boosts || []).length ? el("button", { class: "btn tiny", onclick: () => pickBoost(i) }, "Boost") : null,
        def && (def.limits || []).length ? el("button", { class: "btn tiny", onclick: () => pickLimit(i) }, "Limit") : null,
        el("button", { class: "btn tiny danger", onclick: () => { draft.powers.splice(i, 1); render(); } }, "Remove"))));
  });
  wrap.append(chosen);

  const search = el("input", { class: "input", type: "search", placeholder: "Search 69 powers…", oninput: () => renderList(search.value) });
  wrap.append(search);
  const list = el("div", { class: "power-picker" });
  wrap.append(list);

  function renderList(q = "") {
    clear(list);
    const needle = q.trim().toLowerCase();
    const byType = R.powersByType();
    for (const [type, powers] of Object.entries(byType)) {
      const matches = powers.filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.summary.toLowerCase().includes(needle));
      if (!matches.length) continue;
      list.append(el("h4", { class: "section type-head", "data-type": type }, iconFor(type) ? icon(iconFor(type), { size: 18 }) : null, `${type} (${matches.length})`));
      for (const p of matches) {
        list.append(el("button", { class: "power-option", "data-type": type, onclick: () => addPower(p) },
          el("strong", { text: p.name }), el("span", { class: "muted small", text: p.summary.slice(0, 110) + (p.summary.length > 110 ? "…" : "") })));
      }
    }
  }
  renderList();
  return wrap;
}

function addPower(def) {
  if (draft.powers.some((p) => p.name === def.name)) { showToast(`${def.name} is already chosen.`, { variant: "warn" }); return; }
  draft.powers.push({ name: def.name, level: 0, boosts: [], limits: [], note: "" });
  render();
}

function cyclePowerLevel(i) {
  const p = draft.powers[i];
  const def = R.findPower(p.name);
  const maxLevel = def.levels ? def.levels.length - 1 : 0;
  p.level = (p.level || 0) >= maxLevel ? 0 : (p.level || 0) + 1;
  render();
}

async function pickBoost(i) {
  const p = draft.powers[i];
  const def = R.findPower(p.name);
  const choice = await chooseModal(`${def.name} — boosts (each costs a power slot)`,
    def.boosts.map((b) => ({ label: b.name, hint: b.desc, value: b.name })));
  if (!choice) return;
  p.boosts = p.boosts || [];
  if (p.boosts.includes(choice)) p.boosts = p.boosts.filter((b) => b !== choice);
  else p.boosts.push(choice);
  render();
}

async function pickLimit(i) {
  const p = draft.powers[i];
  const def = R.findPower(p.name);
  const choice = await chooseModal(`${def.name} — limits (free; each pays for one level or one boost)`,
    def.limits.map((l) => ({ label: l.name, hint: l.desc, value: l.name })));
  if (!choice) return;
  p.limits = p.limits || [];
  if (p.limits.includes(choice)) p.limits = p.limits.filter((l) => l !== choice);
  else p.limits.push(choice);
  render();
}

/* ---------------------------------------------------------------- step 5: power sources */

function stepSources() {
  const wrap = el("div", {});
  wrap.append(el("p", { class: "lede", text: "Where your powers come from. Each source beyond the first costs 1 attribute point, but keeps some powers alive if another source is lost." }));
  const arche = R.findArchetype(draft.identity.archetype);
  const current = draft.identity.powerSources || [];

  if (arche) {
    wrap.append(el("h4", { class: "section", text: `${arche.name} suggestions` }));
    const row = el("div", { class: "chiprow" });
    arche.sources.forEach((s) => row.append(el("button", { class: `chip selectable ${current.includes(s) ? "selected" : ""}`, onclick: () => toggleSource(s) }, s)));
    row.append(el("button", { class: "chip", onclick: () => { toggleSource(arche.sources[d3() - 1]); } }, "Pick for me"));
    wrap.append(row);
  }

  if (current.length) {
    wrap.append(el("h4", { class: "section", text: `Chosen (${current.length})` }));
    wrap.append(el("div", { class: "chiprow" }, ...current.map((s) =>
      el("button", { class: "chip selectable selected", title: "Remove", "aria-label": `Remove ${s}`, onclick: () => toggleSource(s) }, `${s} `, icon("close", { size: 12 })))));
  }

  wrap.append(selectField("Add a power source (D66 table)",
    D.POWER_SOURCES.filter((s) => !current.includes(s.name))
      .map((s) => ({ value: s.name, label: `${s.roll} ${s.name}`, hint: s.desc })),
    "", (v) => { if (v) toggleSource(v); }, { placeholder: "Choose a source…" }));

  const picked = D.POWER_SOURCES.find((s) => current.includes(s.name));
  if (picked) wrap.append(el("p", { class: "muted small", text: picked.desc }));

  wrap.append(el("div", { class: "row-actions" },
    el("button", { class: "btn", onclick: () => {
      const v = d66();
      const hit = D.POWER_SOURCES.find((s) => s.roll === v);
      if (hit) { toggleSource(hit.name); showToast(`Rolled ${v}: ${hit.name}`); }
    } }, "Roll D66"),
    el("button", { class: "btn ghost", onclick: async () => {
      const own = await import("./ui.js").then((m) => m.promptModal("Describe your own power source.", { title: "Custom power source" }));
      if (own) toggleSource(own);
    } }, "Add your own")));
  return wrap;
}

function toggleSource(name) {
  const list = draft.identity.powerSources || (draft.identity.powerSources = []);
  const i = list.indexOf(name);
  if (i >= 0) list.splice(i, 1); else list.push(name);
  render();
}

/* ---------------------------------------------------------------- step 6: talents & drawbacks */

function stepTalents() {
  const wrap = el("div", {});
  const arche = R.findArchetype(draft.identity.archetype);
  const occ = R.findOccupation(draft.identity.occupation);
  {
    const free = D.CREATION_TRADES.freeTalents + (draft.identity.solo ? D.SOLO_BUILD.extraFreeTalents : 0);
    wrap.append(el("p", { class: "lede", text: `You get ${free} free talents: one hero talent and one occupation talent${draft.identity.solo ? `, plus ${D.SOLO_BUILD.extraFreeTalents} for solo play` : ""}. Extra talents cost 1 attribute point each. Drawbacks give 1 attribute point each, maximum two.` }));
    if (draft.identity.solo) wrap.append(el("p", { class: "muted small", text: `Solo recommendations: ${D.SOLO_BUILD.talentPicks.join(", ")}.` }));
  }

  if (arche) {
    wrap.append(el("h4", { class: "section", text: `Hero talents — ${arche.name} (D6)` }));
    wrap.append(talentRow(arche.talents, () => arche.talents[d6() - 1]));
  } else {
    wrap.append(el("h4", { class: "section", text: "Hero talent — free choice" }));
  }
  if (occ) {
    wrap.append(el("h4", { class: "section", text: `Occupation talents — ${occ.name} (D3)` }));
    wrap.append(talentRow(occ.talents, () => occ.talents[d3() - 1]));
  }

  wrap.append(el("h4", { class: "section", text: `All talents (${D.TALENTS.length})` }));
  const search = el("input", { class: "input", type: "search", placeholder: "Search talents…", oninput: () => renderAll(search.value) });
  wrap.append(search);
  const all = el("div", { class: "talent-picker" });
  wrap.append(all);
  function renderAll(q = "") {
    clear(all);
    const needle = q.trim().toLowerCase();
    for (const t of D.TALENTS) {
      if (needle && !t.name.toLowerCase().includes(needle) && !t.desc.toLowerCase().includes(needle)) continue;
      const taken = (draft.talents || []).filter((x) => R.findTalent(x.name)?.name === t.name).length;
      all.append(el("button", { class: `talent-option ${taken ? "selected" : ""}`, onclick: () => toggleTalent(t.name) },
        el("strong", { text: t.name + (taken > 1 ? ` ×${taken}` : "") }), el("span", { class: "muted small", text: t.desc })));
    }
  }
  renderAll();

  wrap.append(el("h4", { class: "section", text: "Drawbacks" }));
  const dgrid = el("div", { class: "source-grid" });
  const dsource = arche ? D.DRAWBACKS.filter((d) => arche.drawbacks.includes(d.name)) : D.DRAWBACKS;
  for (const d of dsource) {
    const taken = (draft.drawbacks || []).some((x) => x.name === d.name);
    dgrid.append(el("button", { class: `card selectable tight ${taken ? "selected" : ""}`, onclick: () => toggleDrawback(d) },
      el("strong", { text: d.name }), el("p", { class: "muted small", text: d.desc })));
  }
  wrap.append(dgrid);
  if (arche) wrap.append(el("button", { class: "btn ghost", onclick: () => { draft.identity.archetype = draft.identity.archetype; showAllDrawbacks(wrap); } }, "Show every drawback"));
  return wrap;

  function talentRow(names, roller) {
    const row = el("div", { class: "chiprow" });
    names.forEach((n) => {
      const has = (draft.talents || []).some((t) => t.name === n);
      row.append(el("button", { class: `chip selectable ${has ? "selected" : ""}`, onclick: () => toggleTalent(n) }, n));
    });
    row.append(el("button", { class: "chip", onclick: () => { const pick = roller(); toggleTalent(pick); showToast(`Rolled: ${pick}`); } }, "Roll"));
    return row;
  }
}

function showAllDrawbacks(wrap) {
  const grid = el("div", { class: "source-grid" });
  for (const d of D.DRAWBACKS) {
    const taken = (draft.drawbacks || []).some((x) => x.name === d.name);
    grid.append(el("button", { class: `card selectable tight ${taken ? "selected" : ""}`, onclick: () => toggleDrawback(d) },
      el("strong", { text: d.name }), el("p", { class: "muted small", text: d.desc })));
  }
  wrap.append(grid);
}

async function toggleTalent(name) {
  draft.talents = draft.talents || [];
  const def = R.findTalent(name);
  const existing = draft.talents.filter((t) => R.findTalent(t.name)?.name === (def?.name || name));
  const max = def?.maxRanks || 1;
  if (existing.length && existing.length >= max) {
    draft.talents = draft.talents.filter((t) => R.findTalent(t.name)?.name !== (def?.name || name));
  } else {
    // Knowledgeable is worthless without its subject — the +3 dice only apply inside it (§3.6).
    // The subject was never asked for, so the character's `subject` field was always empty.
    let subject = R.talentSubject(name);
    if (def?.needsSubject && !subject) {
      subject = await askTalentSubject(def.name);
      if (subject === null) return;
    }
    draft.talents.push(subject ? { name: def?.name || name, subject, rank: 1 } : { name, rank: 1 });
  }
  render();
}

/** The book's own D6 subject list, with the roll offered (§3.6, T-13). */
export async function askTalentSubject(talentName) {
  const pick = await chooseModal(`${talentName} — which subject?`, [
    ...D.KNOWLEDGEABLE_SUBJECTS.map((s) => ({ label: s.name, hint: s.desc, value: s.name })),
    { label: "Roll for it (D6)", hint: "Let the die choose", value: "__roll" },
  ]);
  if (!pick) return null;
  if (pick !== "__roll") return pick;
  const rolled = D.KNOWLEDGEABLE_SUBJECTS[d6() - 1];
  showToast(`Rolled: ${rolled.name}`);
  return rolled.name;
}

async function toggleDrawback(d) {
  draft.drawbacks = draft.drawbacks || [];
  const i = draft.drawbacks.findIndex((x) => x.name === d.name);
  if (i >= 0) draft.drawbacks.splice(i, 1);
  else {
    if (draft.drawbacks.length >= D.CREATION_TRADES.maxDrawbacks) {
      showToast(`You cannot start with more than ${D.CREATION_TRADES.maxDrawbacks} drawbacks.`, { variant: "warn" });
      return;
    }
    // Several drawbacks are defined with the GM and mean nothing unspecified (Alternate Form's
    // source, Cursed's circumstances, Phobic's phobia); the wizard never asked.
    let detail = "";
    if (d.needsDetail) {
      const v = await promptModal("Define the specifics with your GM — what exactly is it?",
        { title: d.name, hints: [d.desc] });
      if (v === null) return;
      detail = v;
    }
    draft.drawbacks.push({ name: d.name, detail });
  }
  render();
}

/* ---------------------------------------------------------------- step 7: occupation */

function stepOccupation() {
  const wrap = el("div", {});
  const arche = R.findArchetype(draft.identity.archetype);
  wrap.append(el("p", { class: "lede", text: "Your occupation sets your Resources score, gives an occupation talent and suggests a key relationship." }));
  const suggested = arche ? arche.occupations : null;
  if (suggested) {
    wrap.append(el("h4", { class: "section", text: `${arche.name} suggestions (D3)` }));
    const row = el("div", { class: "chiprow" });
    suggested.forEach((o) => row.append(el("button", { class: `chip selectable ${draft.identity.occupation === o ? "selected" : ""}`, onclick: () => selectOccupation(o) }, o)));
    row.append(el("button", { class: "chip", onclick: () => selectOccupation(suggested[d3() - 1]) }, "Pick for me"));
    wrap.append(row);
  }
  wrap.append(selectField("Occupation",
    D.OCCUPATIONS.map((o) => ({ value: o.name, label: o.name, hint: `Resources ${o.resources}` })),
    draft.identity.occupation, (v) => selectOccupation(v), { placeholder: "Choose an occupation…" }));

  const occ = R.findOccupation(draft.identity.occupation);
  if (occ) {
    wrap.append(el("div", { class: "card tight" },
      el("p", { text: occ.desc }),
      el("p", { class: "stat-line", text: `Resources ${occ.resources} — ${D.STANDARD_OF_LIVING[occ.resources]}` }),
      el("p", { class: "stat-line", text: `Occupation talents (D3): ${occ.talents.join(" / ")}` })));
  }

  if (occ) {
    wrap.append(el("h4", { class: "section", text: "Key relationship (D3)" }));
    const row = el("div", { class: "chiprow" });
    occ.relationships.forEach((rel) => {
      const has = (draft.identity.keyRelationships || []).some((k) => k.text === rel);
      row.append(el("button", { class: `chip selectable ${has ? "selected" : ""}`, onclick: () => toggleRelationship(rel) }, rel.split(".")[0]));
    });
    row.append(el("button", { class: "chip", onclick: () => toggleRelationship(occ.relationships[d3() - 1]) }, "Pick for me"));
    wrap.append(row);
    wrap.append(el("div", { class: "hooks" }, el("strong", { text: "Social scene hooks: " }), el("span", { text: occ.hooks.join(" · ") })));
  }
  return wrap;
}

function selectOccupation(name) {
  draft.identity.occupation = name;
  const occ = R.findOccupation(name);
  if (occ) draft.identity.resourcesBase = occ.resources;
  render();
}

function toggleRelationship(text) {
  const list = draft.identity.keyRelationships || (draft.identity.keyRelationships = []);
  const i = list.findIndex((k) => k.text === text);
  if (i >= 0) list.splice(i, 1);
  else if (list.length < 2) list.push({ name: "", text });
  else showToast("You already have two key relationships.", { variant: "warn" });
  render();
}

/* ---------------------------------------------------------------- step 8: personality */

function stepPersonality() {
  const wrap = el("div", {});
  const arche = R.findArchetype(draft.identity.archetype);
  wrap.append(el("p", { class: "lede", text: "Personality (two traits), drive and flaw. Playing to each of them earns karma at the end of the session; overcoming your flaw earns two and removes it." }));

  if (arche) {
    const traits = draft.identity.personality || [];
    const opts = arche.personality.map((p) => ({ value: p, label: p }));
    wrap.append(selectField("Personality trait 1 (D6)", opts, traits[0] || "",
      (v) => { setTrait(0, v); }, { placeholder: "Choose a trait…" }));
    wrap.append(selectField("Personality trait 2 (D6)", opts, traits[1] || "",
      (v) => { setTrait(1, v); }, { placeholder: "Choose a trait…" }));
    wrap.append(el("button", { class: "btn ghost", onclick: () => {
      setTrait(0, arche.personality[d6() - 1]);
      let second = arche.personality[d6() - 1];
      if (second === draft.identity.personality[0]) second = arche.personality[(arche.personality.indexOf(second) + 1) % arche.personality.length];
      setTrait(1, second);
    } }, "Roll both (D6 ×2)"));

    wrap.append(selectField("Drive (D3)", arche.drives.map((d) => ({ value: d, label: d })),
      draft.identity.drive, (v) => { draft.identity.drive = v; render(); }, { placeholder: "Choose a drive…" }));
    wrap.append(el("button", { class: "btn ghost", onclick: () => { draft.identity.drive = arche.drives[d3() - 1]; render(); } }, "Pick for me"));

    wrap.append(selectField("Flaw (D3)", arche.flaws.map((f) => ({ value: f, label: f })),
      draft.identity.flaw, (v) => { draft.identity.flaw = v; render(); }, { placeholder: "Choose a flaw…" }));
    wrap.append(el("button", { class: "btn ghost", onclick: () => { draft.identity.flaw = arche.flaws[d3() - 1]; render(); } }, "Pick for me"));
  }

  wrap.append(el("h4", { class: "section", text: "Or write your own" }));
  wrap.append(field("Personality (comma separated)", (draft.identity.personality || []).join(", "), (v) => { draft.identity.personality = v.split(",").map((s) => s.trim()).filter(Boolean); }));
  wrap.append(field("Drive", draft.identity.drive, (v) => { draft.identity.drive = v; }));
  wrap.append(field("Flaw", draft.identity.flaw, (v) => { draft.identity.flaw = v; }));
  return wrap;
}

/** Set one of the two personality slots without letting the same trait fill both. */
function setTrait(index, value) {
  const list = draft.identity.personality || (draft.identity.personality = []);
  const other = list[1 - index];
  if (value && value === other) { showToast("Pick two different traits.", { variant: "warn" }); return; }
  if (value) list[index] = value; else list.splice(index, 1);
  draft.identity.personality = list.filter(Boolean).slice(0, 2);
  render();
}

function togglePersonality(p) {
  const list = draft.identity.personality || (draft.identity.personality = []);
  const i = list.indexOf(p);
  if (i >= 0) list.splice(i, 1);
  else if (list.length < 2) list.push(p);
  else { list.shift(); list.push(p); }
  render();
}

/* ---------------------------------------------------------------- step 9: names & finish */

function stepFinish() {
  const wrap = el("div", {});
  const arche = R.findArchetype(draft.identity.archetype);
  wrap.append(field("Real name (optional)", draft.identity.realName, (v) => { draft.identity.realName = v; }));
  wrap.append(field("Hero name", draft.identity.heroName, (v) => { draft.identity.heroName = v; }));
  if (arche) {
    wrap.append(selectField(`Ideas for a hero name (${arche.name})`,
      arche.names.map((n) => ({ value: n, label: n })), draft.identity.heroName,
      (v) => { draft.identity.heroName = v; render(); }, { placeholder: "Choose a suggested name…" }));
    wrap.append(el("button", { class: "btn ghost", onclick: () => { draft.identity.heroName = arche.names[d3() - 1]; render(); } }, "Pick for me"));
  }
  wrap.append(field("Appearance", draft.identity.appearance, (v) => { draft.identity.appearance = v; }, true));
  wrap.append(el("label", { class: "check" },
    el("input", { type: "checkbox", checked: draft.identity.identitySecret, onchange: (e) => { draft.identity.identitySecret = e.target.checked; } }),
    " Secret identity"));

  const v = validateCharacter(normalizeCharacter(draft));
  const report = el("div", { class: "validation" });
  // Each problem links to the step that fixes it, so "not legal" is never a dead end.
  const item = (e) => {
    const to = fixStepFor(e);
    return el("li", {}, e, to === null ? null : el("button", { class: "btn tiny ghost wizard-fix", onclick: () => { step = to; render(); } },
      `Fix it — step ${to + 1}: ${STEPS[to]}`));
  };
  if (v.errors.length) report.append(el("h4", { class: "bad", text: "Not legal yet" }), el("ul", {}, ...v.errors.map(item)));
  if (v.warnings.length) report.append(el("h4", { class: "warn", text: "Warnings" }), el("ul", {}, ...v.warnings.map(item)));
  if (!v.errors.length && !v.warnings.length) report.append(el("p", { class: "good", text: "Everything fits the rules. Your hero is ready to play." }));
  wrap.append(report);
  return wrap;
}

/** Which wizard step owns a validation message (derived.validateCharacter's wording). */
function fixStepFor(msg) {
  if (/attribute point|must be at least 1|exceeds the .* maximum|^(FIGHTING|AGILITY|STRENGTH|REASON|INTUITION|PRESENCE)\b/i.test(msg)) return 2;
  if (/power source/i.test(msg)) return 4;
  if (/power|Massive|Monstrous| level\./i.test(msg)) return 3;
  if (/drawback|talent|can only be taken/i.test(msg)) return 5;
  if (/occupation/i.test(msg)) return 6;
  return null;
}

function field(label, value, onInput, multiline = false) {
  const input = multiline ? el("textarea", { class: "input", rows: 3 }) : el("input", { class: "input", type: "text" });
  input.value = value || "";
  input.addEventListener("input", () => onInput(input.value));
  return el("label", { class: "field" }, el("span", { text: label }), input);
}

async function finish() {
  const c = normalizeCharacter(draft);
  const v = validateCharacter(c);
  if (v.errors.length) {
    const go = await confirmModal(`This build has ${v.errors.length} rules problem(s):\n\n${v.errors.join("\n")}\n\nSave anyway?`, { title: "Illegal build", confirmLabel: "Save anyway", cancelLabel: "Fix it first", variant: "warn" });
    if (!go) {
      const to = fixStepFor(v.errors[0]);
      if (to !== null) { step = to; render(); }
      return;
    }
  }
  c.state.health = maxHealth(c);
  c.state.resolve = maxResolve(c);
  const saved = Store.saveCharacter(c);
  Store.setActiveCharacter(saved.id);
  draft = null;
  localStorage.removeItem(DRAFT_KEY);
  announce(`${saved.identity.heroName || "Your hero"} created.`);
  showToast(`${saved.identity.heroName || "Hero"} created.`, { variant: "good", timeout: 7000, action: playAction() });
  location.hash = "#/sheet";
}

/** The step after making a hero is playing one: Crisis Mode's loop, or the session controls on Home. */
function playAction() {
  return Settings.soloMode()
    ? { label: "Start playing — the story", onClick: () => { location.hash = "#/story"; } }
    : { label: "Start playing — session on Home", onClick: () => { location.hash = "#/home"; } };
}

/* ---------------------------------------------------------------- pregens */

export function pregenToCharacter(p) {
  const c = blankCharacter();
  c.identity = {
    ...c.identity,
    realName: "", heroName: p.name, rank: "global", role: p.role || "", archetype: "", occupation: p.occupation || "",
    powerSources: p.powerSource ? [p.powerSource] : [], personality: p.personality || [],
    drive: p.drive || "", flaw: p.flaw || "", appearance: p.descriptor || "",
    keyRelationships: [], identitySecret: true, pregen: true,
    reputationBase: p.reputation ?? 0, resourcesBase: p.resources ?? 3,
  };
  c.attributes = { ...p.attrs };
  c.altAttributes = p.altAttrs || null;
  c.powers = (p.powers || []).map((s) => {
    const parsed = R.parsePowerRef(s.split(" (")[0].split(" — ")[0]);
    const boosts = [...String(s).matchAll(/Boosts?:\s*([^;)]+)/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
    const limits = [...String(s).matchAll(/Limits?:\s*([^;)]+)/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
    return { name: parsed.name, level: parsed.level || 0, boosts, limits, note: s };
  });
  c.talents = (p.talents || []).map((t) => {
    const m = String(t).match(/^(.*?)\s*×\s*(\d+)$/);
    return m ? { name: m[1].trim(), rank: Number(m[2]) } : { name: t, rank: 1 };
  });
  c.drawbacks = (p.drawbacks || []).map((d) => ({ name: String(d).split(":")[0].trim(), detail: String(d) }));
  c.publishedMax = { health: p.health, resolve: p.resolve, slugfest: p.slugfest };
  // The book prints a second block for the alternate form; only what it prints is carried.
  if (p.altHealth != null || p.altResolve != null || p.altSlugfest != null) {
    c.publishedMax.alt = { health: p.altHealth, resolve: p.altResolve, slugfest: p.altSlugfest };
  }
  c.state.health = p.health;
  c.state.resolve = p.resolve;
  c.notes = p.special ? p.special.join("\n\n") : "";
  return c;
}

export async function instantiatePregen(p) {
  const c = pregenToCharacter(p);
  const saved = Store.saveCharacter(c);
  Store.setActiveCharacter(saved.id);
  showToast(`${p.name} added as a playable hero (published stat block).`, { variant: "good", timeout: 7000, action: playAction() });
  location.hash = "#/sheet";
  return saved;
}

export function listPregens() { return PREGENS; }

/* ---------------------------------------------------------------- team wizard */

export function openTeamWizard(onDone) {
  const team = Store.getTeam() || Store.blankTeam();
  const rank = R.findRank(team.rank || Store.activeCharacter()?.identity?.rank || "global");
  team.rank = rank.key;

  const body = el("div", { class: "team-wizard" });
  const render2 = () => {
    clear(body);
    body.append(
      field("Team name", team.name, (v) => { team.name = v; }),
      el("div", { class: "chiprow" }, ...D.TEAM_NAME_SUGGESTIONS.map((n) => el("button", { class: "chip", onclick: () => { team.name = n; render2(); } }, n))),
      field("Purpose", team.purpose, (v) => { team.purpose = v; }, true),
      field("Background", team.background, (v) => { team.background = v; }, true),
      el("h4", { class: "section", text: `Base — ${rank.name} sample locations` }),
      el("div", { class: "chiprow" }, ...rank.baseLocations.map((l) => el("button", { class: `chip selectable ${team.base.location === l ? "selected" : ""}`, onclick: () => { team.base.location = l; render2(); } }, l))),
      field("Base location", team.base.location, (v) => { team.base.location = v; }),
      field("Base description", team.base.description, (v) => { team.base.description = v; }, true),
      el("h4", { class: "section", text: `Starting upgrades — ${rank.baseUpgrades} at ${rank.name} rank (${(team.base.upgrades || []).length} chosen)` }),
      el("p", { class: "muted small", text: "Recommended for a new team: Concealment, Team Vehicle, Training Facilities." }),
      upgradeGrid(),
      vehicleSection(),
      el("h4", { class: "section", text: "Session zero questions" }),
      el("ul", { class: "muted" }, ...D.TEAM_QUESTIONS.sessionZero.map((q) => el("li", { text: q }))),
      disbandBlock());
  };

  // A team could be created and edited but never removed, so a wrong one was permanent.
  function disbandBlock() {
    if (!Store.getTeam()) return null;
    return el("div", {},
      el("h4", { class: "section", text: "Disband" }),
      el("p", { class: "muted small", text: "Removes the team, its base and its upgrades. Heroes, karma and the journal are untouched." }),
      el("button", { class: "btn tiny danger", onclick: async () => {
        if (!await confirmModal(`Disband ${team.name || "the team"}? The base and its upgrades go with it.`,
          { title: "Disband team", variant: "danger", confirmLabel: "Disband" })) return;
        Store.deleteTeam();
        showToast("Team disbanded.", { variant: "warn" });
        if (onDone) onDone(null);
        m.close(null);
      } }, "Disband this team"));
  }

  /**
   * The team vehicle. `team.vehicle` has been in the schema since Phase 0 and had no UI, so the
   * Team Vehicle upgrade could be bought and the vehicle itself never chosen. Rank gates the list
   * (T-31) and the stats come from the Ch.4 vehicle table.
   */
  function vehicleSection() {
    const hasUpgrade = (team.base.upgrades || []).some((u) => u.name === "Team Vehicle");
    const wrap = el("div", {}, el("h4", { class: "section", text: "Team vehicle" }));
    if (!hasUpgrade) {
      wrap.append(el("p", { class: "muted small", text: "Take the Team Vehicle base upgrade to give the team a vehicle." }));
      return wrap;
    }
    const allowed = rank.vehicles || [];
    wrap.append(el("p", { class: "muted small", text: `${rank.name} teams may run: ${allowed.join(", ")}.` }));
    wrap.append(el("div", { class: "chiprow" }, ...allowed.map((v) => {
      const stat = D.VEHICLES.find((x) => x.name === v);
      return el("button", {
        class: `chip selectable ${team.vehicle?.type === v ? "selected" : ""}`,
        title: stat ? `Passengers ${stat.passengers} · Speed ${stat.speed} · Durability ${stat.durability} · Armor ${stat.armor}` : "",
        onclick: () => {
          team.vehicle = team.vehicle?.type === v ? null : { type: v, name: team.vehicle?.name || "", mods: [] };
          render2();
        },
      }, v);
    })));
    if (team.vehicle) {
      const stat = D.VEHICLES.find((x) => x.name === team.vehicle.type);
      if (stat) {
        wrap.append(el("p", { class: "stat-line", text: `Passengers ${stat.passengers} · Maneuverability ${stat.maneuver ?? "—"} · Speed ${stat.speed} · Durability ${stat.durability} · Armor ${stat.armor}` }));
      }
      wrap.append(field("Vehicle name", team.vehicle.name, (v) => { team.vehicle.name = v; }));
      // The vehicle upgrades already bought are the vehicle's modifications.
      const mods = (team.base.upgrades || []).filter((u) => /^Vehicle /.test(u.name)).map((u) => u.name);
      team.vehicle.mods = mods;
      wrap.append(el("p", { class: "muted small", text: mods.length ? `Modifications: ${mods.join(", ")}` : "No vehicle upgrades bought yet." }));
    }
    return wrap;
  }

  /** Upgrades whose prerequisite is another upgrade can never be bought around (Ch.7). */
  const upgradePrereq = (u) => (D.BASE_UPGRADES.some((x) => x.name === u.prereq) ? u.prereq : null);
  const heldUpgrade = (name) => (team.base.upgrades || []).some((x) => x.name === name);
  const dependents = (name) => D.BASE_UPGRADES.filter((u) => upgradePrereq(u) === name && heldUpgrade(u.name)).map((u) => u.name);

  function upgradeGrid() {
    const grid = el("div", { class: "source-grid" });
    for (const u of D.BASE_UPGRADES) {
      const have = (team.base.upgrades || []).filter((x) => x.name === u.name).length;
      const needs = upgradePrereq(u);
      const locked = !!needs && !heldUpgrade(needs);
      grid.append(el("button", {
        class: `card selectable tight ${have ? "selected" : ""}`,
        disabled: locked && !have,
        title: locked && !have ? `Needs ${needs} first` : "",
        onclick: () => {
          team.base.upgrades = team.base.upgrades || [];
          const allowance = rank.baseUpgrades;
          const taken = team.base.upgrades.length;
          if (have >= (u.repeat || 1)) {
            // At the cap a tap removes one, never the whole stack — that lost picks silently.
            const blocked = dependents(u.name);
            if (have === 1 && blocked.length) {
              showToast(`${blocked.join(" and ")} needs ${u.name}. Remove that first.`, { variant: "warn", timeout: 6000 });
              return;
            }
            team.base.upgrades.splice(team.base.upgrades.map((x) => x.name).lastIndexOf(u.name), 1);
          } else {
            // Starting upgrades are capped by rank; more are bought later with karma (§3.8).
            if (taken >= allowance) {
              showToast(`${rank.name} teams start with ${allowance} upgrade${allowance === 1 ? "" : "s"}. Buy more later with karma, from the sheet.`,
                { variant: "warn", timeout: 6000 });
              return;
            }
            team.base.upgrades.push({ name: u.name, at: Date.now() });
          }
          render2();
        },
      },
        el("strong", { text: u.name + (have > 1 ? ` ×${have}` : "") }),
        el("p", { class: "muted small", text: u.desc }),
        u.prereq ? el("p", { class: "stat-line", text: `Prerequisite: ${u.prereq}${locked && !have ? " — not met" : ""}` }) : null));
    }
    return grid;
  }

  render2();
  const m = modal({
    title: "Your team & base", body, size: "wide",
    actions: [
      { label: "Cancel", value: null, variant: "ghost" },
      { label: "Save team", variant: "primary", onClick: () => { Store.saveTeam(team); showToast("Team saved."); if (onDone) onDone(team); return team; } },
    ],
  });
  return m.promise;
}
