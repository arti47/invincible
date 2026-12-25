// power-automation.js — "tap to use" resolution for powers and mechanically-loaded talents.
// Deducts stress, rolls the right attribute, and reports the printed effect for the chosen level.

import { el, clamp, dieEl } from "./core.js";
import { modal, showToast, announce, chooseModal, sfx } from "./ui.js";
import { ideaChips } from "./plain.js";
import * as R from "./rules.js";
import { D } from "./rules.js";
import * as Derived from "./derived.js";
import * as Roller from "./roller.js";
import { updateCharacter } from "./store.js";
import { Settings } from "./settings.js";

/** Everything the engine knows how to do with a power entry at its current level. */
export function powerActions(character, entry) {
  const def = R.findPower(entry.name);
  if (!def) return [];
  const level = entry.level || 0;
  const actions = [];
  const boosts = (entry.boosts || []).map((b) => String(b).toLowerCase());

  const damage = R.powerValue(def, "damage", level);
  if (damage !== undefined && def.attack) {
    actions.push({
      key: "attack", label: `${def.attack === "slugfest" ? "Slugfest" : "Shooting"} attack (Damage ${damage})`,
      attr: def.attack === "slugfest" ? "fighting" : "agility",
      kind: def.attack, damage, range: R.powerValue(def, "range", level),
    });
  } else if (damage !== undefined) {
    actions.push({ key: "attack", label: `Shooting attack (Damage ${damage})`, attr: "agility", kind: "shooting", damage, range: R.powerValue(def, "range", level) });
  }
  if (def.roll && damage === undefined) {
    actions.push({ key: "roll", label: `Roll ${(def.rollAttr || R.powerAttribute(def)).toUpperCase()}`, attr: def.rollAttr || R.powerAttribute(def) });
  }
  const armor = R.powerValue(def, "armor", level) ?? R.powerValue(def, "barrierArmor", level);
  if (armor !== undefined) actions.push({ key: "armor", label: `Apply Armor ${armor}`, armor });
  const move = R.powerValue(def, "move", level);
  if (move) actions.push({ key: "move", label: `Move ${move[0]} zones (${move[1]} for 1 stress)`, move });
  const heal = def.healPerSix;
  if (heal) actions.push({ key: "heal", label: `Heal ${heal} Health per 6 (PRESENCE)`, attr: "presence", healPerSix: heal });
  if (def.copyBonus) actions.push({ key: "duplicate", label: `Create duplicates (copy bonus +${R.powerValue(def, "copyBonus", level)})`, cost: 1 });
  if (def.name === "QUICKNESS") actions.push({ key: "quickness", label: "Take 1 stress for an extra action", cost: 1 });
  if (!actions.length) actions.push({ key: "describe", label: "Use as printed (no roll needed)" });

  for (const b of def.boosts || []) {
    if (boosts.includes(b.name.toLowerCase())) actions.push({ key: `boost:${b.name}`, label: `Boost: ${b.name}`, boost: b });
  }
  return actions;
}

/**
 * The mechanical fields a power carries beyond damage and range. They were extracted at Phase 0
 * and read by nothing, so the dialog never said that a power hits the whole zone, inflicts a
 * condition, halves armor or has a weight rating — the player had to know from the book.
 */
function mechanicsLine(def, level) {
  const at = (key) => R.powerValue(def, key, level);
  const bits = [];
  if (def.areaEffect) bits.push("Hits everyone in the zone — each target dodges separately");
  if (def.halvesArmor) bits.push("Halves the target's Armor");
  if (def.damageAsStress) bits.push("Damage is dealt as stress, not Health");
  if (def.condition) bits.push(`Inflicts: ${R.findCondition(def.condition)?.name || def.condition}`);
  if (def.breakFreeDice) bits.push(`Break free at ${at("breakFreeDice")} dice`);
  if (def.grappleDice) bits.push(`Grapple with ${at("grappleDice")} dice`);
  if (def.bonusDice) bits.push(`+${def.bonusDice} dice`);
  if (def.resistDice) bits.push(`Resist with ${at("resistDice")} dice`);
  if (def.stressArmor) bits.push(`Stress Armor ${at("stressArmor")}`);
  if (def.weightRating) bits.push(`Weight rating ${at("weightRating")} (${D.LIFT_TABLE[at("weightRating")] || "—"})`);
  if (def.maxBarriers) bits.push(`Up to ${at("maxBarriers")} barriers`);
  if (def.intensityBoost) bits.push(`Fire Intensity ${at("intensityBoost")}`);
  if (def.sizeShift) bits.push(`Size shift ±${at("sizeShift")}`);
  if (def.itemBonus) bits.push(`Item bonus +${at("itemBonus")}`);
  if (def.chargeBonus) bits.push(`+${def.chargeBonus} to charge attacks`);
  if (def.touchDamage) bits.push(`Touch damage ${def.touchDamage}`);
  if (def.healPerTurn) bits.push(`Heals ${def.healPerTurn} Health per turn`);
  if (def.critTimeReduction) bits.push(`Critical injuries heal ${def.critTimeReduction} time categories faster`);
  if (!bits.length) return null;
  return el("ul", { class: "power-mechanics small" }, ...bits.map((t) => el("li", { text: t })));
}

function levelText(def, level) {
  if (!def.levels) return def.summary;
  return `${def.summary}\n\n${D.POWER_LEVELS[level]}: ${def.levels[Math.min(level, def.levels.length - 1)]}`;
}

/** Open the resolution sheet for a power. Always returns a non-empty dialog (regression check). */
export async function usePower(character, entry, { onResolved } = {}) {
  const def = R.findPower(entry.name);
  if (!def) { showToast(`No rules entry for "${entry.name}".`, { variant: "warn" }); return null; }
  const level = entry.level || 0;
  const actions = powerActions(character, entry);

  const body = el("div", { class: "power-sheet" },
    el("p", { class: "muted", text: `${def.type} power · ${D.POWER_TYPES[def.type].note}` }),
    el("p", { text: levelText(def, level) }),
    (entry.boosts || []).length ? el("p", { class: "chiprow" }, ...(entry.boosts || []).map((b) => el("span", { class: "chip", text: `Boost: ${b}` }))) : null,
    (entry.limits || []).length ? el("p", { class: "chiprow" }, ...(entry.limits || []).map((l) => el("span", { class: "chip warn", text: `Limit: ${l}` }))) : null,
    mechanicsLine(def, level),
    el("div", { class: "action-list" }),
    el("p", { class: "cite" },
      el("a", { href: "#/rules/powers", class: "rules-link" }, "Rules: Using powers")));

  const list = body.querySelector(".action-list");
  const m = modal({ title: R.powerDisplayName({ name: def.name, level }), body, actions: [{ label: "Close", variant: "ghost" }] });

  for (const a of actions) {
    list.append(el("button", { class: "choice", onclick: async () => {
      const result = await resolveAction(character, entry, def, a);
      if (result) { m.close(); if (onResolved) onResolved(result); }
    } }, el("span", { class: "choice-label", text: a.label })));
  }
  return m.promise;
}

async function resolveAction(character, entry, def, action) {
  const level = entry.level || 0;

  if (action.key === "describe") {
    showToast(`${def.name}: used as printed — no roll needed.`);
    return { kind: "describe" };
  }

  if (action.key === "armor") {
    updateCharacter((c) => {
      c.state.scene.barriers = c.state.scene.barriers || [];
      c.state.scene.barriers.push({ name: def.name, armor: action.armor, at: Date.now() });
    }, { id: character.id });
    showToast(`${def.name}: Armor ${action.armor} active until it is breached or the scene ends.`);
    return { kind: "armor", armor: action.armor };
  }

  if (action.key === "move") {
    const far = await chooseModal("How far?", [
      { label: `${action.move[0]} zones (free)`, value: 0 },
      { label: `${action.move[1]} zones (1 stress)`, value: 1 },
    ]);
    if (far === null) return null;
    if (far) spendStress(character, 1, `${def.name} — extended move`);
    showToast(`${def.name}: moved ${far ? action.move[1] : action.move[0]} zones.`);
    return { kind: "move", stress: far };
  }

  if (action.key === "quickness" || action.key === "duplicate") {
    spendStress(character, action.cost || 1, def.name);
    showToast(`${def.name}: ${action.label}.`);
    return { kind: action.key, stress: action.cost || 1 };
  }

  if (action.boost) {
    showToast(`${def.name} — ${action.boost.name}: ${action.boost.desc}`, { timeout: 6000 });
    return { kind: "boost", boost: action.boost };
  }

  // Rolled actions.
  const manual = Settings.manualDice() ? await askManualFaces() : null;
  if (action.kind) {
    const r = Roller.makeAttack(character, action.kind, {
      power: def.name, powerLevel: level, manualFaces: manual,
      targetName: null, meta: { power: def.name },
    });
    announce(`${def.name}: ${r.sixes} successes.`);
    showRollResult(character, r, { damage: action.damage, power: def });
    return { kind: "attack", roll: r };
  }

  const attr = action.attr || R.powerAttribute(def);
  const r = Roller.roll(character, attr, `${def.name}`, { manualFaces: manual, meta: { power: def.name } });
  announce(`${def.name}: ${r.sixes} successes.`);
  if (action.healPerSix && r.sixes > 0) {
    const healed = r.sixes * action.healPerSix;
    updateCharacter((c) => {
      c.state.health = clamp(c.state.health + healed, 0, Derived.maxHealth(c));
      c.state.broken = c.state.health <= 0;
    }, { id: character.id });
    showToast(`${def.name}: healed ${healed} Health.`);
  }
  showRollResult(character, r, { power: def });
  return { kind: "roll", roll: r };
}

export function spendStress(character, amount, reason) {
  updateCharacter((c) => {
    c.state.resolve = clamp(c.state.resolve - amount, 0, Derived.maxResolve(c));
  }, { id: character.id });
  if (reason) announce(`${amount} stress taken: ${reason}.`);
}

export async function askManualFaces() {
  const input = el("input", { class: "input", type: "text", placeholder: "e.g. 6 3 1 5 6", inputmode: "numeric" });
  const m = modal({
    title: "Enter the faces you rolled",
    body: el("div", {}, el("p", { text: "Type each die face, separated by spaces." }), input),
    actions: [{ label: "Roll digitally instead", value: null, variant: "ghost" }, { label: "Use these", variant: "primary", onClick: () => input.value }],
  });
  const raw = await m.promise;
  if (!raw) return null;
  const faces = String(raw).split(/[^1-6]+/).filter(Boolean).map(Number);
  return faces.length ? faces : null;
}

/** The push control says its price; the result then says what it cost (§3.1: 1 stress per 1). */
export const PUSH_LABEL = "Push: try again (each 1 costs 1 Resolve)";
/** Before a push: which dice roll again, and that the 1s already showing are part of the price. */
export function pushNote(r, resolve) {
  const n = r.ones;
  return el("p", { class: "muted small push-note", text: `Pushing rolls the dice again, except the 6s and 1s. Every 1 then costs 1 Resolve, your hero's staying power (${resolve} left).${
    n ? ` The ${n === 1 ? "1 you already have counts" : `${n} ones you already have count`} too, so it costs at least ${n}.` : ""}` });
}
export function pushCost(r) {
  if (!r.pushes) return null;
  return el("p", { class: r.stressTaken ? "warn" : "good", text: r.stressTaken
    ? `Trying again cost you ${r.stressTaken} Resolve: one for each 1.` : "Trying again cost you nothing: no 1s." });
}

/** Shared result panel used by the roller, sheet and combat screens. */
export function showRollResult(character, r, { damage = null, power = null, onPushed } = {}) {
  const diceRow = el("div", { class: "dice-row", "aria-label": `Dice: ${r.dice.join(", ")}` },
    ...r.dice.map((v, i) => dieEl(v, i)));
  const outcome = Roller.describeOutcome(r);
  // Bot readings (play-bots): the numbers a referee re-works from the rules. Invisible.
  const body = el("div", { class: "roll-result", "data-bot": "roll-result", "data-bot-attr": r.attr || "", "data-bot-base": r.base ?? "",
    "data-bot-mods": String((r.mods || []).reduce((n, m) => n + (m.value || 0), 0)), "data-bot-pool": r.pool, "data-bot-dice": r.dice.join(","),
    "data-bot-sixes": r.sixes, "data-bot-ones": r.ones, "data-bot-pushes": r.pushes, "data-bot-stress": r.stressTaken,
    "data-bot-outcome": r.sixes ? "success" : "failure", "data-bot-stunts": r.sixes > 1 ? r.sixes - 1 : 0,
    "data-bot-predice": (r.preDice || []).join(","), "data-bot-passive": r.passive ? "1" : "", "data-bot-defending": r.defending ? "1" : "" },
    el("p", { class: "roll-pool", text: `${r.label} — ${r.pool} ${r.pool === 1 ? "die" : "dice"}${r.mods.length ? ` (${r.mods.map((m) => `${m.label} ${m.value > 0 ? "+" : ""}${m.value}`).join(", ")})` : ""}` }),
    diceRow,
    el("p", { class: `outcome ${r.sixes ? "good" : "bad"}`, text: r.sixes > 1 ? "It worked, better than planned!" : r.sixes ? "It worked!" : "It did not work." }),
    pushCost(r),
    damage !== null ? el("p", { text: `Damage on a hit: ${damage} (reduced by the target's Armor).` }) : null,
    r.sixes > 1 ? el("p", { text: `One 6 is enough. You have ${r.sixes - 1} extra, so add ${r.sixes === 2 ? "one good thing" : `up to ${r.sixes - 1} good things`} of your own.` })
      : r.sixes ? null : el("p", { text: "You need at least one 6. Say what goes wrong, and the story goes on." }),
    r.sixes > 1 ? ideaChips("great") : null,
    el("p", { class: "muted small fine", text: `${r.sixes ? `${r.sixes} six${r.sixes === 1 ? "" : "es"}` : "No 6s"} · ${outcome}${r.sixes > 1 ? " (a stunt is an extra good effect)" : ""}` }),
    power ? el("p", { class: "cite" }, el("a", { href: "#/rules/powers", class: "rules-link" }, "Rules: Using powers")) : null);

  // Lettering, one burst per result: a push that landed, else spare 6s for stunts.
  if (r.pushes) sfx(body, "PUSH!", "zap");
  else if (r.sixes > 1) sfx(body, "SIX!");
  const pushCheck = Roller.canPush(character, r);
  // A control that silently disappears reads as a missing feature, not a rule. Say why.
  if (!pushCheck.ok && pushCheck.reason) {
    body.append(el("p", { class: "muted small", text: `No more tries: ${pushCheck.reason}` }));
  } else if (pushCheck.ok) {
    body.append(pushNote(r, character.state.resolve));
  }
  const actions = [{ label: "Done", variant: "primary" }];
  if (pushCheck.ok) {
    actions.unshift({
      label: PUSH_LABEL, variant: "warn", keepOpen: true,
      onClick: async (close) => {
        r.preDice = r.dice.slice();
        const manual = Settings.manualDice() ? await askManualFaces() : null;
        const res = Roller.pushRoll(character, r, manual);
        if (!res.ok) { showToast(res.reason, { variant: "warn" }); return; }
        if (res.stress) {
          const indomitable = R.hasTalent(character, "Indomitable") && !character.state.indomitableUsed;
          if (indomitable) {
            const use = await confirmIndomitable(res.stress);
            if (use) {
              updateCharacter((c) => { c.state.indomitableUsed = true; }, { id: character.id });
              showToast("Indomitable: all 1s ignored for this push.");
            } else spendStress(character, res.stress, "pushing the roll");
          } else spendStress(character, res.stress, "pushing the roll");
        }
        close();
        showRollResult(character, r, { damage, power, onPushed });
        if (onPushed) onPushed(r);
      },
    });
  }
  announce(`${r.label}: ${outcome}.`);
  return modal({ title: "Roll result", body, actions, beat: true });
}

async function confirmIndomitable(stress) {
  const m = modal({
    title: "Indomitable",
    body: el("p", { text: `This push would cost ${stress} stress. Indomitable lets you ignore every 1 once per session. Use it now?` }),
    actions: [{ label: `Take ${stress} stress`, value: false, variant: "ghost" }, { label: "Use Indomitable", value: true, variant: "primary" }],
  });
  return m.promise;
}

/** Talents that do something mechanical when tapped. */
export function talentActions(character, talentName) {
  const def = R.findTalent(talentName);
  if (!def) return [];
  const t = def.effect?.type;
  const out = [];
  if (t === "roll") out.push({ label: `Roll ${def.effect.attr.toUpperCase()}`, attr: def.effect.attr });
  if (def.name === "Leader") out.push({ label: "Rousing speech (1 stress, PRESENCE)", attr: "presence", cost: 1, group: true });
  if (def.name === "Inspiration") out.push({ label: "Transfer up to 5 stress to an ally's Resolve", transfer: true });
  if (def.name === "Loner") out.push({ label: "Recover Resolve without a social scene", loner: true });
  if (def.name === "Menacing") out.push({ label: "Intimidate with STRENGTH +2", attr: "strength", bonus: 2 });
  if (def.name === "Analysis" || def.name === "Investigator" || def.name === "Unconventional Wisdom") {
    // already covered by the roll action above
  }
  return out;
}

export async function useTalent(character, talentName) {
  const def = R.findTalent(talentName);
  if (!def) return null;
  const actions = talentActions(character, talentName);
  const body = el("div", {}, el("p", { text: def.desc }), el("div", { class: "action-list" }));
  const list = body.querySelector(".action-list");
  const m = modal({ title: def.name, body, actions: [{ label: "Close", variant: "ghost" }] });
  if (!actions.length) {
    list.append(el("p", { class: "muted", text: "This talent applies automatically — the dice engine already includes it where it matters." }));
  }
  for (const a of actions) {
    list.append(el("button", { class: "choice", onclick: async () => {
      m.close();
      if (a.transfer) {
        const amount = Number(await promptNumber("How much stress do you take to restore an ally's Resolve? (max 5)", 1)) || 0;
        if (amount > 0) { spendStress(character, Math.min(5, amount), "Inspiration"); showToast(`Ally restores ${Math.min(5, amount)} Resolve.`); }
        return;
      }
      if (a.loner) {
        updateCharacter((c) => {
          c.state.resolve = clamp(c.state.resolve + Derived.effectiveAttributes(c).presence, 0, Derived.maxResolve(c));
        }, { id: character.id });
        showToast("Loner: Resolve restored equal to your PRESENCE rating.");
        return;
      }
      if (a.cost) spendStress(character, a.cost, def.name);
      const manual = Settings.manualDice() ? await askManualFaces() : null;
      const r = Roller.roll(character, a.attr, def.name, { manualFaces: manual, situational: a.bonus ? [{ label: def.name, value: a.bonus }] : [] });
      showRollResult(character, r);
    } }, el("span", { class: "choice-label", text: a.label })));
  }
  return m.promise;
}

async function promptNumber(message, value = 1) {
  const input = el("input", { class: "input", type: "number", min: "0", max: "5", value: String(value) });
  const m = modal({ title: "How much?", body: el("div", {}, el("p", { text: message }), input),
    actions: [{ label: "Cancel", value: null, variant: "ghost" }, { label: "OK", variant: "primary", onClick: () => input.value }] });
  return m.promise;
}
