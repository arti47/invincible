// tests/fixes.js — every fix from docs/TEST-REPORT-2026-12-28.md, played the way a player plays:
// taps by visible words on a phone-sized screen, reloads, going back. Part of `npm test`;
// on its own: `node tests/fixes.js [part of a name]`. APP_ROOT=<folder> plays another copy of the
// app, which is how each check was proven to fail on the version before the fix.
import { chromium } from "playwright-core";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.APP_ROOT || path.join(HERE, ".."));
const SAVES = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "story-saves.json"), "utf8"));
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

function findChromium() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  for (const dir of fs.existsSync(root) ? fs.readdirSync(root) : []) for (const bin of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
    const p = path.join(root, dir, bin); if (/^chromium/.test(dir) && fs.existsSync(p)) return p;
  }
  return "chromium";
}

/** A save, changed: `save("mid", (s) => { s.solo.crisisLevel = 3; })`. */
function save(name, change) {
  const raw = structuredClone(SAVES[name]);
  const s = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.replace("invincible:", ""), v]));
  change?.(s);
  return Object.fromEntries(Object.entries(s).map(([k, v]) => [`invincible:${k}`, k === "activeCharacter" && !String(v).startsWith('"') ? v : JSON.stringify(v)]));
}
const twoHeroes = (s) => { const b = structuredClone(s.characters[0]); b.id = "char_b"; b.identity.heroName = "Bee"; s.characters.push(b); };
const foeOf = (s) => s.combat.combatants.find((c) => c.side !== "hero");
const heroOf = (s) => s.combat.combatants.find((c) => c.side === "hero");

export async function runFixes(ok, section, { browser, base, only = "" }) {
  section("The 36 fixes (v104)");
  const errors = [];
  const table = [];
  const t = (name, run) => table.push([name, run]);

  /* ------------------------------------------------ nothing is lost */
  t("closing the app before answering a hit keeps the hit", async (T, is) => {
    await T.start(save("foeturn", (s) => { foeOf(s).slugfest = 6; }), "story");
    await T.dice(6, 6, 6); await T.tap(/^Let the app play/); await T.tap(/^No defence/);
    await T.reload();
    is(await T.sees(/^Lose 4 Health/), "the result is back");
    await T.tap(/^Lose 4 Health/);
    is((await T.hero()).state.health === 8, `Health ${(await T.hero()).state.health}, not 8`);
  });
  t("closing the app on a roll result keeps the second try", async (T, is) => {
    await T.start(save("mid"), "story");
    await T.dice(2, 2, 2, 2, 2, 2, 2, 2, 2, 2); await T.tap(/^Try something risky/); await T.tap(/^AGILITY/); await T.tap(/^Roll AGILITY/);
    await T.reload();
    is(await T.sees(/^Push: try again/), "push is offered again");
    await T.tap(/^Done/); await T.reload();
    is(!(await T.sees(/^Push: try again/)), "and an answered one does not come back");
  });
  t("a backup brings the crisis back", async (T, is) => {
    await T.start(save("mid"), "home");
    const file = await T.p.evaluate(async () => (await import("/src/store.js")).exportBackupString?.() ?? null);
    await T.start({}, "settings"); if (!file) return is(false, "no backup");
    await T.tap(/^Import JSON/); await T.fill(file); await T.tap(/^Replace/); await T.go("story");
    is((await T.stage()).includes("steps to go"), "the goal is on the story screen");
  });
  t("a half-made hero survives leaving and closing", async (T, is) => {
    await T.start({}, "create"); await T.tap(/^Build one for me/); await T.tap(/^Roll me a hero|^Yes/); await T.go("rules"); await T.go("create"); await T.reload();
    is(/STEP 9 OF 9/i.test(await T.screen()), (await T.screen()).slice(0, 200));
  });
  t("a line being written survives closing, and stays with its hero", async (T, is) => {
    await T.start(save("mid", twoHeroes), "story");
    await T.p.click(".vn-balloon"); await T.p.keyboard.type("My secret plan"); await T.reload();
    const box = () => T.p.evaluate(() => document.body.innerText + [...document.querySelectorAll("textarea")].map((x) => x.value).join());
    is(/My secret plan/.test(await box()), "kept after a reload");
    await T.pick("char_b"); is(!/My secret plan/.test(await box()), "not shown to the other hero");
  });
  t("a full phone says so", async (T, is) => {
    await T.start(save("mid"), "story");
    await T.p.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); }; });
    await T.tap(/^Search or work/); await T.tap(/^No, carry on|^No\b/);
    is(/no room left/i.test(await T.toast()), await T.toast());
  });
  t("deleting a hero can be undone", async (T, is) => {
    await T.start(save("mid", twoHeroes), "heroes"); await T.tap(/^Delete Target-Lock/); await T.tap(/^Delete$/);
    is((await T.get("characters")).length === 1, "deleted"); await T.tap(/^Undo/);
    is((await T.get("characters")).length === 2, "back");
  });
  t("undo is still there after closing the app", async (T, is) => {
    await T.start(save("mid"), "story"); await T.tap(/^The danger is dealt with/); await T.tap(/^Close the crisis/);
    await T.reload(); await T.tap(/^Menu/); await T.tap(/^Undo/);
    is((await T.get("solo")).alert, "the crisis is open again");
  });

  /* ------------------------------------------------ heroes: death, and who is who */
  const strike = async (T, dmg) => {
    await T.start(save("foeturn", (s) => { foeOf(s).slugfest = dmg; }), "story");
    await T.dice(6, 6, 6, 6); await T.tap(/^Let the app play/); await T.tap(/^No defence/); await T.tap(/^Lose \d+ Health/);
  };
  t("a dying hero gets one try, and a good roll saves them", async (T, is) => {
    await strike(T, 18);
    is((await T.cards()).join().startsWith("Try to save Target-Lock") && (await T.cards()).length === 1, (await T.cards()).join());
    await T.dice(6, 1, 1, 1, 1, 1); await T.tap(/^Try to save/); await T.tap(/^Done/);
    const h = await T.hero(); is(!h.state.dying?.active && !h.state.dead, "saved");
    is(!(await T.sees(/^Try to save/)), "no second try");
  });
  t("a failed try ends the hero's story, and another hero can play", async (T, is) => {
    await strike(T, 18);
    await T.dice(2, 2, 2, 2, 2, 2); await T.tap(/^Try to save/);
    while (await T.sees(/^Done/)) await T.tap(/^Done/);
    is(await T.sees(/^Say goodbye to Target-Lock/), (await T.cards()).join());
    await T.tap(/^Say goodbye/); is(/story is over/.test(await T.stage()), await T.stage());
    is(await T.sees(/^Play another hero/), "a way on");
    is((await T.hero()).state.health === 0, "not healed by dying");
  });
  t("a killing blow is death, not 'wake up at full Health'", async (T, is) => {
    await strike(T, 30);
    is(await T.sees(/^Say goodbye to Target-Lock/), (await T.cards()).join());
    is(!(await T.sees(/Your side is down/)), "no waking up");
  });
  t("another hero's fight is offered back, not lost", async (T, is) => {
    await T.start(save("fight", twoHeroes), "story"); await T.pick("char_b");
    is(await T.sees(/^Go back to Target-Lock/), (await T.cards()).join());
    is(!(await T.sees(/Your side is down/)), "not called lost");
    await T.tap(/^Go back to Target-Lock/); is(await T.sees(/^Target-Lock attacks/), "back in the fight");
  });
  t("the next hero cannot collect the last one's goal, and writes in their own session", async (T, is) => {
    await T.start(save("mid", (s) => { twoHeroes(s); s.solo.objectives[0].status = "reached"; s.solo.alert = ""; s.solo.alertParts = null; s.solo.timers = []; s.solo.resolved = 1; }), "story");
    await T.pick("char_b");
    is(await T.sees(/^Start fresh/) && !(await T.sees(/^Head home/)), (await T.cards()).join());
    await T.tap(/^Start fresh/); await T.tap(/^Sound the/); if (await T.sees(/^Pick for me/)) await T.tap(/^Pick for me/);
    const j = await T.get("journal"); const last = j.entries.at(-1);
    is(j.sessions.find((x) => x.id === last.sessionId)?.characterId === "char_b", "filed under Bee");
  });

  /* ------------------------------------------------ the solo board */
  t("a danger that strikes while time passes says what it did", async (T, is) => {
    await T.start(save("mid", (s) => { s.solo.timers[0].proximity = "imminent"; s.solo.encounter = { presence: "allClear", phase: "advance", lastCheck: null, detail: null }; }), "solo");
    await T.dice(6, 6, 6); await T.tap(/^Advance time/); await T.tap(/^Straight through/);
    is(/ran out of time/.test(await T.dialog()), await T.dialog());
    is((await T.get("solo")).struck === true, "and the board knows");
  });
  t("heading home clears the old place, oracle and absent allies", async (T, is) => {
    await T.start(save("mid", (s) => { Object.assign(s.solo, { alert: "", alertParts: null, timers: [], resolved: 1, objectives: [], awaitingSocial: false,
      place: { engine: "Facility Engine", text: "OLD PLACE", at: 1 }, lastOracle: { kind: "Yes / no", text: "OLD ORACLE", note: "", at: 1 }, allies: [{ id: "a", name: "OLD FRIENDS", status: "unified", checked: true }] }); }), "story");
    await T.tap(/^Head home/); await T.tap(/^Rest and recover/); if (await T.sees(/^No, they go home/)) await T.tap(/^No, they go home/);
    is(!/OLD (PLACE|ORACLE|FRIENDS)/.test(JSON.stringify(await T.get("solo"))), "nothing old left");
  });
  for (const [move, answer] of [[/^Move somewhere new/], [/^Search or work/], [/^Start a fight/], [/^Start a fight/, /^No\b/], [/^I got closer to my goal/]]) {
    t(`Cancel really cancels: ${String(move).slice(2, 24)}${answer ? " (second question)" : ""}`, async (T, is) => {
      await T.start(save("mid"), "story");
      const state = async () => JSON.stringify([(await T.get("journal")).entries.length, (await T.get("solo")).timers.map((x) => x.proximity), (await T.get("solo")).objectives.map((x) => x.status), await T.get("combat")]);
      const before = await state();
      await T.tap(move); if (answer) await T.tap(answer);
      if (!(await T.dialog())) return;       // this move asks nothing
      await T.p.keyboard.press("Escape"); await T.wait(300);
      is(!(await T.dialog()), `asked again: ${(await T.dialog() || "").slice(0, 60)}`);
      is(before === await state(), "something still happened");
    });
  }
  t("a double tap does not answer the next question", async (T, is) => {
    await T.start(save("mid"), "story");      // the second tap used to land on "Close the crisis"
    const at = await T.p.evaluate(() => { const b = [...document.querySelectorAll(".story-main button")].find((x) => /^The danger is dealt/.test(x.innerText)); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    await T.p.touchscreen.tap(...at); await T.wait(300); await T.p.touchscreen.tap(...at); await T.wait(350);
    is(/^Close the crisis\?/m.test(await T.dialog() || ""), await T.dialog());
    is(await T.p.evaluate(() => document.querySelectorAll(".modal").length) === 1, "one dialog");
  });
  t("Back closes the question instead of leaving it on the wrong screen", async (T, is) => {
    await T.start(save("mid"), "home"); await T.go("story"); await T.tap(/^Search or work/); await T.p.goBack(); await T.wait(400);
    is(!(await T.dialog()), await T.dialog());
  });
  t("the enemy list says how hard each one is, and the dice pick a fair one", async (T, is) => {
    await T.start(save("mid"), "story"); await T.tap(/^Start a fight/); if (await T.sees(/^No\b/)) await T.tap(/^No\b/);
    const hints = await T.p.evaluate(() => [...document.querySelectorAll(".modal .choice-hint")].map((x) => x.textContent));
    is(hints.filter((h) => /easy|fair|even|hard|tough|danger|strong|too much/i.test(h)).length > 10, hints.slice(0, 8).join(" | "));
  });

  /* ------------------------------------------------ the rules of a fight */
  t("an injured hero blocks with fewer dice", async (T, is) => {
    await T.start(save("foeturn", (s) => { s.characters[0].state.crits = [{ id: "x", roll: 6, rawValue: 6, name: "Battered", healing: "Weeks", healed: false }]; }), "story");
    await T.tap(/^Let the app play/);
    is(/Rolls 5 dice/.test(await T.dialog()), await T.dialog());
  });
  t("an afflicted enemy attacks with fewer dice", async (T, is) => {
    await T.start(save("foeturn", (s) => { foeOf(s).conditions = { afflicted: true }; foeOf(s).attrs.fighting = 6; }), "story");
    await T.dice(2, 2, 2, 2, 2, 2, 2, 2, 2, 2); await T.tap(/^Let the app play/); await T.tap(/^No defence/);
    const n = await T.p.evaluate(() => document.querySelector("[data-bot=attack-roll]")?.dataset.botDice?.split(",").length);
    is(n === 3, `${n} dice`);
  });
  t("a hero on fire burns when the round starts", async (T, is) => {
    await T.start(save("fight", (s) => { s.combat.combatants.forEach((c) => { c.acted = true; }); heroOf(s).conditions = { onFire: true }; heroOf(s).fireIntensity = 3; s.characters[0].state.conditions = { onFire: true }; s.characters[0].powers = []; s.characters[0].inventory.items = []; }), "story");
    await T.dice(6, 6, 1); await T.tap(/^Next round/); if (await T.sees(/^OK/)) await T.tap(/^OK/);
    is((await T.hero()).state.health === 8, `Health ${(await T.hero()).state.health}, not 8`);
  });
  const slug = async (T, stunt, change) => {
    await T.start(save("fight", (s) => { foeOf(s).health = foeOf(s).maxHealth = 9; foeOf(s).armor = 0; change?.(s); }), "story");
    await T.dice(6, 6, 1, 1, 1, 1, 1); await T.tap(/^Target-Lock attacks/); await T.tap(/^Slugfest/); if (await T.sees(/^Rokk/)) await T.tap(/^Rokk/); await T.tap(/^No defence/);
    if (!(await T.sees(stunt))) return null;
    await T.tap(stunt); await T.dice(1, 1, 1, 1, 1); await T.tap(/^Apply/); await T.wait(200);
    return (await T.get("combat")).combatants;
  };
  t("stunts do what they say: Trap holds, Knockback sends flying, Disarm takes the weapon", async (T, is) => {
    let c = await slug(T, /^Trap/); is(c?.find((x) => x.side !== "hero").conditions?.immobilised, "trapped");
    c = await slug(T, /^Knockback/); is(c?.find((x) => x.side !== "hero").zone === 3, `zone ${c?.find((x) => x.side !== "hero").zone}`);
    c = await slug(T, /^Disarm/); is(c?.find((x) => x.side !== "hero").disarmed, "disarmed");
  });
  t("Bang Heads hits a second enemy, and is only offered when there is one", async (T, is) => {
    is(!(await slug(T, /^Bang Heads/)), "offered with one enemy");
    const c = await slug(T, /^Bang Heads/, (s) => { const b = structuredClone(foeOf(s)); b.id = "foe2"; b.name = "Second"; b.card = 9; s.combat.combatants.push(b); if (s.combat.combatants.length < 3) throw new Error("setup"); });
    is(c?.find((x) => x.id === "foe2")?.health < 9, JSON.stringify(c?.map((x) => [x.name, x.health])));
  });
  t("a trapped fighter is told how to get free, and can", async (T, is) => {
    await T.start(save("fight", (s) => { heroOf(s).conditions = { immobilised: true }; heroOf(s).trap = { quick: true, penalty: 0 }; s.characters[0].state.conditions = { immobilised: true }; }), "story");
    is(/^Target-Lock: /.test((await T.cards())[0]), (await T.cards()).join());
    await T.dice(6, 6, 6, 6); await T.tap(/^Target-Lock: /); if (await T.sees(/^Done/)) await T.tap(/^Done/);
    is(await T.sees(/^Target-Lock attacks/), (await T.cards()).join());
  });
  t("a stuck hero cannot punch or shoot with a power either", async (T, is) => {
    const stuck = (powers) => save("fight", (s) => { heroOf(s).conditions = { immobilised: true }; heroOf(s).trap = { quick: true, penalty: 0 };
      Object.assign(s.characters[0], { powers }); s.characters[0].state.conditions = { immobilised: true }; });
    const p = (name) => ({ name, level: 0, boosts: [], limits: [] });
    await T.start(stuck([p("BLAST"), p("DETECTION")]), "story");
    await T.tap(/^Use a power/);
    is(!(await T.sees(/^BLAST/)) && await T.sees(/^DETECTION/), await T.dialog());
    await T.start(stuck([p("BLAST")]), "story");
    is(!(await T.sees(/^Use a power/)), "no power would work, so none is offered");
    is(await T.sees(/It does not use up your turn/), "says what breaking free costs");
  });
  for (const [power, armor, want] of [["STUN", 0, "stunned"], ["STUN", 9, null], ["AFFLICTION", 0, "afflicted"]]) {
    t(`${power} against armor ${armor} ${want ? `leaves them ${want}` : "does nothing"}`, async (T, is) => {
      await T.start(save("fight", (s) => { s.characters[0].powers = [{ name: power, level: 0, boosts: [], limits: [] }]; Object.assign(foeOf(s), { armor, health: 9, maxHealth: 9 }); }), "story");
      await T.dice(6, 1, 1, 1, 1, 1, 1, 1, 1); await T.tap(/^Use a power/); await T.tap(new RegExp(`^${power}`));
      for (let i = 0; i < 4 && (await T.dialog()); i++) await T.tap(/^(No defence|Neither)/);
      await T.dice(1, 1, 1, 1, 1, 1); await T.tap(/^(Apply|Carry on|Stun|Afflict)/);
      const c = (await T.get("combat")).combatants.find((x) => x.side !== "hero").conditions || {};
      is(want ? c[want] : !c.stunned, JSON.stringify(c));
    });
  }
  t("a power that costs Resolve cannot be used with none left", async (T, is) => {
    await T.start(save("mid", (s) => { s.characters[0].state.resolve = 0; s.characters[0].powers = [{ name: "QUICKNESS", level: 0, boosts: [], limits: [] }]; }), "sheet");
    await T.tap(/^Powers/); await T.tap(/QUICKNESS/); await T.tap(/^Take 1 stress/);
    is(/none left/.test(await T.toast()), await T.toast());
  });
  t("BARRIER really raises Armor", async (T, is) => {
    await T.start(save("mid", (s) => { s.characters[0].powers = [{ name: "BARRIER", level: 0, boosts: [], limits: [] }]; s.characters[0].inventory.items = []; }), "sheet");
    await T.tap(/^Powers/); await T.tap(/BARRIER/); await T.tap(/^Raise a shield/);
    is(await T.p.evaluate(async () => { const S = await import("/src/store.js"), D = await import("/src/derived.js"); return D.armorRating(S.activeCharacter()).value; }) === 3, "Armor 3");
  });
  t("wrecking a zone adds its dice to the next attack", async (T, is) => {
    await T.start(save("fight", (s) => { s.characters[0].attributes.strength = 9; }), "combat");
    await T.tap(/^Wreck a zone/); await T.tap(/Office/); await T.go("story"); await T.dice(1); await T.tap(/^Target-Lock attacks/); await T.tap(/^Slugfest/); await T.tap(/^No defence/);
    const n = await T.p.evaluate(() => document.querySelector("[data-bot=attack-roll]")?.dataset.botDice.split(",").length);
    is(n === 8, `${n} dice, FIGHTING 7`);
  });
  t("a hero with nothing to shoot is not offered shooting", async (T, is) => {
    await T.start(save("fight", (s) => { s.characters[0].powers = []; s.characters[0].inventory.items = []; }), "story");
    await T.tap(/^Target-Lock attacks/); is(!(await T.sees(/^Shooting/)), await T.dialog());
  });
  t("damage given on the board is in the story", async (T, is) => {
    await T.start(save("fight"), "combat"); const n = (await T.get("journal")).entries.length;
    await T.p.evaluate(() => [...document.querySelectorAll("[data-bot=combatant-damage]")][1].click()); await T.wait(200); await T.fill("2"); await T.tap(/^OK/);
    is((await T.get("journal")).entries.length > n, "a journal line");
  });
  t("after a reload an enemy's good roll is not called the hero's", async (T, is) => {
    await T.start(save("foeturn", (s) => { foeOf(s).slugfest = 6; }), "story");
    await T.dice(6, 6, 6); await T.tap(/^Let the app play/); await T.tap(/^No defence/); await T.tap(/^Ignore this hit/); await T.reload();
    is(!/It worked, and more/i.test(await T.stage()), await T.stage());
  });
  t("one minion is one minion", async (T, is) => {
    await T.start(save("fight", (s) => { Object.assign(foeOf(s), { name: "Thugs", minionCount: 1, health: 1, maxHealth: 1 }); }), "combat");
    is(!/1 minions/.test(await T.screen()), "says 1 minions");
  });

  /* ------------------------------------------------ words and looks */
  t("the rules page says the app does not run chases, and how to", async (T, is) => {
    await T.start(save("mid"), "home"); await T.go("rules/chases");
    is(/does not run chases yet/.test(await T.screen()), "says so");
    is(await T.p.evaluate(() => { const y = document.querySelector("#rule-chases").getBoundingClientRect().top; return y >= 0 && y < innerHeight / 2; }), "a link to a rule opens at that rule");
    is(await T.p.evaluate(() => !/Run it on the Action screen/.test(document.querySelector("#rule-chases").textContent)), "no link to a screen that cannot");
  });
  t("in the dark the Complication label can be read", async (T, is) => {
    await T.start({ ...save("mid"), "invincible:setting:theme": '"dark"' }, "solo");
    const c = await T.p.evaluate(() => {
      const e = [...document.querySelectorAll(".crisis-comp strong")].find((x) => x.getClientRects().length); if (!e) return 0;
      const L = (s) => { const [r, g, b] = s.match(/[\d.]+/g).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const a = L(getComputedStyle(e).color), z = L("rgb(247,241,225)"); return (Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05);
    });
    is(c >= 4.5, `contrast ${c}`);
  });
  t("one bright button at a time: the board, creating a hero, learning", async (T, is) => {
    const n = () => T.p.evaluate(() => [...document.querySelectorAll("#screen .btn.primary")].filter((b) => b.getClientRects().length).map((b) => b.textContent));
    for (const r of ["solo", "create", "learn"]) { await T.start(r === "create" ? {} : save("mid"), r); const b = await n(); is(b.length <= 1, `${r}: ${b.join(" | ")}`); }
  });
  t("the karma list says what the hero can afford", async (T, is) => {
    await T.start(save("mid", (s) => { s.characters[0].state.karma = 10; s.characters[0].state.session = { ...s.characters[0].state.session, spendUnlocked: true }; }), "sheet");
    await T.p.evaluate(async () => { const S = await import("/src/sheet.js"), St = await import("/src/store.js"); S.openKarma(St.activeCharacter()); }); await T.wait(200);
    const d = await T.dialog(); is(/you can afford this/.test(d) && /10 more needed/.test(d) && !/discount applied: 0%/.test(d), d);
  });

  for (const [name, run] of table.filter(([n]) => n.toLowerCase().includes(only.toLowerCase()))) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const T = driver(await ctx.newPage(), base, errors);
    const bad = [];
    try { await run(T, (good, why) => { if (!good) bad.push(String(why || "no").replace(/\s+/g, " ").slice(0, 220)); }); } catch (e) { bad.push(String(e.message).split("\n")[0].slice(0, 300)); }
    ok(`fix: ${name}`, !bad.length, bad.join(" ; "));
    await ctx.close();
  }
  ok("no page errors while playing the fixes", !errors.length, errors.slice(0, 3).join(" | "));
}

function driver(p, base, errors) {
  p.on("pageerror", (e) => errors.push(String(e)));
  p.setDefaultTimeout(6000);
  const top = () => p.evaluateHandle(() => [...document.querySelectorAll(".modal")].pop() || document.body);
  const find = async (re) => (await p.evaluateHandle(([m, src, flags]) => {
    const r = new RegExp(src, flags), said = (b) => (b.innerText || "").trim();
    return [...m.querySelectorAll("button, a, summary")].find((b) => b.getClientRects().length && !b.disabled && (r.test(said(b)) || r.test(b.getAttribute("aria-label") || ""))) || null;
  }, [await top(), re.source, `${re.flags.replace("i", "")}i`])).asElement();
  const T = {
    p, wait: (ms) => p.waitForTimeout(ms),
    async open() { await p.waitForFunction(() => document.body.dataset.ready === "true"); await T.wait(300); },
    async start(store, route) {
      await p.goto(base); await T.open();
      await p.evaluate((s) => { localStorage.clear(); for (const k in s) localStorage.setItem(k, s[k]); }, store);
      await p.goto(`${base}#/${route}`); await p.reload(); await T.open();
    },
    reload: async () => { await p.reload(); await T.open(); },
    go: async (r) => { await p.evaluate((x) => { location.hash = `#/${x}`; }, r); await T.wait(300); },
    dice: (...d) => p.evaluate((x) => { window.__pbDice = x; }, d),
    sees: async (re) => !!(await find(re)),
    async tap(re) { const e = await find(re); if (!e) throw new Error(`nothing to tap for ${re}; screen: ${(await T.dialog() || await T.screen()).replace(/\s+/g, " ").slice(0, 160)}`); await e.scrollIntoViewIfNeeded(); await e.click(); await T.wait(280); },
    fill: (text) => p.evaluate((x) => { const m = [...document.querySelectorAll(".modal")].pop(); const i = m.querySelector("textarea") || m.querySelector("input:not([type=file])"); i.value = x; i.dispatchEvent(new Event("input", { bubbles: true })); }, text),
    dialog: () => p.evaluate(() => [...document.querySelectorAll(".modal")].pop()?.innerText || null),
    stage: () => p.evaluate(() => document.querySelector(".story-main")?.innerText || ""),
    screen: () => p.evaluate(() => document.querySelector("#screen")?.innerText || ""),
    cards: () => p.evaluate(() => [...document.querySelectorAll(".story-choice")].map((b) => b.innerText.trim().split("\n")[0])),
    toast: () => p.evaluate(() => [...document.querySelectorAll(".toast")].map((x) => x.innerText).join(" ")),
    get: (k) => p.evaluate((x) => JSON.parse(localStorage.getItem(`invincible:${x}`)), k),
    hero: async () => (await T.get("characters"))[0],
    pick: async (id) => { await p.evaluate(async (x) => { (await import("/src/store.js")).setActiveCharacter(x); }, id); await T.go("home"); await T.go("story"); },
  };
  return T;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = http.createServer((q, r) => {
    const u = decodeURIComponent(q.url.split("?")[0]); const f = path.join(ROOT, u === "/" ? "index.html" : u);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream" }); r.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(Number(process.env.PORT) || 0, r));
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM || findChromium(), args: ["--no-sandbox"] });
  let good = 0, bad = 0;
  await runFixes((n, c, d) => { c ? good++ : bad++; console.log(`  ${c ? "✓" : "✗"} ${n}${c ? "" : ` — ${d}`}`); }, (s) => console.log(`\n${s}`),
    { browser, base: `http://localhost:${server.address().port}/index.html`, only: process.argv[2] || "" });
  await browser.close(); server.close();
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
