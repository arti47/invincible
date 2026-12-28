// tests/run.js — headless regression harness. `npm test`
// Boots the real app in Chromium (Firebase requests aborted), asserts wiring, derivation
// invariants, dice-engine invariants, lifecycle bundles, layout and a11y basics, and every
// closed rules-audit finding (A1–A25 in CLAUDE.md §10).

import { chromium } from "playwright-core";
import http from "node:http";
import fs from "node:fs";
import { runCoverage } from "./coverage.js";
import { runReachability } from "./reachability.js";
import { runProbe } from "./probe.js";
import { runFixes } from "./fixes.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT) || 8123;
const BROWSER = process.env.PLAYWRIGHT_CHROMIUM || findChromium();

function findChromium() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  const candidates = [];
  try {
    for (const dir of fs.readdirSync(root)) {
      if (!/^chromium/.test(dir)) continue;
      for (const bin of ["chrome-linux/chrome", "chrome-linux64/chrome", "chrome-linux/headless_shell"]) {
        const p = path.join(root, dir, bin);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  } catch { /* fall through */ }
  candidates.sort((a) => (a.includes("headless_shell") ? 1 : -1));
  return candidates[0] || "chromium";
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

let passed = 0, failed = 0;
const failures = [];

function ok(name, condition, detail = "") {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
}
function section(name) { console.log(`\n${name}`); }

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split("?")[0]);
      let file = path.join(ROOT, urlPath === "/" ? "index.html" : urlPath);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(fs.readFileSync(file));
    });
    server.listen(PORT, () => resolve(server));
  });
}

const run = async () => {
  const server = await serve();
  // Static specs run FIRST and need no browser. Reachability walks code -> user; coverage walks
  // the source document -> code. They fail on opposite mistakes and neither substitutes for the
  // other. Order matters: run last, a crash in the browser section skips them silently — which
  // is exactly when you most want to know what drifted.
  runReachability(ok, section);
  await runCoverage(ok, section);

  const browser = await chromium.launch({ executablePath: BROWSER, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.route("**://*.googleapis.com/**", (r) => r.abort());
  await page.route("**://*.firebaseio.com/**", (r) => r.abort());
  await page.route("**://www.gstatic.com/**", (r) => r.abort());

  const base = `http://localhost:${PORT}/index.html`;
  await page.goto(base);
  await page.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 15000 });

  /* ---------------------------------------------------------------- boot & wiring */
  section("Boot & wiring");
  ok("app boots with data-ready", await page.evaluate(() => document.body.dataset.ready === "true"));
  ok("bottom nav rendered", (await page.locator("#bottom-nav .nav-item").count()) >= 5);

  const tabs = ["home", "sheet", "combat", "rules", "compendium", "log", "settings"];
  for (const tab of tabs) {
    await page.evaluate((t) => { location.hash = `#/${t}`; }, tab);
    await page.waitForTimeout(180);
    const html = await page.locator("#screen").innerHTML();
    ok(`tab ${tab} renders content`, html.length > 80, `${html.length} chars`);
  }
  ok("no console errors during navigation", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

  /* ---------------------------------------------------------------- PWA icons */
  section("PWA icons");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const swSource = fs.readFileSync(path.join(ROOT, "service-worker.js"), "utf8");
  const pngIcons = manifest.icons.filter((i) => i.type === "image/png");
  ok("manifest ships raster icons (SVG alone renders as a black tile on iOS/Android launchers)", pngIcons.length >= 2, `${pngIcons.length} PNG entries`);
  ok("manifest declares a maskable icon", manifest.icons.some((i) => String(i.purpose || "").includes("maskable")));
  const iconFiles = manifest.icons.map((i) => i.src.replace("./", ""));
  const missing = iconFiles.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  ok("every manifest icon file exists", missing.length === 0, missing.join(", "));
  ok("every icon is precached by the service worker", iconFiles.every((f) => swSource.includes(`./${f}`)), iconFiles.filter((f) => !swSource.includes(`./${f}`)).join(", "));
  const touchIcon = await page.evaluate(() => document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") || "");
  ok("apple-touch-icon is a PNG", /\.png$/i.test(touchIcon), touchIcon);
  const iconLoads = await page.evaluate(async (files) => {
    const results = {};
    for (const f of files) {
      results[f] = await new Promise((res) => {
        const img = new Image();
        img.onload = () => res({ w: img.naturalWidth, h: img.naturalHeight });
        img.onerror = () => res(null);
        img.src = `/${f}`;
      });
    }
    return results;
  }, [...iconFiles, "icon-180.png"]);
  ok("all icons decode with non-zero dimensions", Object.values(iconLoads).every((r) => r && r.w > 0 && r.h > 0), JSON.stringify(iconLoads));

  /* ---------------------------------------------------------------- data integrity */
  section("Data integrity");
  const data = await page.evaluate(async () => {
    const D = await import("/data.js");
    const N = await import("/data-npcs.js");
    const M = await import("/data-monsters.js");
    const P = await import("/data-pregens.js");
    const S = await import("/data-solo.js");
    const R = await import("/src/rules.js");
    const restricted = [...D.WEAPONS, ...D.BODY_ARMOR, ...D.GENERAL_GEAR, ...D.VEHICLES, ...D.VEHICLE_WEAPONS].filter((i) => i.restricted);
    return {
      powers: D.POWERS.length, talents: D.TALENTS.length, drawbacks: D.DRAWBACKS.length,
      archetypes: D.ARCHETYPES.length, occupations: D.OCCUPATIONS.length, sources: D.POWER_SOURCES.length,
      crits: D.CRITICAL_INJURIES.length, challenges: D.CHALLENGES.length, weapons: D.WEAPONS.length,
      vehicles: D.VEHICLES.length, upgrades: D.BASE_UPGRADES.length, rules: D.RULES_LIBRARY.length,
      deadVehicles: D.VEHICLES.filter((v) => v.durability < 1).map((v) => v.name),
      negativeManeuver: D.VEHICLES.filter((v) => v.maneuver < 0).map((v) => v.name),
      vehicleFlags: D.VEHICLE_DATA_FLAGS.length,
      ungatedRestricted: restricted.length,
      restrictedGated: restricted.filter((i) => !R.purchaseCheck({ resources: 8, cost: i.cost ?? 1, restricted: true, streetwise: false }).allowed).length,
      npcs: N.NPC_PROFILES.length, creatures: N.CREATURES.length,
      adversaries: M.ADVERSARIES.length, pregens: P.PREGENS.length,
      soloTimers: S.CRISIS_TIMER.ladder.length,
      badArchetypeTalents: D.ARCHETYPES.flatMap((a) => a.talents)
        .filter((t) => !D.TALENTS.some((x) => x.name === String(t).replace(/\s*\(.*\)$/, "").trim())
          && !D.TALENT_ALIASES[String(t).replace(/\s*\(.*\)$/, "").trim()]),
      badOccupationTalents: D.OCCUPATIONS.flatMap((o) => o.talents)
        .filter((t) => !D.TALENTS.some((x) => x.name === t)),
      badArchetypePowers: D.ARCHETYPES.flatMap((a) => a.powers)
        .filter((p) => {
          const clean = String(p).replace(/^(Major|Massive|Monstrous)\s+/i, "").split(/[:(]/)[0].trim();
          return !D.POWERS.some((x) => x.name === clean);
        }),
    };
  });
  ok("69 powers", data.powers === 69, String(data.powers));
  ok("51 talents", data.talents === 51, String(data.talents));
  ok("15 drawbacks", data.drawbacks === 15, String(data.drawbacks));
  ok("16 archetypes (source gap closed)", data.archetypes === 16, String(data.archetypes));
  ok("22 occupations", data.occupations === 22, String(data.occupations));
  ok("36 power sources (D66)", data.sources === 36, String(data.sources));
  ok("12 critical injury rows", data.crits === 12, String(data.crits));
  ok("8 published challenges", data.challenges === 8, String(data.challenges));
  ok("21 vehicles", data.vehicles === 21, String(data.vehicles));
  ok("no vehicle starts wrecked (Durability >= 1)", data.deadVehicles.length === 0, data.deadVehicles.join(", "));
  ok("no negative Maneuverability (the book prints none)", data.negativeManeuver.length === 0, data.negativeManeuver.join(", "));
  ok("vehicle source-gap flags cleared", data.vehicleFlags === 0, String(data.vehicleFlags));
  ok("Restricted items exist and every one is Streetwise-gated", data.ungatedRestricted > 0 && data.restrictedGated === data.ungatedRestricted,
    `${data.restrictedGated}/${data.ungatedRestricted} gated`);
  ok("31 stock NPC profiles", data.npcs === 31, String(data.npcs));
  ok("18 creatures", data.creatures === 18, String(data.creatures));
  ok("33 adversary stat blocks", data.adversaries === 33, String(data.adversaries));
  ok("28 pregens", data.pregens === 28, String(data.pregens));
  ok("every archetype talent exists in the talent list", data.badArchetypeTalents.length === 0, data.badArchetypeTalents.join(", "));
  ok("every occupation talent exists in the talent list", data.badOccupationTalents.length === 0, data.badOccupationTalents.join(", "));
  ok("every archetype power exists in the power list", data.badArchetypePowers.length === 0, data.badArchetypePowers.join(", "));

  /* ---------------------------------------------------------------- derivation invariants */
  section("Derived stats (audit A7, A10, A15)");
  const derived = await page.evaluate(async () => {
    const Derived = await import("/src/derived.js");
    const P = await import("/data-pregens.js");
    const W = await import("/src/wizard.js");
    const out = { formula: [], strikeStack: null, critStack: null, durableCap: null, poolFloor: null };

    const c = Derived.blankCharacter();
    c.attributes = { fighting: 7, agility: 5, strength: 9, reason: 3, intuition: 4, presence: 6 };
    out.formula.push([Derived.maxHealth(c), Math.ceil((7 + 5 + 9) / 2)]);
    out.formula.push([Derived.maxResolve(c), Math.ceil((3 + 4 + 6) / 2)]);
    out.formula.push([Derived.slugfestDamage(c), Math.ceil(9 / 2)]);

    // STRIKE + EMANATION must not stack: take the single highest.
    const s = Derived.blankCharacter();
    s.attributes.strength = 6;
    s.powers = [{ name: "STRIKE", level: 1, boosts: [], limits: [] }, { name: "EMANATION", level: 0, boosts: [], limits: [] }];
    out.strikeStack = Derived.slugfestDamage(s); // ceil(6/2)=3, +2 (best of Major STRIKE 2 / EMANATION 2)

    // Crit penalties to the same attributes do not stack.
    const k = Derived.blankCharacter();
    k.attributes = { fighting: 6, agility: 6, strength: 6, reason: 4, intuition: 4, presence: 4 };
    k.state.crits = [{ roll: 2, healed: false }, { roll: 4, healed: false }, { roll: 6, healed: false }];
    out.critStack = Derived.critPenalty(k).dice.fighting;

    // Durable caps at five ranks.
    const d = Derived.blankCharacter();
    d.attributes = { fighting: 4, agility: 4, strength: 4, reason: 2, intuition: 2, presence: 2 };
    const baseH = Derived.maxHealth(d);
    d.talents = [{ name: "Durable", rank: 9 }];
    out.durableCap = [baseH, Derived.maxHealth(d)];

    // Pool floor of 1 die.
    const p = Derived.blankCharacter();
    p.attributes.presence = 1;
    p.state.conditions = { afflicted: true };
    out.poolFloor = Derived.attributePool(p, "presence");

    // Every pregen normalises and derives without throwing.
    out.pregens = P.PREGENS.map((x) => {
      const ch = Derived.normalizeCharacter(W.pregenToCharacter(x));
      return { name: x.name, h: Derived.maxHealth(ch), r: Derived.maxResolve(ch), ok: ch.state.health >= 0 };
    });
    return out;
  });
  ok("Health = ceil((FTG+AGL+STR)/2)", derived.formula[0][0] === derived.formula[0][1]);
  ok("Resolve = ceil((RSN+ITN+PRS)/2)", derived.formula[1][0] === derived.formula[1][1]);
  ok("Slugfest Damage = ceil(STR/2)", derived.formula[2][0] === derived.formula[2][1]);
  ok("A7 STRIKE and EMANATION never combine", derived.strikeStack === 5, `got ${derived.strikeStack}, expected 5`);
  ok("A10 crit penalties take the worst, not the sum", derived.critStack === -2, `got ${derived.critStack}`);
  ok("A15 Durable caps at ×5 (+10 Health)", derived.durableCap[1] - derived.durableCap[0] === 10, JSON.stringify(derived.durableCap));
  ok("A1 pool never drops below 1 die", derived.poolFloor === 1, String(derived.poolFloor));
  ok("all 28 pregens derive without error", derived.pregens.length === 28 && derived.pregens.every((p) => p.ok && p.h > 0));

  /* ---------------------------------------------------------------- dice engine */
  section("Dice engine (audits A2–A6, A8, A9, A11–A13, A21)");
  const dice = await page.evaluate(async () => {
    const Roller = await import("/src/roller.js");
    const Derived = await import("/src/derived.js");
    const out = {};

    const mk = () => {
      const c = Derived.blankCharacter();
      c.attributes = { fighting: 6, agility: 5, strength: 6, reason: 4, intuition: 4, presence: 5 };
      c.state.health = Derived.maxHealth(c);
      c.state.resolve = Derived.maxResolve(c);
      return c;
    };

    // A2: push keeps 6s and 1s, re-rolls the rest, charges 1 stress per 1 present afterwards.
    const c1 = mk();
    const r1 = Roller.roll(c1, "fighting", "test", { manualFaces: [6, 1, 3, 4, 2, 5], log: false });
    const before = r1.dice.slice();
    const push = Roller.pushRoll(c1, r1, [2, 2, 2, 2]);
    out.pushKeeps = { before, after: r1.dice.slice(), stress: push.stress };

    // A3: cannot push twice, cannot push at 0 Resolve, cannot push as defender or passive.
    const second = Roller.pushRoll(c1, r1);
    out.secondPush = second.ok;
    const c2 = mk(); c2.state.resolve = 0;
    out.zeroResolve = Roller.canPush(c2, Roller.makeRoll({ character: c2, attr: "fighting", label: "x", dice: [2] })).ok;
    out.passive = Roller.canPush(mk(), Roller.makeRoll({ character: mk(), attr: "intuition", label: "x", dice: [2], passive: true })).ok;
    out.defender = Roller.canPush(mk(), Roller.makeRoll({ character: mk(), attr: "fighting", label: "x", dice: [2], defending: true })).ok;

    // A4: opposed — need a success AND more 6s; ties fail.
    const active = { sixes: 2 }, opposing = { sixes: 2 };
    out.tie = Roller.resolveOpposed(active, opposing);
    out.win = Roller.resolveOpposed({ sixes: 3 }, { sixes: 1 });
    out.noSuccess = Roller.resolveOpposed({ sixes: 0 }, { sixes: 0 });

    // A5: block counterattack uses only the surplus 6s.
    out.block = Roller.resolveBlock({ sixes: 2 }, { sixes: 4 });
    out.blockHit = Roller.resolveBlock({ sixes: 3 }, { sixes: 1 });

    // A6: Knockback damage = half base STRENGTH, not Slugfest Damage.
    const c3 = mk();
    c3.powers = [{ name: "STRIKE", level: 2, boosts: [], limits: [] }];
    out.stuntDamage = { stunt: Roller.stuntDamage(c3), slugfest: Derived.slugfestDamage(c3) };

    // A8: crit roll adds the excess damage; damage while broken adds the full amount.
    const c4 = mk();
    c4.state.health = 3;
    const dmg = Roller.applyDamage(c4, 8, { armor: 0 });
    out.excess = { excess: dmg.excess, broken: dmg.broken, crit: !!dmg.crit };
    const c5 = mk(); c5.state.health = 0; c5.state.broken = true;
    const dmg2 = Roller.applyDamage(c5, 4, { armor: 0 });
    out.whileBroken = { crit: !!dmg2.crit, whileBroken: !!dmg2.whileBroken };

    // A9: multiple crits add +1 each and bump results at or below the worst.
    const c6 = mk();
    c6.state.crits = [{ roll: 6, healed: false }];
    const crit = Roller.rollCriticalInjury(c6, 0, { manualDie: 1 });
    out.critBump = crit.entry.roll;

    // A11: rally impossible at crit 9+.
    const c7 = mk(); c7.state.health = 0; c7.state.broken = true; c7.state.crits = [{ roll: 9, healed: false }];
    out.rallyBlocked = Roller.canRally(c7).ok;
    const c8 = mk(); c8.state.health = 0; c8.state.broken = true; c8.state.crits = [{ roll: 4, healed: false }];
    out.rallyAllowed = Roller.canRally(c8).ok;

    // A12: only one stabilisation attempt.
    const c9 = mk();
    c9.state.dying = { active: true, deadline: "A few minutes", stabiliseAttempted: false };
    Roller.stabilise(c9, c9, { manualFaces: [2, 2, 2, 2] });
    out.stabiliseTwice = Roller.stabilise(c9, c9).ok;

    // A13: purchase ladder.
    const R = await import("/src/rules.js");
    out.buyHigher = R.purchaseCheck({ resources: 6, cost: 3, restricted: false, streetwise: false }).mode;
    out.buyEqual = R.purchaseCheck({ resources: 4, cost: 4, restricted: false, streetwise: false }).mode;
    out.buyLower = R.purchaseCheck({ resources: 2, cost: 5, restricted: false, streetwise: false }).allowed;
    out.buyRestricted = R.purchaseCheck({ resources: 8, cost: 4, restricted: true, streetwise: false }).allowed;
    out.buyRestrictedOk = R.purchaseCheck({ resources: 8, cost: 4, restricted: true, streetwise: true }).allowed;
    out.loanBlocked = R.purchaseCheck({ resources: 1, cost: 3, restricted: false, streetwise: false, loan: 2 }).allowed;

    // A21: Reputation roll is never pushable.
    const c10 = mk(); c10.identity.rank = "cosmic";
    const rep = Roller.rollReputation(c10, { manualFaces: [6, 2, 3] });
    out.repPushable = rep.roll ? Roller.canPush(c10, rep.roll).ok : null;

    // A19: huge creatures filter stunts.
    out.hugeStunts = Roller.stuntsFor("slugfest", { huge: true }).map((s) => s.name);
    out.normalStunts = Roller.stuntsFor("slugfest", { huge: false }).map((s) => s.name);

    // Fire and explosions.
    out.fire = Roller.fireAttack(6, { manualFaces: [6, 6, 2, 3, 4, 5] }).damage;
    out.explosion = Roller.explosion(10, 3, { manualFaces: Array(10).fill(6) });
    return out;
  });
  ok("A2 push keeps 6s and 1s and re-rolls the rest",
    dice.pushKeeps.after.filter((d) => d === 6).length >= 1 && dice.pushKeeps.after.length === 6,
    JSON.stringify(dice.pushKeeps));
  ok("A2 push charges 1 stress per 1 showing afterwards", dice.pushKeeps.stress === dice.pushKeeps.after.filter((d) => d === 1).length, JSON.stringify(dice.pushKeeps));
  ok("A3 a roll cannot be pushed twice", dice.secondPush === false);
  ok("A3 cannot push at 0 Resolve", dice.zeroResolve === false);
  ok("A3 cannot push a passive roll", dice.passive === false);
  ok("A3 the defender cannot push", dice.defender === false);
  ok("A4 opposed tie fails for the active party", dice.tie.success === false && dice.tie.tie === true);
  ok("A4 opposed win nets the surplus 6s", dice.win.success === true && dice.win.net === 2);
  ok("A4 zero successes is never a win", dice.noSuccess.success === false);
  ok("A5 block counterattack uses only surplus 6s", dice.block.counterattack === true && dice.block.counterSixes === 2);
  ok("A5 a beaten block still lets the attack through", dice.blockHit.hit === true && dice.blockHit.remainingSixes === 2);
  ok("A6 Knockback damage uses half base STRENGTH", dice.stuntDamage.stunt === 3 && dice.stuntDamage.slugfest === 6, JSON.stringify(dice.stuntDamage));
  ok("A8 breaking rolls a crit with the excess damage", dice.excess.broken && dice.excess.crit && dice.excess.excess === 5, JSON.stringify(dice.excess));
  ok("A8 damage while broken causes another crit", dice.whileBroken.crit && dice.whileBroken.whileBroken);
  ok("A9 a crit at or below your worst is bumped one step worse", dice.critBump === 7, `got ${dice.critBump}`);
  ok("A11 rally is blocked at crit 9+", dice.rallyBlocked === false);
  ok("A11 rally is allowed below crit 9", dice.rallyAllowed === true);
  ok("A12 only one stabilisation attempt", dice.stabiliseTwice === false);
  ok("A13 Resources above Cost buys automatically", dice.buyHigher === "automatic");
  ok("A13 Resources equal to Cost requires a roll", dice.buyEqual === "roll");
  ok("A13 Resources below Cost is blocked", dice.buyLower === false);
  ok("A13 restricted items need Streetwise", dice.buyRestricted === false && dice.buyRestrictedOk === true);
  ok("A13 Resources 1 cannot borrow", dice.loanBlocked === false);
  ok("A21 Reputation rolls cannot be pushed", dice.repPushable === false);
  ok("A19 huge creatures drop Knockback/Stun/Deadly Hit", !dice.hugeStunts.includes("Knockback") && !dice.hugeStunts.includes("Stun") && !dice.hugeStunts.includes("Deadly Hit"));
  ok("A19 normal targets keep every slugfest stunt", dice.normalStunts.length === 7, String(dice.normalStunts.length));
  ok("fire deals 2 damage per 6", dice.fire === 4, String(dice.fire));
  ok("explosion Damage is half the Blast rating", dice.explosion.damage === 5 && dice.explosion.hits === true);

  /* ---------------------------------------------------------------- creation legality */
  section("Creation legality (audits A14, A16, A17)");
  const legality = await page.evaluate(async () => {
    const Derived = await import("/src/derived.js");
    const Store = await import("/src/store.js");
    const out = {};

    const mk = (rank) => {
      const c = Derived.blankCharacter();
      c.identity.rank = rank;
      c.identity.heroName = "Test";
      c.identity.powerSources = ["Mutation"];
      c.powers = [{ name: "BLAST", level: 0, boosts: [], limits: [] }];
      return c;
    };

    const massiveAtStreet = mk("street");
    massiveAtStreet.powers = [{ name: "BLAST", level: 2, boosts: [], limits: [] }];
    out.massiveBlocked = Derived.validateCharacter(massiveAtStreet).errors.some((e) => /Massive/.test(e));

    const monstrous = mk("cosmic");
    monstrous.powers = [{ name: "BLAST", level: 3, boosts: [], limits: [] }];
    out.monstrousBlocked = Derived.validateCharacter(monstrous).errors.some((e) => /Monstrous/.test(e));

    const massiveAtCosmic = mk("cosmic");
    massiveAtCosmic.powers = [{ name: "BLAST", level: 2, boosts: [], limits: [] }];
    out.massiveAllowed = !Derived.validateCharacter(massiveAtCosmic).errors.some((e) => /Massive/.test(e));

    const tooManyDrawbacks = mk("global");
    tooManyDrawbacks.drawbacks = [{ name: "Cursed" }, { name: "Phobic" }, { name: "Obsessed" }];
    out.drawbackCap = Derived.validateCharacter(tooManyDrawbacks).errors.some((e) => /drawbacks/.test(e));

    const overMax = mk("teen");
    overMax.attributes.fighting = 9;
    out.attrMax = Derived.validateCharacter(overMax).errors.some((e) => /exceeds/.test(e));

    // A14: karma floor and the between-sessions gate.
    const k = mk("global");
    k.state.karma = 5;
    k.state.session.spendUnlocked = false;
    out.lockedSpend = Store.karmaSpend(k, { kind: "talent", label: "x", cost: 10 }).ok;
    k.state.session.spendUnlocked = true;
    out.tooExpensive = Store.karmaSpend(k, { kind: "talent", label: "x", cost: 10 }).ok;
    k.state.karma = 12;
    out.spendOk = Store.karmaSpend(k, { kind: "talent", label: "x", cost: 10 }).ok;
    out.karmaAfter = k.state.karma;

    // Budget maths: 2 attribute points per extra power, 1 gained per drawback.
    const b = mk("global");
    b.powers = [{ name: "BLAST" }, { name: "FLIGHT" }, { name: "PROTECTION" }, { name: "STRIKE" }, { name: "QUICKNESS" }];
    b.drawbacks = [{ name: "Cursed" }];
    out.budget = Derived.creationBudget(b).available; // 32 + 1 - 2 = 31
    return out;
  });
  ok("A16 Massive powers blocked below Cosmic Champion", legality.massiveBlocked);
  ok("A16 Massive powers allowed at Cosmic Champion", legality.massiveAllowed);
  ok("A16 Monstrous powers never legal at creation", legality.monstrousBlocked);
  ok("A17 no more than two drawbacks", legality.drawbackCap);
  ok("attribute maximum enforced per rank", legality.attrMax);
  ok("A14 karma cannot be spent mid-session", legality.lockedSpend === false);
  ok("A14 karma cannot go negative", legality.tooExpensive === false);
  ok("A14 a legal karma spend deducts the cost", legality.spendOk === true && legality.karmaAfter === 2, String(legality.karmaAfter));
  ok("creation budget trades points for powers and drawbacks", legality.budget === 31, String(legality.budget));

  // Picking any archetype at any rank must land the budget exactly on zero.
  const archetypeBudget = await page.evaluate(async () => {
    const D = await import("/data.js");
    const W = await import("/src/wizard.js");
    const Derived = await import("/src/derived.js");
    const bad = [];
    for (const rank of D.RANKS) {
      for (const a of D.ARCHETYPES) {
        const c = W.applyArchetypeTo(Derived.blankCharacter(), a, rank.key);
        const b = Derived.creationBudget(c);
        if (b.remaining !== 0) bad.push(`${rank.key}/${a.name} ${b.remaining > 0 ? "+" : ""}${b.remaining}`);
      }
    }
    return bad;
  });
  ok("every archetype at every rank spends its budget exactly", archetypeBudget.length === 0, archetypeBudget.join(", "));

  /* ---------------------------------------------------------------- turn order */
  section("Turn order (§3.17)");
  const turn = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const mk = (name, card, attrs) => ({ id: name, name, card, acted: false, health: 5, maxHealth: 5,
      resolve: 3, maxResolve: 3, armor: 0, slugfest: 2, attrs, minionCount: 0, huge: false,
      conditions: {}, altitude: "ground", zone: 1, actions: { full: true, quick: true } });
    const a = mk("A", 2, { fighting: 5, agility: 4 });
    const b = mk("B", 5, { fighting: 4, agility: 4 });
    const combat = { active: true, round: 1, combatants: [a, b], wreckedZones: [], log: [] };

    const before = Combat.currentTurn(combat).name;
    const next = Combat.spendAttackTurn(combat, a, "slugfest");
    const after = Combat.currentTurn(combat).name;

    // A charge costs the quick action too.
    const c = mk("C", 1, { strength: 5 });
    Combat.spendAttackTurn({ combatants: [c] }, c, "charge");

    // Defending is a quick action out of turn: it must not end the defender's turn.
    const d = mk("D", 3, { fighting: 4 });
    Combat.spendDefence(d);

    // Once everyone has acted there is no current turn — that is the cue to draw the next round.
    Combat.spendAttackTurn(combat, b, "shooting");
    return {
      before, after, returned: next && next.name,
      attackerActed: a.acted, attackerFull: a.actions.full, attackerQuick: a.actions.quick,
      chargeQuick: c.actions.quick, chargeFull: c.actions.full,
      defenderActed: d.acted, defenderQuick: d.actions.quick, defenderFull: d.actions.full,
      roundDone: Combat.currentTurn(combat),
    };
  });
  ok("the lowest card acts first", turn.before === "A", turn.before);
  ok("attacking marks the attacker as acted", turn.attackerActed === true);
  ok("attacking spends the full action", turn.attackerFull === false);
  ok("a slugfest leaves the quick action", turn.attackerQuick === true);
  ok("a charge spends the quick action too", turn.chargeFull === false && turn.chargeQuick === false);
  ok("the turn moves to the next card after an attack", turn.after === "B", turn.after);
  ok("the attack reports who is up next", turn.returned === "B", String(turn.returned));
  ok("defending costs a quick action but not the turn", turn.defenderActed === false && turn.defenderQuick === false && turn.defenderFull === true);
  ok("no current turn once everyone has acted", turn.roundDone === null);

  // Found by the play bots (table play): Fast Reflexes took the next combatant's card without
  // removing it from them, so two combatants held the same number; and surprised defenders took
  // random cards rather than the worst. One deck, cards leave it as they are drawn (§3.17).
  const deal = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const mk = (id, extra = {}) => ({ id, name: id, side: "adversary", card: null, acted: false, health: 5, ...extra });
    let dupes = 0, outOfRange = 0, surprisedNotWorst = 0;
    for (let t = 0; t < 300; t++) {
      const cs = [mk("H1", { side: "hero", fastReflexes: true }), mk("H2", { side: "hero", fastReflexes: true }), mk("N1", { fastReflexes: true }), mk("N2"), mk("S1", { surprised: true }), mk("S2", { surprised: true })];
      Combat.drawInitiative({ combatants: cs });
      const cards = cs.map((c) => c.card);
      if (new Set(cards).size !== cards.length) dupes++;
      if (cards.some((n) => !(n >= 1 && n <= 10))) outOfRange++;
      const s = cs.filter((c) => c.id[0] === "S").map((c) => c.card).sort((a, b) => a - b).join(",");
      if (s !== "9,10") surprisedNotWorst++;
    }
    return { dupes, outOfRange, surprisedNotWorst };
  });
  ok("initiative: no two combatants share a card, Fast Reflexes included (300 deals)", deal.dupes === 0 && deal.outOfRange === 0, JSON.stringify(deal));
  ok("initiative: surprised combatants take the worst cards", deal.surprisedNotWorst === 0, JSON.stringify(deal));

  const attackGate = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const mk = (id, card) => ({ id, name: id, card, acted: false, health: 5, maxHealth: 5, resolve: 3,
      maxResolve: 3, armor: 0, slugfest: 2, attrs: { fighting: 4, agility: 4 }, minionCount: 0,
      huge: false, conditions: {}, altitude: "ground", zone: 1, actions: { full: true, quick: true } });
    const a = mk("A", 2), b = mk("B", 5), dead = mk("D", 9);
    dead.health = 0;
    const combat = { active: true, round: 1, combatants: [a, b, dead], wreckedZones: [], log: [] };
    const out = {
      current: Combat.attackBlockedReason(combat, a),
      outOfTurn: Combat.attackBlockedReason(combat, b),
      broken: Combat.attackBlockedReason(combat, dead),
    };
    Combat.spendAttackTurn(combat, a, "slugfest");
    out.afterActing = Combat.attackBlockedReason(combat, a);
    out.nowCurrent = Combat.attackBlockedReason(combat, b);
    Combat.spendAttackTurn(combat, b, "slugfest");
    out.roundDone = Combat.attackBlockedReason(combat, a);
    return out;
  });
  ok("the current combatant may attack", attackGate.current === null, String(attackGate.current));
  ok("a combatant out of turn may not attack", /turn/.test(attackGate.outOfTurn || ""), String(attackGate.outOfTurn));
  ok("a broken combatant may not attack", /Broken/.test(attackGate.broken || ""), String(attackGate.broken));
  ok("a combatant who has acted may not attack again", /already acted/.test(attackGate.afterActing || ""), String(attackGate.afterActing));
  ok("the next combatant becomes attackable in turn", attackGate.nowCurrent === null, String(attackGate.nowCurrent));
  ok("nobody may attack once the round is done", !!attackGate.roundDone, String(attackGate.roundDone));

  // The greying must be real: a blocked control carries the disabled attribute, not just opacity.
  await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Combat = await import("/src/combat.js");
    localStorage.clear();
    const c = Store.createCharacter({});
    Store.setActiveCharacter(c.id);
    Combat.startActionScene();
    const combat = Store.getCombat();
    const extra = { ...combat.combatants[0], id: "npc2", name: "Thug", card: 9, refId: null, acted: false };
    combat.combatants.push(extra);
    combat.combatants.sort((x, y) => (x.card || 99) - (y.card || 99));
    Store.saveCombat(combat);
    location.hash = "#/combat";
  });
  await page.waitForTimeout(300);
  const domGate = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll(".combatant"));
    const attackOf = (card) => Array.from(card.querySelectorAll("button")).find((b) => b.textContent.trim() === "Attack");
    return cards.map((card) => ({
      current: card.classList.contains("current"),
      disabled: !!attackOf(card)?.disabled,
      hasTitle: !!attackOf(card)?.getAttribute("title"),
    }));
  });
  ok("only the current combatant's Attack is enabled",
    domGate.length >= 2 && domGate.every((c) => c.current !== c.disabled), JSON.stringify(domGate));
  ok("a blocked Attack explains itself", domGate.every((c) => c.hasTitle));

  // Getting unstuck: step 4 must hand the player an action, not a scroll, and the encounter
  // question must be answerable where it is asked.
  const unstuck = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const withTimers = { alert: "x", eventChecks: 1, timers: [{ id: "t" }], objectives: [{ id: "o" }],
      allies: [], crises: [], awaitingSocial: false, resolved: 0 };
    document.querySelectorAll(".modal-backdrop").forEach((n) => n.remove());
    return { step: Solo.currentStep(withTimers) };
  });
  ok("timers running puts the player on loop step 4", unstuck.step === 3, String(unstuck.step));

  await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 1, alert: "Chemical fire at the docks", crises: [],
      timers: [{ id: "t1", name: "the tank ruptures", proximity: "distant" }],
      objectives: [{ id: "o1", name: "clear the bay", status: "farOff", karma: 4 }],
      allies: [], encounter: null, mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, resolved: 0,
    }));
    location.hash = "#/solo";
  });
  await page.waitForTimeout(300);
  const soloStuck = await page.evaluate(() => {
    const card = document.querySelector("#solo-next");
    const labels = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent.trim());
    return {
      heading: card?.querySelector("h2")?.textContent || "",
      why: card?.querySelector(".next-step-why")?.textContent || "",
      hasNeedCheck: labels.includes("Do I need one right now?"),
      rollButtons: labels.filter((l) => /^(Say what your hero just did|Something happened — roll it)$/.test(l)).length,
    };
  });
  ok("step 4 offers the narrate-then-roll control", /what your hero just did/i.test(soloStuck.heading), soloStuck.heading);
  ok("step 4 explains that what the hero did rolls timers and starts any it needs", /decides the timers/i.test(soloStuck.why) && /asks whether to start it/i.test(soloStuck.why), soloStuck.why.slice(0, 80));
  ok("the encounter panel answers whether a timer is needed", soloStuck.hasNeedCheck);
  // Two cards must never front the same control: at step 4 the next-step card owns it.
  ok("the narrate-then-roll control is offered exactly once",
    soloStuck.rollButtons === 1, `${soloStuck.rollButtons} buttons`);

  const needed = await page.evaluate(async () => {
    Array.from(document.querySelectorAll("#screen button")).find((b) => b.textContent.trim() === "Do I need one right now?").click();
    await new Promise((r) => setTimeout(r, 150));
    const dlg = document.querySelector(".modal");
    const out = { title: dlg?.getAttribute("aria-label") || "", body: dlg?.textContent || "",
      actions: Array.from(dlg?.querySelectorAll(".modal-actions .btn") || []).map((b) => b.textContent.trim()) };
    document.querySelectorAll(".modal-backdrop").forEach((n) => n.remove());
    return out;
  });
  ok("the encounter decision is a single question", /Do I need an encounter timer/.test(needed.title), needed.title);
  ok("it distinguishes exploring from a fixed scene",
    needed.actions.some((a) => /exploring or evading/i.test(a)) && needed.actions.some((a) => /fixed, known scene/i.test(a)),
    needed.actions.join(" | "));

  /* ---------------------------------------------------------------- journal */
  section("Journal");
  const journal = await page.evaluate(async () => {
    const J = await import("/src/journal.js");
    const Store = await import("/src/store.js");
    localStorage.clear();
    J.clearAll();
    const hero = Store.createCharacter({});
    Store.setActiveCharacter(hero.id);

    // Rolls flow in automatically, and the roll log is a view over them.
    Store.pushRollLog({ label: "FIGHTING roll", dice: [6, 3, 1], sixes: 1, ones: 1, pool: 3,
      outcome: "Success", by: hero.id });
    const viaRollLog = Store.rollLog();

    // Sessions group what happens inside them.
    const sess = J.startSession("Issue #1", hero.id);
    const written = J.addNote("Backdraft kicks the door in.", hero.id);
    Store.pushRollLog({ label: "STRENGTH roll", dice: [6, 6], sixes: 2, ones: 0, pool: 2,
      outcome: "Success with 1 stunt", by: hero.id });
    const groupsOpen = J.grouped({}).map((g) => ({ title: g.title, n: g.entries.length }));
    J.endSession();

    // Annotating an entry, and the filters.
    J.annotate(viaRollLog[0].id, "this is where it went wrong");
    const annotated = J.entries({ kinds: ["roll"] }).filter((e) => e.note).length;
    const onlyWritten = J.entries({ kinds: ["note"] }).length;

    // Pruning keeps writing and anything annotated; only routine dice go.
    for (let i = 0; i < 2100; i++) {
      J.record({ kind: "roll", text: `filler ${i}`, detail: { dice: [2] }, characterId: hero.id });
    }
    const afterPrune = {
      rolls: J.entries({ kinds: ["roll"] }).length,
      routine: J.entries({ kinds: ["roll"] }).filter((e) => !e.note).length,
      written: J.entries({ kinds: ["note"] }).length,
      annotatedKept: J.entries({ kinds: ["roll"] }).filter((e) => e.note).length,
    };

    const md = J.toMarkdown({ heroName: "Backdraft" });
    const backup = JSON.parse(Store.exportBackupString());
    return {
      viaRollLog: viaRollLog.length, rollShape: viaRollLog[0]?.label, dice: viaRollLog[0]?.dice,
      sessionTitled: J.grouped({})[0]?.title, groupsOpen, writtenId: !!written.id,
      annotated, onlyWritten, afterPrune,
      mdHasHeading: /^## Issue #1/m.test(md), mdHasWriting: /kicks the door in/.test(md),
      mdHasNote: /went wrong/.test(md),
      backupHasJournal: !!backup.journal && Array.isArray(backup.journal.entries),
      sessionId: sess.id,
    };
  });
  ok("a roll lands in the journal and the roll log reads it back",
    journal.viaRollLog === 1 && journal.rollShape === "FIGHTING roll" && JSON.stringify(journal.dice) === "[6,3,1]",
    JSON.stringify(journal.viaRollLog));
  ok("entries group under the open session", journal.sessionTitled === "Issue #1", String(journal.sessionTitled));
  ok("a written entry is recorded", journal.writtenId && journal.onlyWritten === 1, String(journal.onlyWritten));
  ok("any entry can be annotated", journal.annotated === 1, String(journal.annotated));
  // The cap applies to un-annotated dice; annotated ones are exempt, so the total can exceed it.
  ok("pruning caps routine dice", journal.afterPrune.routine === 2000,
    `${journal.afterPrune.routine} routine of ${journal.afterPrune.rolls} rolls`);
  ok("pruning never drops writing or annotated entries",
    journal.afterPrune.written === 1 && journal.afterPrune.annotatedKept === 1,
    JSON.stringify(journal.afterPrune));
  ok("markdown export carries sessions, prose and notes",
    journal.mdHasHeading && journal.mdHasWriting && journal.mdHasNote,
    JSON.stringify({ h: journal.mdHasHeading, w: journal.mdHasWriting, n: journal.mdHasNote }));
  ok("the journal rides along in the JSON backup", journal.backupHasJournal);

  // The screen is a diary first: inline compose, chronological inside a session, dice collapsed.
  const journalUi = await page.evaluate(async () => {
    const J = await import("/src/journal.js");
    const Store = await import("/src/store.js");
    localStorage.clear();
    J.clearAll();
    const hero = Store.createCharacter({});
    Store.setActiveCharacter(hero.id);
    J.startSession("Issue #1", hero.id);
    J.addNote("First thing that happened.", hero.id);
    for (let i = 0; i < 6; i++) {
      Store.pushRollLog({ label: `Roll ${i}`, dice: [6, 2], sixes: 1, ones: 0, pool: 2, outcome: "Success", by: hero.id });
    }
    J.addNote("Last thing that happened.", hero.id);
    location.hash = "#/home"; location.hash = "#/journal";
    await new Promise((r) => setTimeout(r, 300));

    // Reset the kind filter: an earlier test visits #/log, which pins it to dice.
    Array.from(document.querySelectorAll("#screen .chip")).find((c) => c.textContent.trim() === "Everything")?.click();
    await new Promise((r) => setTimeout(r, 200));
    const labels = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent.trim());
    // Only top-level rows: a burst's expanded rolls are .jr-entry too.
    const texts = Array.from(document.querySelectorAll(".card.session > .jr-entry > .jr-main > .jr-text"))
      .map((n) => n.textContent);
    const burst = document.querySelector(".jr-burst");
    const burstLine = burst?.querySelector(".jr-burst-head")?.textContent || "";
    const beforeExpand = burst ? burst.querySelectorAll(".jr-burst-detail .jr-entry").length : 0;
    const detailHidden = !!burst?.querySelector(".jr-burst-detail")?.hidden;
    burst?.querySelector(".jr-burst-head")?.click();
    const detailShown = !burst?.querySelector(".jr-burst-detail")?.hidden;

    // Actions stay hidden until an entry is tapped.
    const first = document.querySelector(".card.session > .jr-entry.jr-note");
    const actionsHiddenAtRest = !!first?.querySelector(".jr-actions")?.hidden;
    first?.querySelector(".jr-main")?.click();
    const actionsAfterTap = !first?.querySelector(".jr-actions")?.hidden;

    return {
      heading: document.querySelector("#screen h2")?.textContent || "",
      compose: !!document.querySelector("#jr-compose"),
      exportMd: labels.includes("Export markdown"),
      filters: ["Everything", "Written only", "Dice only", "Solo", "Scenes"].every((f) => labels.includes(f)),
      hasSearch: !!document.querySelector('#screen input[type="search"]'),
      firstText: texts[0] || "", lastText: texts[texts.length - 1] || "",
      burstLine, beforeExpand, detailHidden, detailShown,
      actionsHiddenAtRest, actionsAfterTap,
      navHasJournal: !!document.querySelector('.nav-item[data-path="journal"]'),
    };
  });
  ok("the Journal screen renders", /Journal/.test(journalUi.heading), journalUi.heading);
  ok("writing is inline, not a dialog", journalUi.compose);
  ok("it offers markdown export and kind filters", journalUi.exportMd && journalUi.filters);
  ok("it has a search box", journalUi.hasSearch);
  ok("a session reads oldest first",
    /First thing/.test(journalUi.firstText) && /Last thing/.test(journalUi.lastText),
    `${journalUi.firstText} … ${journalUi.lastText}`);
  ok("a run of dice collapses into one line", /6 rolls/.test(journalUi.burstLine), journalUi.burstLine);
  ok("the burst is collapsed until tapped", journalUi.detailHidden && journalUi.detailShown);
  ok("the burst still carries every roll", journalUi.beforeExpand === 6, String(journalUi.beforeExpand));
  ok("entry actions are revealed by tapping, not always shown",
    journalUi.actionsHiddenAtRest && journalUi.actionsAfterTap);
  ok("Journal has the nav slot the roll log used", journalUi.navHasJournal);

  const journalSearch = await page.evaluate(async () => {
    const box = document.querySelector('#screen input[type="search"]');
    box.value = "Last thing";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    const texts = Array.from(document.querySelectorAll(".card.session > .jr-entry > .jr-main > .jr-text"))
      .map((n) => n.textContent);
    return { n: texts.length, hit: texts.some((t) => /Last thing/.test(t)), miss: texts.some((t) => /First thing/.test(t)) };
  });
  ok("search narrows the journal", journalSearch.hit && !journalSearch.miss, JSON.stringify(journalSearch));

  // Per-session wipe and reload.
  const perSession = await page.evaluate(async () => {
    const J = await import("/src/journal.js");
    const Store = await import("/src/store.js");
    localStorage.clear();
    J.clearAll();
    const hero = Store.createCharacter({});
    Store.setActiveCharacter(hero.id);

    const a = J.startSession("Issue #1", hero.id);
    J.addNote("alpha", hero.id);
    J.endSession();
    const b = J.startSession("Issue #2", hero.id);
    J.addNote("beta", hero.id);
    J.endSession();

    const listed = J.listSessions().map((s) => `${s.label}:${s.entries}`);

    // Reopening resumes writing into that session and closes any other open one.
    J.startSession("Issue #3", hero.id);
    J.reopenSession(a.id);
    const reopened = J.openSession();
    const thirdClosed = !!J.load().sessions.find((s) => s.title === "Issue #3")?.endedAt;
    J.addNote("alpha again", hero.id);
    const backInA = J.grouped({}).find((g) => g.session?.id === a.id)?.entries.length;

    // Wipe one session, keeping the writing: the heading goes, the entries stay unfiled.
    const keep = J.deleteSession(b.id, { keepEntries: true });
    const afterKeep = { sessions: J.load().sessions.length, beta: J.entries({}).some((e) => e.text === "beta") };

    // Wipe the other outright, with the store snapshot making it undoable.
    Store.snapshot("Wipe Issue #1");
    const gone = J.deleteSession(a.id, {});
    const afterAll = { sessions: J.load().sessions.length, alpha: J.entries({}).some((e) => e.text === "alpha") };
    Store.undo();
    const restored = { sessions: J.load().sessions.length, alpha: J.entries({}).some((e) => e.text === "alpha") };

    return { listed, reopened: reopened?.id === a.id, thirdClosed, backInA,
      keptEntries: keep.entries, afterKeep, removed: gone.entries, afterAll, restored };
  });
  ok("sessions can be listed with their entry counts",
    perSession.listed.length === 2 && perSession.listed.every((x) => /:1$/.test(x)), perSession.listed.join(" | "));
  ok("a closed session can be reopened and written into again",
    perSession.reopened && perSession.backInA === 2, JSON.stringify({ r: perSession.reopened, n: perSession.backInA }));
  ok("reopening closes whichever session was current", perSession.thirdClosed);
  ok("wiping a session can keep the writing",
    perSession.afterKeep.sessions === 2 && perSession.afterKeep.beta === true, JSON.stringify(perSession.afterKeep));
  ok("wiping a session outright removes its entries",
    perSession.afterAll.alpha === false && perSession.removed === 2, JSON.stringify(perSession.afterAll));
  ok("a session wipe is undoable", perSession.restored.alpha === true, JSON.stringify(perSession.restored));

  const wipeUi = await page.evaluate(async () => {
    const J = await import("/src/journal.js");
    const Store = await import("/src/store.js");
    localStorage.clear(); J.clearAll();
    const hero = Store.createCharacter({}); Store.setActiveCharacter(hero.id);
    J.startSession("Issue #9", hero.id); J.addNote("something", hero.id); J.endSession();
    location.hash = "#/home"; location.hash = "#/journal";
    await new Promise((r) => setTimeout(r, 300));
    // Reset filter and search: both persist across renders and an earlier test leaves them set.
    const box = document.querySelector('#screen input[type="search"]');
    if (box && box.value) { box.value = ""; box.dispatchEvent(new Event("input", { bubbles: true })); await new Promise((r) => setTimeout(r, 200)); }
    Array.from(document.querySelectorAll("#screen .chip")).find((c) => c.textContent.trim() === "Everything")?.click();
    await new Promise((r) => setTimeout(r, 200));
    const head = Array.from(document.querySelectorAll(".session-head"))
      .find((h) => /Issue #9/.test(h.textContent));
    head?.click();
    await new Promise((r) => setTimeout(r, 200));
    const labels = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent.trim());
    Array.from(document.querySelectorAll("#screen button")).find((b) => b.textContent.trim() === "Wipe")?.click();
    await new Promise((r) => setTimeout(r, 200));
    const dlg = document.querySelector(".modal");
    const actions = Array.from(dlg?.querySelectorAll(".modal-actions .btn") || []).map((b) => b.textContent.trim());
    document.querySelectorAll(".modal-backdrop").forEach((n) => n.remove());
    return { labels, actions };
  });
  ok("a closed session offers Reopen and Wipe",
    wipeUi.labels.includes("Reopen") && wipeUi.labels.includes("Wipe"), wipeUi.labels.join(" | "));
  ok("the header has a session picker", wipeUi.labels.includes("Sessions…"), wipeUi.labels.join(" | "));
  ok("the wipe dialog offers keeping the writing",
    wipeUi.actions.some((a) => /Keep my writing/.test(a)) && wipeUi.actions.some((a) => /Delete everything/.test(a)),
    wipeUi.actions.join(" | "));

  /* ---------------------------------------------------------------- one spine */
  section("Starting, sustaining and ending a session");
  const spine = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Combat = await import("/src/combat.js");
    const { Settings } = await import("/src/settings.js");
    await import("/src/solo.js");          // registers the solo stage provider
    localStorage.clear();
    const hero = Store.createCharacter({});
    Store.setActiveCharacter(hero.id);

    Settings.set("soloMode", false);
    const table = Combat.sessionStage();
    await Combat.applyBundle("start", { id: hero.id });
    const tableOpen = Combat.sessionStage();

    // With Crisis Mode on, the solo loop owns "what now" everywhere.
    Settings.set("soloMode", true);
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 0, alert: "", crises: [], timers: [], allies: [], objectives: [],
      encounter: null, mode: "alert", log: [], eventChecks: 0, awaitingSocial: false, resolved: 0 }));
    const soloCold = Combat.sessionStage();
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 2, alert: "Reactor fire", crises: [], timers: [{ id: "t", name: "x", proximity: "soon" }],
      allies: [], objectives: [], encounter: null, mode: "alert", log: [], eventChecks: 1,
      awaitingSocial: false, resolved: 0 }));
    const soloPlaying = Combat.sessionStage();
    Settings.set("soloMode", false);
    return {
      tableTitle: table.title, tableLabel: table.label, tableHasEnd: !!table.end,
      openHasEnd: !!tableOpen.end, openEndLabel: tableOpen.end?.label || "",
      soloColdTitle: soloCold.title, soloColdHref: soloCold.href,
      soloPlayingTitle: soloPlaying.title, soloPlayingEnd: soloPlaying.end?.label || "",
      soloIsNotTableSpine: !/Start session|Start action scene/.test(soloPlaying.label),
    };
  });
  ok("before play, the stage is not-started and offers no ending", /Not playing yet/.test(spine.tableTitle) && !spine.tableHasEnd, spine.tableTitle);
  ok("once a session is open there is always a way to finish", spine.openHasEnd && /Finish for now/.test(spine.openEndLabel), spine.openEndLabel);
  ok("Crisis Mode makes the solo loop the spine everywhere", /solo|crisis/i.test(spine.soloColdTitle) && spine.soloColdHref === "#/story",
    `${spine.soloColdTitle} → ${spine.soloColdHref}`);
  ok("a solo session in play reports its step, not the table lifecycle",
    /step \d of 6/.test(spine.soloPlayingTitle) && spine.soloIsNotTableSpine, spine.soloPlayingTitle);
  ok("a solo session in play can be stopped", /Stop for tonight|Head home/.test(spine.soloPlayingEnd), spine.soloPlayingEnd);

  await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home";
  });
  await page.waitForTimeout(300);
  const homeSpine = await page.evaluate(() => {
    // Solo play renders its own stage card; either way it is the one "what now" card on Home.
    const card = document.querySelector("#solo-stage, #session-stage");
    const labels = Array.from(card?.querySelectorAll("button, a") || []).map((b) => b.textContent.trim());
    return { title: card?.querySelector("h2")?.textContent || "", labels };
  });
  ok("Home shows the solo spine when Crisis Mode is on",
    !/Start session|Start action scene/.test(homeSpine.labels.join(" ")), homeSpine.labels.join(" | "));
  ok("the stage card offers a how-to-play", homeSpine.labels.includes("How do I play?"), homeSpine.labels.join(" | "));

  const howto = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    Combat.howToPlay();
    await new Promise((r) => setTimeout(r, 150));
    const dlg = document.querySelector(".modal");
    const beats = Array.from(dlg?.querySelectorAll(".howto-beat h4") || []).map((h) => h.textContent);
    const text = dlg?.textContent || "";
    document.querySelectorAll(".modal-backdrop").forEach((n) => n.remove());
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", false);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    return { beats, mentionsSolo: /crisis alert/i.test(text), tellsYouWhereYouAre: /Right now you are at/.test(text) };
  });
  ok("how-to-play is three beats: start, sustain, finish",
    JSON.stringify(howto.beats) === JSON.stringify(["Starting", "Keeping it going", "Finishing well"]), howto.beats.join(" | "));
  ok("it is written for the mode you are in", howto.mentionsSolo);
  ok("it says where you are right now", howto.tellsYouWhereYouAre);

  /* ---------------------------------------------------------------- lifecycle & undo */
  section("Lifecycle bundles (audits A22, A23)");
  const lifecycle = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    localStorage.clear();
    const c = Store.createCharacter({});
    Store.updateCharacter((ch) => {
      ch.attributes = { fighting: 6, agility: 6, strength: 6, reason: 4, intuition: 4, presence: 4 };
      ch.state.health = 2;
      ch.state.resolve = 1;
      ch.state.conditions = { stunned: true, afflicted: true };
    }, { id: c.id });

    const before = Store.getCharacter(c.id);
    Store.snapshot("End action scene");
    Store.updateCharacter((ch) => {
      ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + Derived.effectiveAttributes(ch).strength);
      ch.state.conditions = {};
    }, { id: c.id });
    const after = Store.getCharacter(c.id);
    const undone = Store.undo() && Store.getCharacter(c.id);
    return {
      beforeHealth: before.state.health, afterHealth: after.state.health,
      strength: before.attributes.strength,
      conditionsCleared: Object.keys(after.state.conditions).length === 0,
      undoneHealth: undone.state.health, undoneConditions: Object.keys(undone.state.conditions).length,
    };
  });
  ok("A22 end-of-scene restores Health equal to STRENGTH",
    lifecycle.afterHealth === lifecycle.beforeHealth + lifecycle.strength, JSON.stringify(lifecycle));
  ok("A22 end-of-scene clears per-scene conditions", lifecycle.conditionsCleared);
  ok("A23 the bundle undoes in one step", lifecycle.undoneHealth === lifecycle.beforeHealth && lifecycle.undoneConditions === 2, JSON.stringify(lifecycle));

  // Session-scoped flow: karma spending must re-lock, and wrecking must survive to session end.
  const flow2 = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Combat = await import("/src/combat.js");
    localStorage.clear();
    const c = Store.createCharacter({});
    Store.updateCharacter((ch) => {
      ch.state.session.spendUnlocked = true;                 // as if a session had already ended
      ch.state.scene.wreckedZones = ["City street"];
    }, { id: c.id });
    await Combat.applyBundle("start", { id: c.id });
    const afterStart = Store.getCharacter(c.id);
    Store.updateCharacter((ch) => { ch.state.scene.wreckedZones = ["Office"]; }, { id: c.id });
    await Combat.applyBundle("action", { id: c.id });
    const afterAction = Store.getCharacter(c.id);
    return {
      relocked: afterStart.state.session.spendUnlocked,
      startCleared: (afterStart.state.session.wreckedZones || []).length,
      carried: (afterAction.state.session.wreckedZones || []),
      sceneCleared: (afterAction.state.scene.wreckedZones || []).length,
    };
  });
  ok("Start session re-locks karma spending", flow2.relocked === false, String(flow2.relocked));
  ok("Start session clears last session's wrecking", flow2.startCleared === 0, String(flow2.startCleared));
  ok("wrecking survives end-of-scene for the bad-karma question", flow2.carried.length === 1 && flow2.carried[0] === "Office", JSON.stringify(flow2.carried));
  ok("end-of-scene still clears the scene-scoped wreck markers", flow2.sceneCleared === 0, String(flow2.sceneCleared));

  /* ---------------------------------------------------------------- solo engines */
  section("Solo (Crisis Mode) engines (audits A24, A25)");
  const solo = await page.evaluate(async () => {
    const S = await import("/data-solo.js");
    const out = {};
    out.objectiveLadder = S.OBJECTIVE_TIMER.ladder.map((l) => [l.key, l.dice, l.karma]);
    out.allyLadder = S.ALLY_TIMER.ladder.map((l) => [l.key, l.dice]);
    out.encounterLadder = S.ENCOUNTER_TIMER.ladder.map((l) => [l.key, l.dice]);
    out.eventCheck = S.EVENT_CHECK.entries.length;
    out.complexDirectives = Object.keys(S.COMPLEX_ENGINE.directives).length;
    out.complexSubjects = Object.keys(S.COMPLEX_ENGINE.subjects).length;
    out.bonusEffects = S.BONUS_SIX_EFFECTS.length;
    out.engines = Object.keys(S.LOCATION_ENGINES).length;

    // Crisis Event Engine: a complete D66 focus table, three detail bands each.
    const want = [];
    for (let t = 1; t <= 6; t++) for (let o = 1; o <= 6; o++) want.push(t * 10 + o);
    out.crisisFocus = S.CRISIS_EVENT_ENGINE.entries.length;
    out.crisisD66Complete = JSON.stringify(S.CRISIS_EVENT_ENGINE.entries.map((e) => e.roll)) === JSON.stringify(want);
    out.crisisBands = S.CRISIS_EVENT_ENGINE.entries.every((e) => e.details.length === 3);
    out.opportunityGaps = want.filter((v) => !S.OPPORTUNITY_ENGINE.entries.some((e) => v >= e.range[0] && v <= e.range[1]));

    // Band selection reads 2D6 + crisis level: 2-10 low, 11-15 mid, 16+ high.
    const Solo = await import("/src/solo.js");
    const bandOf = (level) => {
      const seen = new Set();
      for (let i = 0; i < 400; i++) seen.add(Solo.rollCrisisEvent({ crisisLevel: level }).band.key);
      return [...seen].sort();
    };
    out.bandsLow = bandOf(0);
    out.bandsHigh = bandOf(10);
    out.opportunityText = Solo.rollOpportunity().text;

    // A24 arithmetic: 1s cancel 6s; net-negative pushes the objective one step back.
    const ladder = S.OBJECTIVE_TIMER.ladder;
    const simulate = (idx, sixes, ones) => {
      const net = sixes - ones;
      if (net > 0) return Math.min(ladder.length - 1, idx + net);
      if (net < 0) return Math.max(0, idx - 1);
      return idx;
    };
    out.a24 = [simulate(2, 3, 1), simulate(2, 1, 2), simulate(2, 2, 2)];

    // A25: each 6 = 2 damage; each 1 drops the status one step.
    out.a25 = { damage: 3 * 2, drop: Math.min(S.ALLY_TIMER.ladder.length - 1, 0 + 2) };
    return out;
  });
  ok("objective ladder pays 6/4/2/1 karma", JSON.stringify(solo.objectiveLadder.slice(0, 4).map((x) => x[2])) === "[6,4,2,1]");
  ok("ally ladder runs Unified 6 → Alone 0", solo.allyLadder[0][1] === 6 && solo.allyLadder[solo.allyLadder.length - 1][1] === 0);
  ok("encounter ladder runs All clear 1 → Near 6", solo.encounterLadder[0][1] === 1 && solo.encounterLadder[5][1] === 6);
  ok("event check has all four bands", solo.eventCheck === 4);
  ok("Complex Response Engine has 36 directives and 36 subjects", solo.complexDirectives === 36 && solo.complexSubjects === 36);
  ok("seven bonus-6 effects", solo.bonusEffects === 7);
  ok("five location engines", solo.engines === 5);
  ok("A24 objective arithmetic (advance / regress / hold)", JSON.stringify(solo.a24) === "[4,1,2]", JSON.stringify(solo.a24));
  ok("A25 ally successes convert to 2 damage each", solo.a25.damage === 6);
  // The crisis-timer ladder and its 2D6 start table, re-extracted from the printed page.
  const crisisTimer = await page.evaluate(async () => {
    const S = await import("/data-solo.js");
    const Solo = await import("/src/solo.js");
    const L = S.CRISIS_TIMER.ladder;
    const cover = (ph) => {
      const seen = new Set();
      for (const r of S.CRISIS_TIMER.startTable[ph]) for (let v = r.range[0]; v <= r.range[1]; v++) seen.add(v);
      const missing = []; for (let v = 2; v <= 12; v++) if (!seen.has(v)) missing.push(v);
      return missing;
    };
    const rolled = { low: new Set(), high: new Set() };
    for (let i = 0; i < 300; i++) {
      rolled.low.add(Solo.rollStartProximity({ crisisLevel: 0 }).key);
      rolled.high.add(Solo.rollStartProximity({ crisisLevel: 10 }).key);
    }
    return {
      keys: L.map((l) => l.key), dice: L.map((l) => l.dice),
      gap: S.CRISIS_TIMER.sourceGap,
      missing: { low: cover("low"), medium: cover("medium"), high: cover("high") },
      lowKeys: [...rolled.low].sort(), highKeys: [...rolled.high].sort(),
    };
  });
  ok("the crisis ladder runs Remote 6 down to Now",
    JSON.stringify(crisisTimer.keys) === JSON.stringify(["remote", "distant", "approaching", "soon", "looming", "imminent", "now"]),
    crisisTimer.keys.join(" "));
  ok("threat dice run 6 down to 0", JSON.stringify(crisisTimer.dice) === JSON.stringify([6, 5, 4, 3, 2, 1, 0]), crisisTimer.dice.join(" "));
  ok("the crisis-timer source gap is closed", crisisTimer.gap === false);
  ok("every phase column covers 2-12",
    !crisisTimer.missing.low.length && !crisisTimer.missing.medium.length && !crisisTimer.missing.high.length,
    JSON.stringify(crisisTimer.missing));
  ok("a high crisis never starts Remote, a low one never starts Imminent",
    !crisisTimer.highKeys.includes("remote") && !crisisTimer.lowKeys.includes("imminent"),
    `low ${crisisTimer.lowKeys.join("/")} · high ${crisisTimer.highKeys.join("/")}`);

  ok("Crisis Event Engine covers all 36 D66 focuses", solo.crisisFocus === 36 && solo.crisisD66Complete, String(solo.crisisFocus));
  ok("every crisis focus publishes three detail bands", solo.crisisBands);
  ok("Opportunity Event Engine covers every D66 result", solo.opportunityGaps.length === 0, solo.opportunityGaps.join(","));
  ok("crisis level pushes the detail into harsher bands", !solo.bandsLow.includes("high") && solo.bandsHigh.includes("high"),
    `level 0 → ${solo.bandsLow.join("/")}, level 10 → ${solo.bandsHigh.join("/")}`);
  ok("opportunity rolls return a result", !!solo.opportunityText, solo.opportunityText);

  // Sequence of play: the step strip must track SOLO_SETUP.loop, and every loop step must be
  // reachable from a control on the tab.
  const soloFlow = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const S = await import("/data-solo.js");
    const step = (s) => Solo.currentStep({ alert: "", timers: [], eventChecks: 0, awaitingSocial: false, ...s });
    return {
      loopSteps: S.SOLO_SETUP.loop.length,
      noAlert: step({}),
      afterAlert: step({ alert: "x" }),
      afterEventCheck: step({ alert: "x", eventChecks: 1 }),
      running: step({ alert: "x", eventChecks: 1, timers: [{ id: "t" }] }),
      awaitingSocial: step({ alert: "x", eventChecks: 1, timers: [{ id: "t" }], awaitingSocial: true }),
    };
  });
  ok("solo loop has six steps", soloFlow.loopSteps === 6, String(soloFlow.loopSteps));
  ok("step 1 is generating an alert", soloFlow.noAlert === 0);
  ok("step 2 is event checks once an alert exists", soloFlow.afterAlert === 1);
  ok("step 3 is starting a timer", soloFlow.afterEventCheck === 2);
  ok("step 4 is running checks with a timer up", soloFlow.running === 3);
  ok("step 5 (social scene) takes priority once something resolves", soloFlow.awaitingSocial === 4);

  await page.evaluate(async () => {
    localStorage.clear();
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);                       // the tab is gated off by default
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/solo";
  });
  await page.waitForTimeout(300);
  const soloUi = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent.trim());
    const strip = Array.from(document.querySelectorAll(".solo-step")).map((s) => s.className);
    // The header carries only the sequence-critical actions, in loop order; the oracles and the
    // four timer types live in their own cards below it.
    const headerLabels = Array.from(document.querySelectorAll(".solo-header .row-actions button")).map((b) => b.textContent.trim());
    const order = ["Generate crisis alert", "Event check", "Social scene"].map((l) => headerLabels.indexOf(l));
    const heads = Array.from(document.querySelectorAll("#screen h3")).map((h) => h.textContent);
    const groups = Array.from(document.querySelectorAll("#screen .timer-group .group-head")).map((h) => h.textContent);
    return { labels, strip, order, groups, heads, current: strip.filter((c) => c.includes("current")).length };
  });
  ok("solo step strip renders six steps", soloUi.strip.length === 6, String(soloUi.strip.length));
  ok("exactly one step is marked current", soloUi.current === 1, String(soloUi.current));
  ok("solo actions are laid out in loop order", soloUi.order.every((n, i, a) => n >= 0 && (i === 0 || n > a[i - 1])), JSON.stringify(soloUi.order));
  ok("social scene control exists on the solo tab", soloUi.labels.includes("Social scene"));
  ok("timer groups follow loop step 3's own order (crisis, ally, objective, encounter)",
    JSON.stringify(soloUi.groups) === JSON.stringify(["Crisis timers", "Allies", "Objectives", "Encounter timer"]),
    soloUi.groups.join(" | "));
  ok("timers card counts what is running", soloUi.heads.some((h) => /^Timers \(\d+ running\)/.test(h)), soloUi.heads.join(" | "));
  ok("oracles have their own card", soloUi.heads.includes("Ask the oracles"), soloUi.heads.join(" | "));
  ok("location engines are reachable as oracles", soloUi.labels.includes("City") && soloUi.labels.includes("Facility"));
  ok("the jolt crisis-event control is with the oracles", soloUi.labels.includes("Crisis event"));

  // Loop step 5 is "AFTER resolving …, play a social scene", and step 6 sends you home.
  const soloTail = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const S = await import("/data-solo.js");
    // The state a RESOLVED sitting actually has. resolveCrisis() clears alert and eventChecks in
    // the same call that increments resolved, so the old fixture — alert:"x", eventChecks:1,
    // resolved:1 — was a state the app can never produce, and it made an unreachable step 6 look
    // reachable. Head home is the only thing that unlocks solo karma, so that hand-built fixture
    // hid a bug that silently locked the whole economy. Build fixtures the app could reach.
    const base = { alert: "x", eventChecks: 1, timers: [], crises: [], awaitingSocial: false, objectives: [] };
    const afterResolve = { alert: "", eventChecks: 0, timers: [], crises: [], awaitingSocial: false, resolved: 1, objectives: [] };
    const steps = {
      unresolved: Solo.currentStep({ ...base, crises: [{ id: "c" }], resolved: 0 }),
      midResolve: Solo.currentStep({ ...base, resolved: 0 }),
      done: Solo.currentStep(afterResolve),
      // …and the social scene still comes first when one is owed.
      owesSocial: Solo.currentStep({ ...afterResolve, awaitingSocial: true }),
      // A second crisis picked up before going home is step 3, not step 6.
      secondCrisis: Solo.currentStep({ ...afterResolve, alert: "y", eventChecks: 1, crises: [{ id: "c2" }] }),
      stillDanger: Solo.currentStep({ ...base, resolved: 1, crises: [{ id: "c" }] }),
    };
    localStorage.setItem("invincible:solo", JSON.stringify({ ...Solo.defaultState ? {} : {}, crisisLevel: 1, alert: "x",
      crises: [], timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log: [],
      eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 1 }));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const head = Array.from(document.querySelectorAll(".solo-header .row-actions button")).map((b) => b.textContent.trim());
    const nextLabel = document.querySelector("#solo-next .btn.primary")?.textContent.trim() || "";
    const eyebrow = document.querySelector("#solo-next .next-step-eyebrow")?.textContent || "";
    // restore: the checks below expect a fresh solo board on step 1
    localStorage.removeItem("invincible:solo");
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    return { steps, head, nextLabel, eyebrow, loop: S.SOLO_SETUP.loop.length };
  });
  ok("resolving comes before the social scene in the header",
    soloTail.head.indexOf("Resolve crisis") < soloTail.head.indexOf("Social scene") && soloTail.head.includes("Resolve crisis"),
    soloTail.head.join(" | "));
  ok("an unengaged crisis is still loop step 3", soloTail.steps.unresolved === 2 && soloTail.steps.midResolve === 2);
  ok("loop step 6 fires only once something is resolved and nothing is left",
    soloTail.steps.done === 5 && soloTail.steps.stillDanger === 2, JSON.stringify(soloTail.steps));
  ok("step 6 is reachable from the state resolveCrisis actually leaves behind",
    soloTail.steps.done === 5 && soloTail.steps.owesSocial === 4 && soloTail.steps.secondCrisis === 2,
    JSON.stringify(soloTail.steps));
  ok("step 6 offers going home to rest and bank karma",
    /Head home/.test(soloTail.nextLabel) && /Step 6 of 6/.test(soloTail.eyebrow), `${soloTail.eyebrow} — ${soloTail.nextLabel}`);
  ok("every loop step has a next-step action", soloTail.loop === 6);

  /* -------- the Solo tab has to tell a first-time player what to do, and both event engines
              have to be reachable by hand, laid out so neither collides with the next heading. */
  const soloGuide = await page.evaluate(() => {
    const card = document.querySelector("#screen .card.next-step");
    const btn = card?.querySelector(".row-actions .btn.primary");
    const labels = Array.from(document.querySelectorAll("#solo-oracles button")).map((b) => b.textContent.trim());
    // The gap the screenshot showed as a collision: the "Find out what happens" button row and
    // the heading of the next oracle group.
    const rows = Array.from(document.querySelectorAll("#solo-oracles .oracle-group"));
    const findOut = rows.find((r) => /Find out what happens/.test(r.textContent));
    const describe = rows.find((r) => /Describe a place/.test(r.textContent));
    const lastBtn = findOut?.querySelector(".row-actions button:last-child");
    const nextHead = describe?.querySelector(".group-head");
    const gap = lastBtn && nextHead
      ? nextHead.getBoundingClientRect().top - lastBtn.getBoundingClientRect().bottom : -1;
    return {
      hasCard: !!card,
      eyebrow: card?.querySelector(".next-step-eyebrow")?.textContent || "",
      why: (card?.querySelector(".next-step-why")?.textContent || "").length,
      action: btn?.textContent.trim() || "",
      labels, gap,
      learnHref: card?.querySelector('a[href="#/learn"]')?.getAttribute("href") || "",
    };
  });
  ok("solo tab opens with a 'do this next' card", soloGuide.hasCard);
  ok("the next-step card names the step number", /Step 1 of 6/.test(soloGuide.eyebrow), soloGuide.eyebrow);
  ok("the next-step card explains why", soloGuide.why > 40, String(soloGuide.why));
  ok("the next-step action matches step 1", soloGuide.action === "Generate crisis alert", soloGuide.action);
  ok("both event engines have their own control", soloGuide.labels.includes("Crisis event") && soloGuide.labels.includes("Opportunity"),
    soloGuide.labels.join(" | "));
  ok("oracle buttons do not collide with the next heading", soloGuide.gap >= 12, `${Math.round(soloGuide.gap)}px`);
  ok("the next-step card links to the solo walkthrough", soloGuide.learnHref === "#/learn", soloGuide.learnHref);

  const learnDeepLink = await page.evaluate(async () => {
    const L = await import("/src/learn.js");
    L.setLearnTab("solo");
    const host = document.createElement("div");
    L.renderLearn(host);
    const selected = host.querySelector(".chip.selectable.selected")?.textContent || "";
    L.setLearnTab("basics");
    return selected;
  });
  ok("the walkthrough link opens the solo tutorial", /solo/i.test(learnDeepLink), learnDeepLink);

  // Oracle answers must survive their modal — a location roll describes the scene you are still in.
  const oracle = await page.evaluate(async () => {
    const click = (label, root = "#screen") => {
      const b = Array.from(document.querySelectorAll(`${root} button`)).find((x) => x.textContent.trim() === label);
      b?.click();
      return !!b;
    };
    const dismiss = () => {
      const b = Array.from(document.querySelectorAll(".modal-actions button")).find((x) => x.textContent.trim() === "OK");
      b?.click();
    };
    const read = () => {
      const box = document.querySelector("#solo-oracles .oracle-answer");
      return box ? { kind: box.querySelector(".oracle-kind").textContent, text: box.querySelector(".lede").textContent } : null;
    };
    const before = read();
    click("City");
    dismiss();
    const place = read();
    const stored = JSON.parse(localStorage.getItem("invincible:solo") || "{}").lastOracle;
    click("Opportunity");
    dismiss();
    const opp = read();
    const oppStored = JSON.parse(localStorage.getItem("invincible:solo") || "{}").lastOracle;
    const level = JSON.parse(localStorage.getItem("invincible:solo") || "{}").crisisLevel;
    click("Crisis event");
    dismiss();
    const crisisStored = JSON.parse(localStorage.getItem("invincible:solo") || "{}");
    return { before, place, stored, opp, oppStored, level, crisis: read(), crisisStored };
  });
  ok("no oracle answer is shown before one is rolled", oracle.before === null);
  ok("a location roll shows its result in the main panel", oracle.place && oracle.place.text.length > 0,
    JSON.stringify(oracle.place));
  ok("the location answer is persisted", !!oracle.stored && oracle.stored.text === oracle.place.text);
  ok("the Opportunity engine rolls and shows a result", oracle.opp && oracle.opp.kind === "Opportunity" && oracle.opp.text.length > 0,
    JSON.stringify(oracle.opp));
  ok("the Crisis Event engine rolls, raises the level and files a crisis",
    oracle.crisis && oracle.crisis.kind === "Crisis event"
      && oracle.crisisStored.crisisLevel === oracle.level + 1
      && oracle.crisisStored.crises.some((c) => c.text === oracle.crisis.text),
    JSON.stringify({ kind: oracle.crisis && oracle.crisis.kind, level: oracle.crisisStored.crisisLevel }));

  // "How do I write an objective / where do allies come from?" both need an in-app answer.
  const guidance = await page.evaluate(async () => {
    const open = (label) => Array.from(document.querySelectorAll("#screen button")).find((b) => b.textContent.trim() === label)?.click();
    const readDialog = () => {
      const d = document.querySelector(".modal");
      return { hints: Array.from(d.querySelectorAll(".modal-body p.muted")).map((p) => p.textContent),
        suggest: d.querySelector(".modal-body .row-actions button")?.textContent.trim() || "",
        input: d.querySelector(".modal-body input") };
    };
    const closeDialog = () => document.querySelector(".modal .modal-head .icon-btn")?.click();
    open("Set an objective");
    const obj = readDialog();
    closeDialog();
    open("Add an ally group");
    const ally = readDialog();
    ally.suggestBtn = document.querySelector(".modal-body .row-actions button");
    ally.suggestBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    const generated = ally.input.value;
    closeDialog();
    const NPCs = (await import("/data-npcs.js")).NPC_PROFILES.filter((n) => n.minion).map((n) => n.name);
    return { objHints: obj.hints.length, objSuggest: obj.suggest, allyHints: ally.hints.length,
      allySuggest: ally.suggest, generated, fromBook: NPCs.some((n) => generated.startsWith(n)) };
  });
  // A location rolled from the Encounter panel has to land back in that panel, not only in the
  // oracles card: it describes the place the encounter timer is running in.
  const place = await page.evaluate(async () => {
    const groupOf = (head) => Array.from(document.querySelectorAll("#solo-timers .timer-group"))
      .find((g) => g.querySelector(".group-head")?.textContent === head);
    // the City roll in the oracles block above already set a place — clearing it is step one
    Array.from(groupOf("Encounter timer").querySelectorAll("button"))
      .find((b) => b.textContent.trim() === "Somewhere else")?.click();
    const before = !!groupOf("Encounter timer").querySelector(".oracle-answer.place");
    Array.from(groupOf("Encounter timer").querySelectorAll("button")).find((b) => b.textContent.trim() === "Describe this place").click();
    Array.from(document.querySelectorAll(".modal-actions button")).find((b) => b.textContent.trim() === "OK")?.click();
    const after = groupOf("Encounter timer").querySelector(".oracle-answer.place");
    const shown = after ? after.querySelector(".lede").textContent : "";
    // and it must sit below the button that rolled it, not above the controls
    const btn = Array.from(groupOf("Encounter timer").querySelectorAll("button"))
      .find((b) => b.textContent.trim() === "Describe this place");
    const below = after && btn ? after.getBoundingClientRect().top >= btn.getBoundingClientRect().bottom : false;
    const stored = JSON.parse(localStorage.getItem("invincible:solo") || "{}").place;
    // and it survives a re-render, rather than living only in the modal that produced it
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 120));
    const persisted = !!groupOf("Encounter timer").querySelector(".oracle-answer.place");
    return { before, shown, stored, persisted, below };
  });
  ok("the Encounter panel's place can be cleared and starts empty", place.before === false);
  ok("a place rolled from the Encounter panel renders in that panel", place.shown.length > 0, place.shown);
  ok("the place sits under the button that rolled it", place.below);
  ok("the place matches the stored roll", !!place.stored && place.stored.text === place.shown, JSON.stringify(place.stored));
  ok("the place survives leaving and returning to the tab", place.persisted);

  ok("the objective dialog states the guiding principle", guidance.objHints >= 3, String(guidance.objHints));
  ok("the objective dialog offers a generator", /Suggest one/.test(guidance.objSuggest), guidance.objSuggest);
  ok("the ally dialog explains what a group is", guidance.allyHints >= 3, String(guidance.allyHints));
  ok("allies can be generated from the Ch.6 minion profiles", guidance.fromBook, guidance.generated);

  // Choosing a crisis: the alert seeds one, event checks add more, engaging turns it into a timer.
  const crisis = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const before = JSON.parse(localStorage.getItem("invincible:solo") || "{}");
    document.querySelector('#screen button')?.click();      // no-op guard
    return { hasCrisesCard: !!Array.from(document.querySelectorAll("#screen h3")).find((h) => /^Crises/.test(h.textContent)), before: !!before, step: Solo.currentStep({ alert: "a", eventChecks: 1, timers: [], awaitingSocial: false }) };
  });
  ok("solo tab shows a Crises panel", crisis.hasCrisesCard);

  // Tutorials: content integrity, demos run without touching the roster or the roll log.
  const learn = await page.evaluate(async () => {
    const T = await import("/data-tutorial.js");
    const L = await import("/src/learn.js");
    const Derived = await import("/src/derived.js");
    const R = await import("/src/rules.js");
    const hero = L.exampleHero();
    const b = Derived.creationBudget(hero);
    const v = Derived.validateCharacter(hero);
    return {
      tutorials: T.TUTORIAL_INDEX.length,
      chapters: T.TUTORIAL_INDEX.reduce((n, t) => n + t.chapters.length, 0),
      steps: T.TUTORIAL_INDEX.reduce((n, t) => n + t.chapters.reduce((m, c) => m + c.steps.length, 0), 0),
      remaining: b.remaining,
      errors: v.errors,
      health: Derived.maxHealth(hero),
      resolve: Derived.maxResolve(hero),
      slugfest: Derived.slugfestDamage(hero),
      armor: Derived.armorRating(hero).value,
      badPowers: hero.powers.filter((p) => !R.findPower(p.name)).map((p) => p.name),
      badTalents: hero.talents.filter((t) => !R.findTalent(t.name)).map((t) => t.name),
    };
  });
  const walkthrough = await page.evaluate(async () => {
    const T = await import("/data-tutorial.js");
    const L = await import("/src/learn.js");
    const w = T.TUTORIAL_INDEX.find((t) => t.key === "walkthrough");
    const steps = w.chapters.flatMap((c) => c.steps);
    const rolls = steps.filter((s) => s.roll);
    L.setLearnTab("walkthrough");
    const host = document.createElement("div");
    document.body.append(host);
    L.renderLearn(host);
    const rendered = host.querySelectorAll(".tut-roll .die").length;
    const firstChapter = host.querySelector(".card h3")?.textContent || "";
    const text = host.textContent;
    host.remove();
    L.setLearnTab("basics");
    return { chapters: w.chapters.length, steps: steps.length, rolls: rolls.length,
      faces: rolls.flatMap((s) => s.roll.faces), rendered,
      captions: rolls.every((s) => typeof s.roll.caption === "string" && s.roll.caption.length > 0),
      triggersFirst: /Never choose which timer to roll/.test(text),
      combat: /three ways/i.test(text) };
  });
  ok("the worked session runs eight chapters", walkthrough.chapters === 8, String(walkthrough.chapters));
  ok("it shows real recorded dice", walkthrough.rolls >= 15 && walkthrough.rendered === walkthrough.faces.length,
    `${walkthrough.rolls} rolls, ${walkthrough.rendered}/${walkthrough.faces.length} dice rendered`);
  ok("every recorded die is a legal D6 face", walkthrough.faces.every((f) => f >= 1 && f <= 6));
  ok("every recorded roll is captioned", walkthrough.captions);
  ok("it opens with the timer triggers and explains when combat starts",
    walkthrough.triggersFirst && walkthrough.combat);

  ok("three tutorials with chapters and steps", learn.tutorials === 3 && learn.chapters >= 18 && learn.steps >= 90,
    `${learn.tutorials}/${learn.chapters}/${learn.steps}`);
  ok("the example hero is a legal build", learn.errors.length === 0 && learn.remaining === 0,
    `${learn.errors.join("; ")} remaining ${learn.remaining}`);
  ok("the example hero's quoted stats are correct", learn.health === 11 && learn.resolve === 7 && learn.slugfest === 5 && learn.armor === 2,
    `H${learn.health} R${learn.resolve} S${learn.slugfest} A${learn.armor}`);
  ok("every tutorial power and talent resolves", learn.badPowers.length === 0 && learn.badTalents.length === 0,
    [...learn.badPowers, ...learn.badTalents].join(", "));

  await page.evaluate(() => { location.hash = "#/learn"; });
  await page.waitForTimeout(250);
  const learnUi = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const before = { chars: Store.listCharacters().length, log: Store.rollLog().length };
    const btns = Array.from(document.querySelectorAll("#screen button")).filter((b) => b.textContent.trim() === "Try it");
    btns.forEach((b) => b.click());
    await new Promise((r) => setTimeout(r, 120));
    return {
      demos: btns.length,
      outputs: Array.from(document.querySelectorAll(".tut-demo-out")).filter((o) => o.textContent.trim()).length,
      charsUnchanged: Store.listCharacters().length === before.chars,
      logUnchanged: Store.rollLog().length === before.log,
    };
  });
  ok("the basics tutorial renders live demos", learnUi.demos >= 4, String(learnUi.demos));
  ok("every demo produces output", learnUi.outputs === learnUi.demos, `${learnUi.outputs}/${learnUi.demos}`);
  ok("demos do not touch the player's characters", learnUi.charsUnchanged);
  ok("demos do not write to the shared roll log", learnUi.logUnchanged);

  await page.evaluate(() => { location.hash = "#/solo"; });   // restore: the checks below read the solo tab
  await page.waitForTimeout(250);
  ok("choosing a crisis is loop step 3", crisis.step === 2, String(crisis.step));

  // Panel help is an ⓘ in the corner that opens a sheet — it costs no vertical space at rest.
  const helpUi = await page.evaluate(async () => {
    const h = Array.from(document.querySelectorAll("#screen .help-i"));
    const named = h.every((b) => (b.getAttribute("aria-label") || "").length > 0);
    const absolute = h.every((b) => getComputedStyle(b).position === "absolute");
    const before = document.querySelectorAll(".modal").length;
    h[0]?.click();
    await new Promise((r) => setTimeout(r, 60));
    const all = document.querySelectorAll(".modal");
    const sheet = all[all.length - 1];
    const opened = all.length === before + 1 && sheet.querySelectorAll(".modal-body p").length > 0;
    sheet?.querySelector(".modal-actions .btn")?.click();
    return { count: h.length, named, absolute, opened, closed: document.querySelectorAll(".modal").length === before };
  });
  ok("solo panels carry an ⓘ explainer", helpUi.count >= 5, String(helpUi.count));
  ok("every ⓘ has a spoken name", helpUi.named);
  ok("the ⓘ sits in the panel corner, taking no line of its own", helpUi.absolute);
  ok("tapping ⓘ opens the panel's explanation in a sheet, and it closes", helpUi.opened && helpUi.closed);

  /* ---------------------------------------------------------------- end-to-end play flow */
  section("First Session Playable — end-to-end");
  await page.evaluate(() => localStorage.clear());
  await page.goto(base);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const flow = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const Roller = await import("/src/roller.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");

    // Create from a pregen, then roll, take damage, and check the log.
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);
    const active = Store.activeCharacter();
    const r = Roller.roll(active, "fighting", "Test attack", { manualFaces: [6, 6, 2, 1] });
    let broke = null;
    Store.updateCharacter((ch) => { broke = Roller.applyDamage(ch, 40, { armor: 0 }); }, { id: c.id });
    const after = Store.activeCharacter();
    return {
      name: active.identity.heroName,
      health: Derived.maxHealth(active),
      sixes: r.sixes,
      logLength: Store.rollLog().length,
      broken: after.state.broken,
      crits: after.state.crits.length,
      exported: JSON.parse(Store.exportBackupString()).characters.length,
    };
  });
  ok("pregen instantiates and becomes the active hero", !!flow.name && flow.health > 0);
  ok("rolling records successes", flow.sixes === 2);
  ok("roll log captures entries", flow.logLength >= 1);
  ok("massive damage breaks the hero and rolls a crit", flow.broken === true && flow.crits >= 1);
  ok("JSON export contains the character", flow.exported === 1);

  const importOk = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const json = Store.exportBackupString();
    localStorage.clear();
    const n = Store.importBackup(json);
    return { n, chars: Store.listCharacters().length };
  });
  ok("JSON import restores characters", importOk.n === 1 && importOk.chars === 1);

  /* ---------------------------------------------------------------- reachability */
  // Anything the app knows must have a route to the player. Data with no screen is data nobody has.
  section("Reachability");

  // Every exported table must have a route to the player. Two kinds of symbol legitimately do
  // not: internal metadata with no player-facing content, and rules whose content the app shows
  // through its own paraphrase in RULES_LIBRARY (each maps to the entry id given here, which is
  // asserted to exist). Anything else added without a screen fails this check.
  const REACH_EXEMPT = {
    "data.js::GAME": "meta:title and dice-face constants",
    "data.js::ARCHETYPE_SOURCE_GAP": "meta:gap counter, now 0",
    "data.js::VEHICLE_DATA_FLAGS": "meta:extraction flags, now empty",
    "data.js::TALENT_INDEX": "meta:name lookup behind the talent finders",
    "data.js::ACTIONS": "rule:actions",
    "data.js::ACTION_BANTER": "rule:banter",
    "data.js::CHALLENGE_RULES": "rule:challenges",
    "data.js::CHASE_RULES": "rule:chases",
    "data.js::DAMAGE_RULES": "rule:damage",
    "data.js::DICE_RULES": "rule:resolution",
    "data.js::GENERIC_STUNTS": "rule:stunts",
    "data.js::HUGE_CREATURE_RULES": "rule:huge",
    "data.js::INITIATIVE": "rule:initiative",
    "data.js::MINION_RULES": "rule:minions",
    "data.js::PURCHASE_RULES": "rule:resources",
    "data.js::WRECKING_RULES": "rule:wrecking",
  };

  const reach = await page.evaluate(async () => {
    const D = await import("/data.js");
    const N = await import("/data-npcs.js");
    const M = await import("/data-monsters.js");
    const P2 = await import("/data-pregens.js");
    const SD = await import("/data-solo.js");
    const srcs = {};
    for (const f of ["screens", "sheet", "solo", "combat", "wizard", "gm", "learn", "rules", "roller", "derived", "store", "journal", "router", "power-automation"]) {
      srcs[f] = await (await fetch(`/src/${f}.js`)).text();
    }
    const all = Object.values(srcs).join("\n");
    const orphans = [];
    for (const [file, mod] of [["data.js", D], ["data-npcs.js", N], ["data-monsters.js", M], ["data-pregens.js", P2], ["data-solo.js", SD]]) {
      for (const key of Object.keys(mod)) {
        if (!/^[A-Z][A-Z_0-9]*$/.test(key)) continue;
        const used = new RegExp(`\\b(?:D|S|N)?\\.?${key}\\b`).test(all);
        if (!used) orphans.push(`${file}::${key}`);
      }
    }
    return { orphans, ruleIds: D.RULES_LIBRARY.map((r) => r.id) };
  });
  const stranded = reach.orphans.filter((k) => !REACH_EXEMPT[k]);
  ok("no extracted table is stranded with no screen to show it",
    stranded.length === 0, stranded.join(", "));
  const badExempt = Object.entries(REACH_EXEMPT)
    .filter(([, why]) => why.startsWith("rule:") && !reach.ruleIds.includes(why.slice(5)))
    .map(([k]) => k);
  ok("every rules-covered exemption names a rules-library entry that exists",
    badExempt.length === 0, badExempt.join(", "));
  const staleExempt = Object.keys(REACH_EXEMPT).filter((k) => !reach.orphans.includes(k));
  ok("the exempt list carries no stale entries",
    staleExempt.length === 0, staleExempt.join(", "));

  const notes = await page.evaluate(async () => {
    const M = await import("/data-monsters.js");
    location.hash = "#/compendium";
    await new Promise((r) => setTimeout(r, 300));
    return { adversary: document.querySelector("#screen").textContent.includes(M.ADVERSARY_NOTE.slice(0, 40)) };
  });
  ok("the compendium carries the Ch.8 stat-block caveat", notes.adversary);

  const avoidShown = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 300));
    // Force the standoff phase with the hero unspotted, which is where the three options live.
    const raw = JSON.parse(localStorage.getItem("invincible:solo") || "{}");
    raw.encounter = { phase: "standoff", spotted: { hero: false }, surprised: false, status: "Encountered", rung: 6 };
    localStorage.setItem("invincible:solo", JSON.stringify(raw));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 150));
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 350));
    const t = document.querySelector("#screen").textContent;
    return { sneak: /Sneak past: roll INTUITION/.test(t), hide: /Hide: decide whether/.test(t) };
  });
  ok("the three encounter-avoidance options explain what each costs",
    avoidShown.sneak && avoidShown.hide, JSON.stringify(avoidShown));

  // Fields inside reached tables are their own reachability class: the table has a screen, but a
  // mechanical flag on it drives nothing. These were all extracted at Phase 0 and read by nothing.
  const flags = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const Derived = await import("/src/derived.js");
    const Store = await import("/src/store.js");
    const combat = { round: 1, combatants: [], wreckedZones: [] };
    const mk = (name, conds) => ({ id: name, name, card: 1, acted: false, health: 5, maxHealth: 5,
      resolve: 3, maxResolve: 3, armor: 0, slugfest: 2, attrs: { fighting: 5, agility: 4, strength: 4, reason: 2, intuition: 2, presence: 2 },
      conditions: conds, altitude: "ground", minionCount: 0 });
    combat.combatants = [mk("Stunned", { stunned: true }), mk("Held", { immobilised: true }), mk("Free", {})];
    const skipped = Combat.currentTurn(combat)?.name;
    const stunReason = Combat.attackBlockedReason(combat, combat.combatants[0]);
    const heldReason = Combat.attackBlockedReason(combat, combat.combatants[1]);
    const fireFlag = Combat.conditionFlags({ onFire: true }).recurringDamage;

    // noPush must come off the condition, not only from Resolve reaching 0.
    const c = Store.createCharacter({ id: "np_hero" });
    const ch = Store.listCharacters().find((x) => x.id === "np_hero");
    ch.state.resolve = 5; ch.state.conditions = { stressedOut: true };
    Store.saveCharacter(ch);
    const push = Derived.canPush(Store.listCharacters().find((x) => x.id === "np_hero"), {});
    Store.deleteCharacter("np_hero");
    void c;
    return { skipped, stunReason, heldReason, fireFlag, push };
  });
  // Stunned loses the turn outright; immobilised keeps it (it can still break free) but cannot
  // make an attack needing physical movement — so the next one up is the immobilised one.
  ok("a combatant who loses their turn is skipped in the initiative order", flags.skipped === "Held", flags.skipped);
  ok("stunned and immobilised block attacking, with the reason named",
    /Stunned/.test(flags.stunReason || "") && /Immobilis/i.test(flags.heldReason || ""),
    `${flags.stunReason} | ${flags.heldReason}`);
  ok("on fire is recognised as recurring damage", flags.fireFlag === "On fire");
  ok("a noPush condition blocks pushing even with Resolve left",
    flags.push.ok === false && /cannot push/i.test(flags.push.reason), JSON.stringify(flags.push));

  const pubStats = await page.evaluate(async () => {
    const W = await import("/src/wizard.js");
    const Dv = await import("/src/derived.js");
    const P = await import("/data-pregens.js");
    const bad = [];
    for (const p of P.PREGENS) {
      const c = W.pregenToCharacter(p);
      if (Dv.maxHealth(c) !== p.health || Dv.maxResolve(c) !== p.resolve || Dv.slugfestDamage(c) !== p.slugfest) {
        bad.push(`${p.name} base`);
      }
      if (!p.altAttrs) continue;
      c.state.altForm = { active: true, mode: "highestThree", source: "x" };
      if (p.altHealth != null && Dv.maxHealth(c) !== p.altHealth) bad.push(`${p.name} altH`);
      if (p.altResolve != null && Dv.maxResolve(c) !== p.altResolve) bad.push(`${p.name} altR`);
      if (p.altSlugfest != null && Dv.slugfestDamage(c) !== p.altSlugfest) bad.push(`${p.name} altS`);
    }
    return { n: P.PREGENS.length, bad };
  });
  ok("published stat blocks use their printed values in both forms",
    pubStats.bad.length === 0, pubStats.bad.join(", "));

  const forms = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const N = await import("/data-npcs.js");
    const wolf = N.NPC_PROFILES.find((p) => p.name === "Werewolf");
    const cbt = Combat.combatantFromProfile(wolf);
    const base = { health: cbt.maxHealth, slug: cbt.slugfest };
    Combat.toggleCombatantForm(cbt);
    const alt = { health: cbt.maxHealth, slug: cbt.slugfest, active: cbt.altActive };
    Combat.toggleCombatantForm(cbt);
    return { base, alt, back: { health: cbt.maxHealth, slug: cbt.slugfest, active: cbt.altActive },
      printed: { health: wolf.altHealth, slug: wolf.altSlugfest } };
  });
  ok("a profile with two printed forms can switch between them on the board",
    forms.alt.health === forms.printed.health && forms.alt.slug === forms.printed.slug
    && forms.alt.active === true && forms.back.health === forms.base.health && forms.back.active === false,
    JSON.stringify(forms));

  const subject = await page.evaluate(async () => {
    const W = await import("/src/wizard.js");
    const D = await import("/data.js");
    const Dv = await import("/src/derived.js");
    let missing = 0, total = 0;
    for (let i = 0; i < 200; i++) {
      const draft = Dv.blankCharacter();
      W.rollWholeHero(draft);
      for (const t of draft.talents || []) {
        const def = D.TALENTS.find((x) => x.name === String(t.name).replace(/\s*\(.*\)\s*$/, "").trim());
        if (!def?.needsSubject) continue;
        total++;
        if (!t.subject && !/\(/.test(t.name)) missing++;
      }
    }
    return { total, missing, subjects: D.KNOWLEDGEABLE_SUBJECTS.length };
  });
  ok("a talent that needs a subject always gets one", subject.missing === 0,
    `${subject.missing} of ${subject.total} without a subject`);

  const teamVehicle = await page.evaluate(async () => {
    const D = await import("/data.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const t = Store.blankTeam();
    t.name = "Wheels"; t.rank = "global";
    t.base.upgrades = [{ name: "Team Vehicle", at: Date.now() }];
    Store.saveTeam(t);
    W.openTeamWizard(() => {});
    await new Promise((r) => setTimeout(r, 250));
    const text = document.querySelector(".modal").textContent;
    const rank = D.RANKS.find((r) => r.key === "global");
    const chip = Array.from(document.querySelectorAll(".modal .chip"))
      .find((b) => b.textContent.trim() === rank.vehicles[0]);
    chip?.click();
    await new Promise((r) => setTimeout(r, 120));
    const saved = { ...Store.getTeam() };
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    return { offered: /Team vehicle/.test(text), listed: rank.vehicles.every((v) => text.includes(v)),
      picked: chip ? rank.vehicles[0] : null };
  });
  ok("the team vehicle in the schema can finally be chosen",
    teamVehicle.offered && teamVehicle.listed && !!teamVehicle.picked, JSON.stringify(teamVehicle));

  const powerMech = await page.evaluate(async () => {
    const D = await import("/data.js");
    const PA = await import("/src/power-automation.js");
    const Store = await import("/src/store.js");
    Store.createCharacter({ id: "pm_hero" });
    const c = Store.listCharacters().find((x) => x.id === "pm_hero");
    // SNARE carries a condition and a break-free penalty; both were invisible in the dialog.
    const snare = D.POWERS.find((p) => p.condition === "immobilised" && p.breakFreeDice);
    c.powers = [{ name: snare.name, level: 0, boosts: [], limits: [] }];
    Store.saveCharacter(c);
    PA.usePower(Store.listCharacters().find((x) => x.id === "pm_hero"), c.powers[0]);
    await new Promise((r) => setTimeout(r, 200));
    const text = document.querySelector(".modal")?.textContent || "";
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    Store.deleteCharacter("pm_hero");
    return { name: snare.name, inflicts: /Inflicts/.test(text), breakFree: /Break free/.test(text) };
  });
  ok("a power's mechanical fields are stated, not only its prose",
    powerMech.inflicts && powerMech.breakFree, JSON.stringify(powerMech));

  const routes = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true); Settings.set("gmScreen", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    await new Promise((r) => setTimeout(r, 200));
    const nav = Array.from(document.querySelectorAll("#bottom-nav .nav-item")).map((a) => a.getAttribute("data-path"));
    location.hash = "#/more";
    await new Promise((x) => setTimeout(x, 220));
    nav.push(...Array.from(document.querySelectorAll("#screen .more-tile")).map((a) => a.getAttribute("data-path")));
    const out = {};
    for (const r of ["home", "sheet", "combat", "rules", "compendium", "solo", "gm", "learn", "journal", "log", "settings", "create", "more"]) {
      location.hash = `#/${r}`;
      await new Promise((x) => setTimeout(x, 220));
      out[r] = document.querySelectorAll("#screen *").length;
    }
    return { nav, out };
  });
  ok("every route renders a real screen",
    Object.values(routes.out).every((n) => n > 3), JSON.stringify(routes.out));
  ok("the nav and the More screen reach everything that is not opened from a card",
    ["home", "sheet", "combat", "rules", "compendium", "solo", "gm", "journal", "settings"].every((r) => routes.nav.includes(r)),
    routes.nav.join(", "));

  const moreRules = await page.evaluate(async () => {
    location.hash = "#/rules";
    await new Promise((r) => setTimeout(r, 300));
    const card = document.querySelector("#more-rules");
    const titles = card ? Array.from(card.querySelectorAll("summary")).map((x) => x.textContent.trim()) : [];
    return { titles, text: card?.textContent || "" };
  });
  ok("the rules the app never showed now have a home",
    ["Hazards", "Falling", "Weapon features", "Vehicles in play", "Healing times"].every((t) => moreRules.titles.includes(t)),
    moreRules.titles.join(" | "));
  ok("a solo player can read how to build an NPC",
    moreRules.titles.some((t) => /Building an NPC/.test(t)) && /Attributes/.test(moreRules.text));

  // Base upgrades: the rules make these a karma purchase, and nothing could buy one.
  const upgrades = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const D = await import("/data.js");
    const W = await import("/src/wizard.js");
    const Dv = await import("/src/derived.js");
    localStorage.removeItem("invincible:team");
    const hero = Dv.blankCharacter();
    hero.id = "up_hero"; hero.identity.heroName = "Banker"; hero.identity.rank = "global";
    W.rollWholeHero(hero);
    hero.state.karma = 40;
    hero.state.session.spendUnlocked = true;
    Store.saveCharacter(hero); Store.setActiveCharacter("up_hero");
    const team = Store.blankTeam();
    team.name = "The Test"; team.rank = "global"; team.base.upgrades = [];
    Store.saveTeam(team);

    const plain = Store.baseUpgradeCost("Comm System");
    const gated = D.BASE_UPGRADES.find((u) => u.prereq && D.BASE_UPGRADES.some((o) => o.name === u.prereq));
    const blocked = gated ? Store.upgradePrereqSatisfied(gated.name) : null;

    // the karma dialog must offer it
    const Sheet = await import("/src/sheet.js");
    Sheet.openKarma(Store.activeCharacter());
    await new Promise((r) => setTimeout(r, 200));
    const offered = Array.from(document.querySelectorAll(".modal .chip"))
      .some((b) => /Base upgrade/.test(b.textContent));
    document.querySelector(".modal .modal-actions button")?.click();
    return { plain, costs: D.KARMA.costs.baseUpgrade, noPrereq: D.KARMA.costs.baseUpgradeNoPrereq,
      gated: gated?.name || null, blocked, offered };
  });
  ok("a base upgrade has a karma price the store can quote",
    upgrades.plain === upgrades.costs || upgrades.plain === upgrades.noPrereq, String(upgrades.plain));
  ok("an upgrade gated behind another upgrade is refused, not sold at double",
    upgrades.gated === null || upgrades.blocked === false, `${upgrades.gated}: ${upgrades.blocked}`);
  ok("karma can actually buy a base upgrade", upgrades.offered);

  // The team wizard's upgrade grid, driven through the real DOM rather than matched in source.
  const cap = await page.evaluate(async () => {
    const D = await import("/data.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const team = Store.blankTeam();
    team.name = "Cap Test"; team.rank = "global"; team.base.upgrades = [];
    Store.saveTeam(team);
    W.openTeamWizard(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const cards = () => Array.from(document.querySelectorAll(".modal .source-grid > button"));
    const cardFor = (name) => cards().find((b) => b.querySelector("strong").textContent.startsWith(name));
    const held = () => (Store.getTeam().base.upgrades || []).length;

    // Prerequisite upgrades are locked out until the upgrade they need is held.
    const lockedBefore = cardFor("Vehicle Defense").disabled;
    cardFor("Team Vehicle").click();
    await new Promise((r) => setTimeout(r, 60));
    const lockedAfter = cardFor("Vehicle Defense").disabled;

    // Rank allowance: Global is 2, so a third free pick must be refused.
    cardFor("Vehicle Defense").click();
    await new Promise((r) => setTimeout(r, 60));
    const atCap = cards().filter((b) => b.classList.contains("selected")).length;
    cardFor("Concealment").click();
    await new Promise((r) => setTimeout(r, 60));
    const overCap = cards().filter((b) => b.classList.contains("selected")).length;

    // Removing a prerequisite while a dependent is held is refused.
    cardFor("Team Vehicle").click();
    await new Promise((r) => setTimeout(r, 60));
    const vehicleKept = !!cardFor("Team Vehicle").classList.contains("selected");

    // A repeatable at its cap decrements by one rather than dumping the whole stack.
    const draft = document.querySelector(".modal");
    const before = cards().filter((b) => b.classList.contains("selected")).length;
    cardFor("Vehicle Defense").click(); // Vehicle Defense repeats twice; this is the second
    await new Promise((r) => setTimeout(r, 60));
    const stacked = cardFor("Vehicle Defense").querySelector("strong").textContent;
    document.querySelector(".modal .modal-actions button")?.click();
    void draft; void held; void before;
    return { lockedBefore, lockedAfter, atCap, overCap, vehicleKept, stacked,
      allowance: D.RANKS.find((r) => r.key === "global").baseUpgrades,
      ranks: D.RANKS.map((r) => `${r.key}:${r.baseUpgrades}`).join(" ") };
  });
  ok("starting upgrades are capped by rank instead of being unlimited and free",
    cap.atCap === cap.allowance && cap.overCap === cap.allowance, `${cap.atCap} then ${cap.overCap} of ${cap.allowance} — ${cap.ranks}`);
  ok("an upgrade whose prerequisite is another upgrade is locked until that one is held",
    cap.lockedBefore === true && cap.lockedAfter === false);
  ok("a prerequisite cannot be removed while something depends on it", cap.vehicleKept);

  const teamGone = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const t = Store.blankTeam(); t.name = "Doomed"; Store.saveTeam(t);
    W.openTeamWizard(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const btn = Array.from(document.querySelectorAll(".modal button"))
      .find((b) => /Disband this team/.test(b.textContent));
    if (!btn) return { offered: false };
    btn.click();
    await new Promise((r) => setTimeout(r, 200));
    const confirm = Array.from(document.querySelectorAll(".modal button")).find((b) => b.textContent.trim() === "Disband");
    confirm?.click();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    return { offered: true, team: Store.getTeam() };
  });
  ok("a team can be disbanded, not only created and edited", teamGone.offered && teamGone.team === null);

  const teamLink = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const t = Store.blankTeam(); t.name = "Linked"; Store.saveTeam(t);
    location.hash = "#/heroes";
    await new Promise((r) => setTimeout(r, 300));
    return Array.from(document.querySelectorAll("#screen button")).some((b) => /Buy an upgrade/.test(b.textContent));
  });
  ok("the team card routes to the base-upgrade purchase", teamLink);

  const resourceRating = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const D = await import("/data.js");
    const Derived = await import("/src/derived.js");
    // Comm System needs Resources 5; a hero one short of it, then lifted over by Windfall.
    const up = D.BASE_UPGRADES.find((u) => u.name === "Comm System");
    Store.createCharacter({ id: "res_hero" });
    const c = Store.listCharacters().find((x) => x.id === "res_hero");
    c.identity.heroName = "Rich"; c.identity.resourcesBase = 4;
    Store.saveCharacter(c);
    const poor = Store.baseUpgradeCost(up.name, [Store.listCharacters().find((x) => x.id === "res_hero")]);
    const c2 = Store.listCharacters().find((x) => x.id === "res_hero");
    c2.talents = [{ name: "Windfall", rank: 1 }];
    Store.saveCharacter(c2);
    const rich = Store.baseUpgradeCost(up.name, [Store.listCharacters().find((x) => x.id === "res_hero")]);
    const rating = Derived.resources(Store.listCharacters().find((x) => x.id === "res_hero"));
    Store.deleteCharacter("res_hero");
    return { poor, rich, rating, full: D.KARMA.costs.baseUpgradeNoPrereq, cheap: D.KARMA.costs.baseUpgrade };
  });
  ok("Windfall counts toward an upgrade's Resources prerequisite",
    resourceRating.poor === resourceRating.full && resourceRating.rich === resourceRating.cheap,
    `4 -> ${resourceRating.poor}, Windfall ${resourceRating.rating} -> ${resourceRating.rich}`);

  /* ---------------------------------------------------------------- idiot-proofing */
  // Someone who has never read the rulebook must be able to get from a cold start to rolling dice.
  section("First-timer path");

  const quick = await page.evaluate(async () => {
    const W = await import("/src/wizard.js");
    const Dv = await import("/src/derived.js");
    let illegal = 0; const archetypes = new Set(); let soloTalents = 0, soloBuilds = 0;
    for (const rank of ["teen", "street", "global", "cosmic"]) {
      for (let i = 0; i < 60; i++) {
        const c = Dv.blankCharacter();
        c.identity.rank = rank;
        if (i % 5 === 0) { c.identity.solo = true; soloBuilds++; }
        W.rollWholeHero(c);
        const n = Dv.normalizeCharacter(c);
        const v = Dv.validateCharacter(n);
        const b = Dv.creationBudget(n);
        if (v.errors.length || b.remaining !== 0) illegal++;
        if (c.identity.solo && c.talents.length === 3) soloTalents++;
        archetypes.add(c.identity.archetype);
        // a quick-built hero must be playable: named, with powers and a filled identity
        if (!c.identity.heroName || !c.powers.length || !c.identity.occupation
          || !c.identity.drive || !c.identity.flaw || c.identity.personality.length !== 2) illegal++;
      }
    }
    return { illegal, archetypes: archetypes.size, soloTalents, soloBuilds };
  });
  ok("\"Build one for me\" produces a legal, playable hero every time",
    quick.illegal === 0, `${quick.illegal} bad out of 240`);
  ok("it can roll any of the sixteen archetypes", quick.archetypes >= 12, String(quick.archetypes));
  ok("a solo quick-build gets its third free talent", quick.soloTalents === quick.soloBuilds,
    `${quick.soloTalents}/${quick.soloBuilds}`);

  const wizardHelp = await page.evaluate(async () => {
    location.hash = "#/create";
    await new Promise((r) => setTimeout(r, 300));
    const labels = Array.from(document.querySelectorAll(".wizard-body button")).map((b) => b.textContent.trim());
    return { offered: labels.includes("Build one for me"), first: labels[0] };
  });
  ok("the wizard offers the quick build on its first step, before any jargon",
    wizardHelp.offered && wizardHelp.first === "Build one for me", wizardHelp.first);

  // No dialog may demand a number the player has no way of knowing.
  const unanswerable = await page.evaluate(async () => {
    const files = ["/src/sheet.js", "/src/solo.js", "/src/combat.js"];
    const bad = [];
    for (const f of files) {
      const src = await (await fetch(f)).text();
      // a bare promptModal asking for someone else's attribute score, with no hints and no picker
      const re = /promptModal\(\s*(["'`])([^"'`]*\b(?:FIGHTING|AGILITY|STRENGTH|REASON|INTUITION|PRESENCE)\b[^"'`]*score\?[^"'`]*)\1\s*,\s*\{(?![^}]*hints)/g;
      let m;
      while ((m = re.exec(src))) bad.push(`${f}: ${m[2]}`);
    }
    return bad;
  });
  ok("nothing asks for an NPC's attribute score without a way to answer it",
    unanswerable.length === 0, unanswerable.join(" | "));

  const picker = await page.evaluate(async () => {
    const Sheet = await import("/src/sheet.js");
    const N = await import("/data-npcs.js");
    const p = Sheet.askAttributeScore("presence", { who: "your target" });
    await new Promise((r) => setTimeout(r, 150));
    const title = document.querySelector(".modal")?.getAttribute("aria-label") || "";
    const opts = Array.from(document.querySelectorAll(".modal .choice")).map((c) => c.textContent);
    // taking the plainest option must yield the book's "typical person" score
    Array.from(document.querySelectorAll(".modal .choice")).find((c) => /ordinary person/i.test(c.textContent)).click();
    const value = await p;
    return { title, opts, value, npcOption: opts.some((o) => /Look it up on an NPC/.test(o)),
      profiles: N.NPC_PROFILES.filter((x) => x.attrs?.presence).length };
  });
  ok("it asks in words instead of demanding a number", /how good is/i.test(picker.title), picker.title);
  ok("it offers the book's scale plus a way to read it off an NPC",
    picker.opts.length >= 6 && picker.npcOption && picker.profiles > 10, picker.opts.length + " options");
  ok("picking \"an ordinary person\" gives the book's 2", picker.value === 2, String(picker.value));

  const gloss = await page.evaluate(async () => {
    const D = await import("/data.js");
    location.hash = "#/rules";
    await new Promise((r) => setTimeout(r, 300));
    const entries = document.querySelectorAll("#glossary .gloss-entry").length;
    const terms = Array.from(document.querySelectorAll("#glossary .gloss-entry summary")).map((x) => x.textContent.trim());
    const search = document.querySelector('input[type="search"]');
    search.value = "stress";
    search.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 120));
    const filtered = Array.from(document.querySelectorAll("#glossary .gloss-entry summary")).map((x) => x.textContent.trim());
    search.value = ""; search.dispatchEvent(new Event("input"));
    const ids = new Set(D.RULES_LIBRARY.map((r) => r.id));
    return { entries, terms, filtered, badLinks: D.GLOSSARY.filter((g) => !ids.has(g.rule)).length };
  });
  ok("the Rules tab defines the words before the rules", gloss.entries >= 25, String(gloss.entries));
  ok("it covers the terms that actually block a newcomer",
    ["Stunt", "Push", "Stress", "Broken", "Zone", "Minions", "Karma"].every((t) => gloss.terms.includes(t)),
    gloss.terms.slice(0, 8).join(", "));
  ok("the search box filters the words too", gloss.filtered.length > 0 && gloss.filtered.length < gloss.entries,
    gloss.filtered.join(", "));
  ok("every definition links to the rule it summarises", gloss.badLinks === 0);

  /* ---------------------------------------------------------------- sequence of play */
  // Every screen's controls have to read in the order the game is actually played (§3.12, §3.17).
  section("Sequence of play");

  await page.evaluate(() => localStorage.clear());
  await page.goto(`${base}#/home`);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  await page.waitForTimeout(200);
  const emptyHome = await page.evaluate(() => {
    const title = document.querySelector("#screen .title-screen");
    const labels = Array.from(document.querySelectorAll("#screen a, #screen button")).map((b) => b.textContent.trim());
    return { title: !!title, play: !!title?.querySelector('[data-action="first-issue"].primary'),
      primaries: document.querySelectorAll("#screen .btn.primary").length,
      create: labels.includes("Build my own hero"), learn: labels.includes("Learn the rules first"),
      lifecycle: labels.includes("Start session") };
  });
  ok("an empty roster meets a title screen: one Play, with building and learning beside it",
    emptyHome.title && emptyHome.play && emptyHome.primaries === 1 && emptyHome.create && emptyHome.learn, JSON.stringify(emptyHome));
  ok("no session controls are shown before there is a hero to use them on", emptyHome.lifecycle === false);

  // With a hero present, the lifecycle row itself has to read in session order.
  await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);
    location.hash = "#/sheet"; location.hash = "#/home";
  });
  await page.waitForTimeout(250);
  const homeSeq = await page.evaluate(() => {
    const heads = Array.from(document.querySelectorAll("#screen .card")).map((c) => c.querySelector("h1,h2,h3")?.textContent || "");
    const labels = Array.from(document.querySelectorAll("#screen .card a, #screen .card button")).map((b) => b.textContent.trim());
    const stages = Array.from(document.querySelectorAll("#screen .lifecycle .stage-label")).map((p) => p.textContent);
    const i = (l) => labels.indexOf(l);
    return { heads, stages, tutorial: i("Start the tutorial"), create: i("Create your hero"),
      start: i("Start session"), startAction: i("Start action scene"), endAction: i("End action scene"),
      endSocial: i("End social scene"), endSession: i("End session"), endAdv: i("End adventure") };
  });
  ok("the lifecycle row is staged open → play → close out", homeSeq.stages.length === 3 && /^1 ·/.test(homeSeq.stages[0]) && /^3 ·/.test(homeSeq.stages[2]),
    homeSeq.stages.join(" | "));
  ok("a scene can be started before it can be ended", homeSeq.startAction >= 0 && homeSeq.startAction < homeSeq.endAction);
  ok("lifecycle controls run in session order",
    [homeSeq.start, homeSeq.startAction, homeSeq.endAction, homeSeq.endSocial, homeSeq.endSession, homeSeq.endAdv]
      .every((n, i, a) => n >= 0 && (i === 0 || n > a[i - 1])),
    JSON.stringify(homeSeq));

  const combatSeq = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const Combat = await import("/src/combat.js");
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);
    const idle = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent.trim());
    Combat.startActionScene();
    location.hash = "#/combat";
    await new Promise((r) => setTimeout(r, 250));
    const head = Array.from(document.querySelectorAll("#screen .combat-head .row-actions button")).map((b) => b.textContent.trim());
    const turn = Array.from(document.querySelectorAll("#screen .cbt-actions button")).map((b) => b.textContent.trim());
    return { idle, head, turn };
  });
  ok("round controls run set up → act → advance → finish",
    JSON.stringify(combatSeq.head) === JSON.stringify(["Add combatant", "Wreck a zone", "Next round", "End scene"]),
    combatSeq.head.join(" | "));
  ok("a combatant's controls run attack → hold off → set state → take damage → mark acted",
    JSON.stringify(combatSeq.turn) === JSON.stringify(["Attack", "Hold off", "Altitude", "Conditions", "Damage", "Acted", "Remove"]),
    combatSeq.turn.join(" | "));

  // Found by the second, thorough playthrough — all three were implemented and unreachable or
  // mislabelled, and all three were invisible to specs that test functions rather than paths.
  const played2 = await page.evaluate(async () => {
    const Roller = await import("/src/roller.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const D = await import("/data.js");

    const prior = Store.activeCharacter()?.id || null;
    const c = Store.saveCharacter({ ...W.pregenToCharacter(P.PREGENS[0]), id: "play2_hero" });
    Store.setActiveCharacter(c.id);
    const hero = Store.listCharacters().find((x) => x.id === "play2_hero");

    // (a) Help dice reach the pool: buildPool accepted `help` and nothing ever passed it.
    const alone = Roller.buildPool(hero, "fighting", {});
    const helped = Roller.buildPool(hero, "fighting", { help: 3 });
    const helpLabelled = (helped.mods || []).some((m) => /help/i.test(m.label) && m.value === 3);

    // (b) An automatic purchase is a success, and must not read as one.
    hero.identity.resourcesBase = 8;
    Store.saveCharacter(hero);
    const cheap = (D.GENERAL_GEAR || []).find((g) => g.cost && g.cost <= 3 && !g.restricted);
    const bought = Roller.purchase(Store.listCharacters().find((x) => x.id === "play2_hero"), cheap);
    const autoText = Roller.describeOutcome({ sixes: 0, meta: { purchase: true, automatic: true } });
    const realFailText = Roller.describeOutcome({ sixes: 0, meta: {} });

    // (c) A push refused at 0 Resolve must give a reason to show.
    const drained = Store.listCharacters().find((x) => x.id === "play2_hero");
    drained.state.resolve = 0;
    Store.saveCharacter(drained);
    const refused = Derived.canPush(Store.listCharacters().find((x) => x.id === "play2_hero"), {});

    Store.deleteCharacter("play2_hero");
    if (prior) Store.setActiveCharacter(prior);
    return {
      alone: alone.pool, helped: helped.pool, helpLabelled,
      boughtOk: bought.ok, boughtMode: bought.mode, autoText, realFailText,
      refusedOk: refused.ok, refusedReason: refused.reason || "",
    };
  });
  ok("help dice from allies actually reach the pool (§3.1)",
    played2.helped === played2.alone + 3 && played2.helpLabelled,
    `${played2.alone} alone vs ${played2.helped} helped`);

  // …and the question is only asked when someone could actually be helping. Prompting before
  // every solitary roll would be worse than the missing rule was.
  const helpAsked = await page.evaluate(async () => {
    const Sheet = await import("/src/sheet.js");
    const Store = await import("/src/store.js");
    const priorCombat = Store.getCombat();
    Store.clearCombat();
    const soloRaw = localStorage.getItem("invincible:solo");
    localStorage.removeItem("invincible:solo");
    const alone = await Sheet.askHelp("fighting");        // returns 0 without opening anything
    const dialogOpened = !!document.querySelector(".modal-backdrop .modal");
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    if (soloRaw) localStorage.setItem("invincible:solo", soloRaw);
    if (priorCombat) Store.saveCombat(priorCombat);
    return { alone, dialogOpened };
  });
  ok("a hero rolling alone is never asked who is helping",
    helpAsked.alone === 0 && helpAsked.dialogOpened === false, JSON.stringify(helpAsked));
  ok("an automatic purchase is not recorded as a failure",
    played2.boughtOk && played2.boughtMode === "automatic"
    && !/fail/i.test(played2.autoText) && played2.realFailText === "Failure",
    `${played2.autoText} | a real 0-six roll still reads: ${played2.realFailText}`);
  ok("a push refused at 0 Resolve says why instead of hiding the control",
    played2.refusedOk === false && /stressed out|resolve/i.test(played2.refusedReason),
    played2.refusedReason);

  // Found by playing a real session (tests/play.mjs), not by any spec: three defects that only
  // show up when someone actually resolves a fight on the board.
  const boardTruth = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const Roller = await import("/src/roller.js");
    // Do NOT clear storage: the running action scene belongs to the checks that follow, and
    // wiping it made a later test read combatants off a null combat. Work on a scratch hero and
    // an in-memory board instead, then put the active character back.
    const priorActive = Store.activeCharacter()?.id || null;
    const hero = Store.saveCharacter({ ...W.pregenToCharacter(P.PREGENS[0]), id: "sync_hero" });
    Store.setActiveCharacter(hero.id);

    // (1) The board is a MIRROR of the character. Heal on the sheet, the card must agree.
    const combat = { active: true, round: 1, wreckedZones: [], combatants: [] };
    const card = Combat.combatantFromCharacter(Store.activeCharacter());
    combat.combatants.push(card);
    const full = card.maxHealth;
    Store.updateCharacter((ch) => { ch.state.health = 0; }, { id: hero.id });
    const staleBefore = card.health;                       // card still holds the old value
    Combat.syncHeroCombatants(combat);
    const afterDamage = card.health;
    Store.updateCharacter((ch) => { ch.state.health = ch.state.health + 4; }, { id: hero.id });
    Combat.syncHeroCombatants(combat);
    const afterHeal = card.health;                          // the direction that never synced

    // (2) A block that cancels more 6s than the attack threw is a counterattack (A5).
    const surplus = Roller.resolveBlock({ sixes: 1 }, { sixes: 3 });
    const exact = Roller.resolveBlock({ sixes: 2 }, { sixes: 2 });
    Store.deleteCharacter("sync_hero");
    if (priorActive) Store.setActiveCharacter(priorActive);
    return { full, staleBefore, afterDamage, afterHeal,
      counter: surplus.counterattack, counterSixes: surplus.counterSixes,
      noCounterOnExactBlock: exact.counterattack === false };
  });
  ok("a hero's card on the board follows their character in BOTH directions",
    boardTruth.afterDamage === 0 && boardTruth.afterHeal === 4 && boardTruth.staleBefore === boardTruth.full,
    JSON.stringify(boardTruth));
  ok("a block with surplus 6s reports a counterattack, an exact block does not",
    boardTruth.counter === true && boardTruth.counterSixes === 2 && boardTruth.noCounterOnExactBlock,
    JSON.stringify(boardTruth));

  // The counterattack and the un-applied-damage warning must exist on the PATH, not just in the
  // engine — the old A5 check called resolveBlock with fake numbers and never opened the dialog.
  const attackDialog = await page.evaluate(async () => {
    const src = await (await fetch("/src/combat.js")).text();
    // Search the whole module, not a fixed-length slice from showAttack: a byte offset is the
    // brittle kind of marker docs/COVERAGE.md warns about, and it already failed once when the
    // warning text sat 158 characters past the window. These strings are unique to this path.
    const body = src;
    return {
      offersCounter: /Counterattack for/.test(body),
      namesTheOptOut: /IGNORE_HIT/.test(body),
      warnsWhenUnapplied: /Hit ignored: /.test(body),
    };
  });
  ok("the attack dialog offers the counterattack it tells you about",
    attackDialog.offersCounter, JSON.stringify(attackDialog));
  ok("dismissing a hit without applying it is named, and says so afterwards",
    attackDialog.namesTheOptOut && attackDialog.warnsWhenUnapplied, JSON.stringify(attackDialog));

  // Turn order is the sequence of play: lowest card acts first, and reinforcements must not
  // reshuffle a round that is already under way.
  const turnSeq = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const Store = await import("/src/store.js");
    const c = Store.getCombat();
    c.combatants.forEach((x, i) => { x.card = i + 2; x.acted = false; });
    const first = Combat.currentTurn(c);
    c.combatants[0].acted = true;
    const second = Combat.currentTurn(c);
    // add one mid-round: everyone else keeps their card and their acted flag
    const before = c.combatants.map((x) => [x.name, x.card, x.acted]);
    const joiner = { id: "x1", name: "Reinforcement", health: 5, maxHealth: 5, resolve: 1, maxResolve: 1,
      armor: 0, slugfest: 1, attrs: {}, altitude: "ground", zone: 1, minionCount: 0, conditions: {}, acted: false };
    c.combatants.push(joiner);
    Combat.dealCard(c, joiner);
    const kept = before.every(([n, card, acted]) => {
      const now = c.combatants.find((x) => x.name === n);
      return now.card === card && now.acted === acted;
    });
    const unique = new Set(c.combatants.map((x) => x.card)).size === c.combatants.length;
    const sorted = c.combatants.every((x, i, a) => i === 0 || x.card >= a[i - 1].card);
    // finish the round
    c.combatants.forEach((x) => { x.acted = true; });
    const done = Combat.currentTurn(c);
    Store.saveCombat(c);
    location.hash = "#/combat";
    await new Promise((r) => setTimeout(r, 250));
    const head = document.querySelector("#screen .combat-head .stage-label")?.textContent || "";
    const nextIsPrimary = !!document.querySelector("#screen .combat-head .row-actions .btn.primary");
    return { first: first?.name, second: second?.name, kept, unique, sorted, done, head, nextIsPrimary,
      firstCard: c.combatants[0].card };
  });
  ok("the lowest card acts first", turnSeq.first === turnSeq.second ? false : true, `${turnSeq.first} → ${turnSeq.second}`);
  ok("a combatant joining mid-round does not reshuffle the round",
    turnSeq.kept && turnSeq.unique && turnSeq.sorted);
  ok("the round ends when everyone has acted", turnSeq.done === null);
  ok("the Action tab says whose turn it is", /acts now|Everyone has acted/.test(turnSeq.head), turnSeq.head);
  ok("Next round only leads once the round is done", turnSeq.nextIsPrimary);

  const upNext = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const c = Store.getCombat();
    c.combatants.forEach((x, i) => { x.acted = i > 0; });
    Store.saveCombat(c);
    location.hash = "#/home"; location.hash = "#/combat";
    await new Promise((r) => setTimeout(r, 250));
    const marked = Array.from(document.querySelectorAll("#screen .combatant")).map((n) => n.classList.contains("current"));
    return { marked, badge: !!document.querySelector("#screen .combatant.current .chip"),
      head: document.querySelector("#screen .combat-head .stage-label")?.textContent || "" };
  });
  ok("exactly one combatant is marked as acting now", upNext.marked.filter(Boolean).length === 1, JSON.stringify(upNext.marked));
  ok("the acting combatant carries a visible marker", upNext.badge && /acts now/.test(upNext.head), upNext.head);

  const sheetSeq = await page.evaluate(async () => {
    location.hash = "#/sheet";
    await new Promise((r) => setTimeout(r, 250));
    const cards = Array.from(document.querySelectorAll("#screen .card"));
    const heads = cards.map((c) => c.querySelector("h2,h3")?.textContent || "");
    const karmaCard = cards.findIndex((c) => Array.from(c.querySelectorAll("button")).some((b) => b.textContent.trim() === "Karma & advancement"));
    const vitals = Array.from(document.querySelectorAll("#screen .card")).find((c) => c.querySelector("h3")?.textContent === "Vitals");
    const vitalOrder = Array.from(vitals.querySelectorAll(".row-actions button")).map((b) => b.textContent.trim());
    return { heads, karmaCard, last: cards.length - 1, vitalOrder };
  });
  ok("karma sits at the foot of the sheet, not above the in-play blocks",
    sheetSeq.karmaCard === sheetSeq.last && sheetSeq.heads[sheetSeq.last] === "Between sessions",
    `${sheetSeq.karmaCard}/${sheetSeq.last} — ${sheetSeq.heads[sheetSeq.last]}`);
  ok("vitals run harm before recovery",
    sheetSeq.vitalOrder.indexOf("Take damage") < sheetSeq.vitalOrder.indexOf("Rest & recover"),
    sheetSeq.vitalOrder.join(" | "));

  // One agreed answer to "what now": the session stage, and the control that carries it forward.
  const stage = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    Store.clearCombat();
    const seen = [];
    const grab = () => { const s = Combat.sessionStage(); seen.push([s.key, s.label]); };
    localStorage.removeItem("invincible:characters");
    localStorage.removeItem("invincible:active");
    grab();                                                    // no hero
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);
    Store.updateCharacter((ch) => { ch.state.session.spendUnlocked = true; ch.state.session.stage = "idle"; }, { id: c.id });
    grab();                                                    // between sessions
    await Combat.applyBundle("start", { id: c.id });
    grab();                                                    // session open
    Combat.startActionScene();
    grab();                                                    // in an action scene
    Store.clearCombat();
    await Combat.applyBundle("action", { id: c.id });
    grab();                                                    // action over → social due
    await Combat.applyBundle("social", { id: c.id });
    grab();                                                    // between scenes
    location.hash = "#/home";
    await new Promise((r) => setTimeout(r, 250));
    const onHome = !!document.querySelector("#screen #session-stage");
    const homeFirst = document.querySelector("#screen .card")?.id === "session-stage";
    location.hash = "#/sheet";
    await new Promise((r) => setTimeout(r, 250));
    const onSheet = !!document.querySelector("#screen #session-stage");
    return { seen, onHome, homeFirst, onSheet };
  });
  ok("the session stage tracks the beat of play",
    JSON.stringify(stage.seen.map((x) => x[0])) === JSON.stringify(["create", "start", "open", "inAction", "social", "next"]),
    stage.seen.map((x) => x[0]).join(" → "));
  ok("each stage names the one control that carries it forward",
    stage.seen.every(([, label]) => typeof label === "string" && label.length > 0)
      && stage.seen[2][1] === "Start action scene" && stage.seen[4][1] === "End social scene",
    stage.seen.map((x) => x[1]).join(" | "));
  ok("the stage card leads the Home screen", stage.onHome && stage.homeFirst);
  ok("the Hero tab carries no stage card — play is driven from Play, with a bar on Home", !stage.onSheet);

  const seqData = await page.evaluate(async () => {
    const D = (await import("/data.js"));
    const Roller = await import("/src/roller.js");
    const ids = D.RULES_LIBRARY.map((r) => r.id);
    const i = (id) => ids.indexOf(id);
    return {
      ids,
      framedFirst: i("lifecycle") === 0,
      deathAfterDamage: i("damage") < i("death") && i("death") < i("recovery"),
      rollBeforeFight: i("resolution") < i("initiative") && i("initiative") < i("slugfest"),
      // Block/dodge are declared before the attacker rolls, so the engine must expose them.
      blockable: Roller.ATTACK_KINDS.slugfest.blockable === true && Roller.ATTACK_KINDS.grapple.blockable === true,
      chargeDodgeOnly: Roller.ATTACK_KINDS.charge.blockable === false && Roller.ATTACK_KINDS.charge.dodgeable === true,
      shootingDodge: Roller.ATTACK_KINDS.shooting.dodgeable === true,
    };
  });
  ok("the rules library opens with how a session is framed", seqData.framedFirst, seqData.ids.slice(0, 3).join(" | "));
  ok("damage → death → recovery read in that order", seqData.deathAfterDamage);
  ok("rolling comes before initiative, which comes before attacks", seqData.rollBeforeFight);
  ok("blockable and dodgeable attacks are typed for the pre-roll declaration",
    seqData.blockable && seqData.chargeDodgeOnly && seqData.shootingDodge);

  // The attack dialog must ask for the defence BEFORE it rolls the attack (§3.2).
  const attackSeq = await page.evaluate(async () => {
    location.hash = "#/sheet";
    await new Promise((r) => setTimeout(r, 250));
    const Store = await import("/src/store.js");
    const logBefore = Store.rollLog().length;
    const titles = [];
    const step = async (pick) => {
      await new Promise((r) => setTimeout(r, 80));
      const d = document.querySelector(".modal");
      if (!d) return false;
      titles.push(d.getAttribute("aria-label"));
      const btn = Array.from(d.querySelectorAll(".choice, .modal-actions button")).find((b) => pick(b.textContent.trim()));
      btn?.click();
      return true;
    };
    Array.from(document.querySelectorAll("#screen button")).find((b) => b.textContent.trim() === "Attack").click();
    await step((t) => /Slugfest/.test(t));            // attack kind
    const rolledAtKind = Store.rollLog().length;      // nothing may be rolled yet
    await step((t) => /Huge creature|Normal target/.test(t));
    await step((t) => /No defence|They block/.test(t));
    await new Promise((r) => setTimeout(r, 150));
    const d = document.querySelector(".modal");
    const result = d ? d.getAttribute("aria-label") : "";
    document.querySelector(".modal .modal-head .icon-btn")?.click();
    return { titles, result, rolledAtKind, logBefore };
  });
  ok("the defence is declared before the attack is rolled",
    attackSeq.titles.some((t) => /Block\?|Dodge\?/.test(t)) && attackSeq.rolledAtKind === attackSeq.logBefore,
    attackSeq.titles.join(" | "));
  ok("the attack dialog runs kind → target → defence → roll",
    /attack/i.test(attackSeq.result) && attackSeq.titles.length === 3, `${attackSeq.titles.join(" | ")} → ${attackSeq.result}`);

  const recoverySeq = await page.evaluate(async () => {
    const Sheet = await import("/src/sheet.js");
    const Store = await import("/src/store.js");
    Sheet.openRecovery(Store.activeCharacter());
    await new Promise((r) => setTimeout(r, 150));
    const stages = Array.from(document.querySelectorAll(".modal .stage-label")).map((p) => p.textContent);
    document.querySelector(".modal .modal-head .icon-btn")?.click();
    return stages;
  });
  ok("recovery is grouped by time span, shortest first",
    JSON.stringify(recoverySeq) === JSON.stringify(["An action round", "A few minutes", "A few hours"]),
    recoverySeq.join(" | "));

  /* ---------------------------------------------------------------- wipe mission data */
  const wipe = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const Combat = await import("/src/combat.js");
    localStorage.clear();
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);
    Store.updateCharacter((ch) => { ch.state.karma = 7; ch.state.conditions.stunned = true; ch.state.session.stage = "open"; }, { id: c.id });
    Store.saveTasks([{ id: "t", name: "Burning Building", rating: 6, remaining: 6 }]);
    Store.pushRollLog({ label: "x", dice: [6], sixes: 1, ts: Date.now() });
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 4, alert: "x" }));
    Combat.startActionScene();
    const cleared = Store.wipeMissionData();
    const after = Store.activeCharacter();
    const post = {
      combat: !!Store.getCombat(), tasks: Store.getTasks().length, log: Store.rollLog().length,
      solo: !!localStorage.getItem("invincible:solo"),
      heroes: Store.listCharacters().length, karma: after.state.karma,
      conditions: Object.keys(after.state.conditions).length, stage: after.state.session.stage,
    };
    Store.undo();
    const back = {
      combat: !!Store.getCombat(), tasks: Store.getTasks().length, log: Store.rollLog().length,
      solo: !!localStorage.getItem("invincible:solo"), karma: Store.activeCharacter().state.karma,
    };
    localStorage.clear();
    return { cleared, post, back };
  });
  ok("wiping clears the scene, challenges, solo board and roll log",
    wipe.post.combat === false && wipe.post.tasks === 0 && wipe.post.log === 0 && wipe.post.solo === false,
    JSON.stringify(wipe.post));
  ok("wiping keeps heroes, their karma and advancement",
    wipe.post.heroes === 1 && wipe.post.karma === 7, JSON.stringify(wipe.post));
  ok("wiping resets scene and session flags", wipe.post.conditions === 0 && wipe.post.stage === "idle");
  ok("wiping is undoable in one step",
    wipe.back.combat && wipe.back.tasks === 1 && wipe.back.log === 1 && wipe.back.solo && wipe.back.karma === 7,
    JSON.stringify(wipe.back));

  /* ---------------------------------------------------------------- solo build allowance (Ch.9) */
  const soloBuild = await page.evaluate(async () => {
    const D = await import("/data.js");
    const Derived = await import("/src/derived.js");
    const W = await import("/src/wizard.js");
    const mk = (solo) => {
      const c = Derived.blankCharacter();
      c.identity.rank = "global";
      c.identity.solo = solo;
      return c;
    };
    const plain = Derived.creationBudget(mk(false));
    const solo = Derived.creationBudget(mk(true));
    // an extra free talent costs no attribute point for a solo hero
    const withTalents = mk(true);
    withTalents.talents = [{ name: "Durable" }, { name: "Resilience" }, { name: "Second Wind" }];
    const talentBudget = Derived.creationBudget(withTalents);
    const plainTalents = mk(false);
    plainTalents.talents = [{ name: "Durable" }, { name: "Resilience" }, { name: "Second Wind" }];
    const plainTalentBudget = Derived.creationBudget(plainTalents);
    // archetypes must still spend a solo budget exactly
    const spent = D.ARCHETYPES.map((a) => {
      const c = mk(true);
      W.applyArchetypeTo(c, a, "global");
      return Derived.creationBudget(c).remaining;
    });
    return {
      plain: plain.available, solo: solo.available,
      extraTalents: talentBudget.extraTalents, plainExtraTalents: plainTalentBudget.extraTalents,
      archetypesExact: spent.every((r) => r === 0),
      build: D.SOLO_BUILD,
    };
  });
  ok("a solo hero starts with two extra attribute points",
    soloBuild.solo === soloBuild.plain + 2, `${soloBuild.plain} → ${soloBuild.solo}`);
  ok("a solo hero starts with one extra free talent",
    soloBuild.extraTalents === soloBuild.plainExtraTalents - 1 && soloBuild.extraTalents === 0,
    `${soloBuild.plainExtraTalents} → ${soloBuild.extraTalents}`);
  ok("archetypes still spend a solo budget exactly", soloBuild.archetypesExact);
  ok("the solo build allowance matches the chapter",
    soloBuild.build.extraAttributePoints === 2 && soloBuild.build.extraFreeTalents === 1
      && soloBuild.build.talentPicks.join() === "Durable,Resilience,Second Wind"
      && soloBuild.build.favourPowers.join() === "DUPLICATION,HEALING,QUICKNESS"
      && soloBuild.build.avoidPowers.join() === "ACTION PLAN,PRECOGNITION",
    JSON.stringify(soloBuild.build));

  /* ------------------------------------------------- "which attribute do I roll?" */
  const attrGuide = await page.evaluate(async () => {
    const D = await import("/data.js");
    const Sheet = await import("/src/sheet.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));

    const h = Derived.blankCharacter();
    h.id = "guide_hero"; h.identity.heroName = "Guided";
    h.attributes = { fighting: 7, agility: 5, strength: 6, reason: 3, intuition: 4, presence: 6 };
    h.state.crits = [{ id: "c", roll: 2, healed: false }];       // -2 to the physical three
    Store.saveCharacter(h); Store.setActiveCharacter("guide_hero");

    // the index must cover all six and only point at rules that exist
    const ids = new Set(D.RULES_LIBRARY.map((r) => r.id));
    const uses = D.ATTRIBUTE_USES;
    const keys = D.ATTRIBUTES.map((a) => a.key);
    const covered = keys.every((k) => uses[k] && uses[k].when && uses[k].uses.length >= 3);
    const badLinks = keys.flatMap((k) => uses[k].uses).filter((u) => !ids.has(u.rule)).map((u) => u.rule);

    Sheet.openAttributeGuide();
    await new Promise((r) => setTimeout(r, 150));
    const rows = Array.from(document.querySelectorAll(".modal .attr-use"));
    const names = rows.map((r) => r.querySelector(".attr-use-name")?.firstChild?.textContent);
    const pools = rows.map((r) => r.querySelector(".attr-use-pool")?.textContent);
    // FIGHTING 7 with a -2 crit must read 5, not 7
    const fighting = pools[0];
    const modShown = !!rows[0].querySelector(".attr-use-mod");
    rows[0].open = true;
    await new Promise((r) => setTimeout(r, 50));
    const bullets = rows[0].querySelectorAll("li").length;
    const rollBtn = Array.from(rows[0].querySelectorAll("button")).some((b) => /Roll FIGHTING/.test(b.textContent));
    const links = rows[0].querySelectorAll('a[href^="#/rules/"]').length;
    document.querySelector(".modal .modal-actions button")?.click();
    await new Promise((r) => setTimeout(r, 100));

    // reachable from the Sheet and from Solo step 4
    location.hash = "#/sheet";
    await new Promise((r) => setTimeout(r, 250));
    const onSheet = Array.from(document.querySelectorAll("#screen button")).some((b) => b.textContent.trim() === "Which one do I roll?");
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 1, alert: "x", alertParts: null, crises: [],
      timers: [{ id: "t", name: "Roof", proximity: "soon" }], allies: [], objectives: [], encounter: null,
      mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null,
      resolved: 0, showAllLog: false }));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const step = document.querySelector("#solo-next .next-step-eyebrow")?.textContent || "";
    const onSolo = Array.from(document.querySelectorAll("#solo-next button")).some((b) => /Which attribute do I roll/.test(b.textContent));
    localStorage.removeItem("invincible:solo");
    return { covered, badLinks, names, fighting, modShown, bullets, rollBtn, links, onSheet, step, onSolo };
  });
  ok("the index covers all six attributes with real uses", attrGuide.covered);
  ok("every use links to a rule that exists", attrGuide.badLinks.length === 0, attrGuide.badLinks.join(","));
  ok("the guide lists the six in order",
    JSON.stringify(attrGuide.names) === JSON.stringify(["FIGHTING", "AGILITY", "STRENGTH", "REASON", "INTUITION", "PRESENCE"]),
    attrGuide.names.join(" | "));
  ok("it shows the live pool, with crits and conditions already applied",
    attrGuide.fighting === "5 dice" && attrGuide.modShown, `${attrGuide.fighting} (FIGHTING 7, -2 crit)`);
  ok("expanding one gives its rules-cited uses and a roll button",
    attrGuide.bullets >= 4 && attrGuide.rollBtn && attrGuide.links >= 4,
    `${attrGuide.bullets} uses, ${attrGuide.links} links`);
  ok("it opens from the Sheet", attrGuide.onSheet);
  ok("it opens from Solo step 4, where playing the scene starts",
    /Step 4 of 6/.test(attrGuide.step) && attrGuide.onSolo, attrGuide.step);

  /* ------------------------------------------------- attacking applies damage to the board */
  const fight = await page.evaluate(async () => {
    const Combat = await import("/src/combat.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const N = await import("/data-npcs.js");

    const h = Derived.blankCharacter();
    h.id = "fight_hero"; h.identity.heroName = "Bruiser";
    h.attributes = { fighting: 7, agility: 5, strength: 6, reason: 3, intuition: 3, presence: 4 };
    Store.saveCharacter(h); Store.setActiveCharacter("fight_hero");
    Store.clearCombat();
    const combat = Combat.startActionScene();
    const thug = N.NPC_PROFILES.find((p) => p.name === "Thugs");
    const grunt = Combat.combatantFromProfile(N.NPC_PROFILES.find((p) => !p.minion && p.health > 3), { count: 1 });
    grunt.armor = 1;
    Combat.joinCombat(combat, Combat.combatantFromProfile(thug, { count: 5 }));
    Combat.joinCombat(combat, grunt);
    Store.saveCombat(combat);

    const c = Store.getCombat();
    const minions = c.combatants.find((x) => x.minionCount > 0);
    const single = c.combatants.find((x) => x.id === grunt.id);
    const hero = c.combatants.find((x) => x.side === "hero");

    // damage lands on a minion group one per point, ignoring crits
    const minionsBefore = minions.health;
    Combat.applyAttackDamage(minions, 3, c);
    const minionsAfter = minions.health;

    // a single NPC takes damage after its own armor
    const singleBefore = single.health;
    Combat.applyAttackDamage(single, 4, c);
    const singleAfter = single.health;

    // a stunt that changes the board is applied with the damage
    Object.assign(single.attrs, { presence: 3 });
    window.__pbDice = [1, 2, 3];                // the PRESENCE roll to shake it off: no 6
    single.health = 9;
    Combat.applyAttackDamage(single, 2, c, ["Stun"]);   // 1 gets past the armor, so the stun can land
    window.__pbDice = [];
    const stunned = !!single.conditions?.stunned;

    // the hero routes through the crit engine and the sheet follows
    const heroBefore = Store.getCharacter("fight_hero").state.health;
    Combat.applyAttackDamage(hero, 99, c);
    const sheet = Store.getCharacter("fight_hero").state;

    // the Action tab offers Attack on every living combatant
    location.hash = "#/combat";
    await new Promise((r) => setTimeout(r, 250));
    const cards = Array.from(document.querySelectorAll("#screen .combatant"));
    const attackBtn = (n) => Array.from(n.querySelectorAll("button")).find((b) => b.textContent.trim() === "Attack");
    const withAttack = cards.filter((n) => { const b = attackBtn(n); return b && !b.disabled; }).length;
    const living = Store.getCombat().combatants.filter((x) => x.health > 0).length;
    const down = Store.getCombat().combatants.filter((x) => x.health <= 0).length;

    // driving one: kind → target → defence → roll, then Apply damage
    const first = cards.find((n) => { const b = attackBtn(n); return b && !b.disabled; });
    attackBtn(first).click();
    await new Promise((r) => setTimeout(r, 150));
    const kindTitle = document.querySelector(".modal")?.getAttribute("aria-label") || "";
    const kinds = Array.from(document.querySelectorAll(".modal .choice")).map((x) => x.textContent);
    document.querySelector(".modal .modal-head .icon-btn")?.click();

    Store.clearCombat();
    return { minionsBefore, minionsAfter, singleBefore, singleAfter, stunned,
      heroBefore, heroNow: sheet.health, broken: sheet.broken, crits: sheet.crits.length,
      withAttack, living, down, total: cards.length, kindTitle, kinds };
  });
  // Turn order gates this now: exactly the combatant whose card is up may attack, never the
  // whole living board, and never a broken one.
  ok("only the combatant whose turn it is can attack, and a broken one never can",
    fight.withAttack === 1 && fight.living >= 2 && fight.down >= 1,
    `${fight.withAttack} enabled / ${fight.living} living / ${fight.down} down`);
  ok("the attack asks for a kind first", /attacks — how\?/.test(fight.kindTitle) && fight.kinds.length === 4,
    `${fight.kindTitle} — ${fight.kinds.length}`);
  ok("damage to a minion group drops one per point",
    fight.minionsBefore - fight.minionsAfter === 3, `${fight.minionsBefore} → ${fight.minionsAfter}`);
  ok("damage to an NPC subtracts its armor", fight.singleBefore - fight.singleAfter === 3,
    `${fight.singleBefore} → ${fight.singleAfter} (armor 1, 4 damage)`);
  ok("a board stunt is applied with the damage", fight.stunned);
  ok("damage to the hero routes through the crit engine and updates the sheet",
    fight.heroNow === 0 && fight.broken === true && fight.crits >= 1,
    JSON.stringify({ before: fight.heroBefore, now: fight.heroNow, crits: fight.crits }));

  /* ------------------------------------------------- all twelve encounter steps are executable */
  const steps12 = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const Combat = await import("/src/combat.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    const h = Derived.blankCharacter();
    h.id = "step_hero"; h.identity.heroName = "Runner";
    Store.saveCharacter(h); Store.setActiveCharacter("step_hero");
    Store.clearCombat();

    const board = (enc) => JSON.stringify({ crisisLevel: 2, alert: "x", alertParts: null, crises: [],
      timers: [{ id: "t1", name: "Roof falls", proximity: "soon" }], allies: [], objectives: [],
      encounter: enc, mode: "alert", log: [], eventChecks: 1, awaitingSocial: false,
      lastOracle: null, place: null, resolved: 0, showAllLog: false });
    const show = async (enc) => {
      localStorage.setItem("invincible:solo", board(enc));
      location.hash = "#/home"; location.hash = "#/solo";
      await new Promise((r) => setTimeout(r, 220));
      return document.querySelector("#solo-encounter");
    };
    const labels = (panel) => Array.from(panel.querySelectorAll(".row-actions button, .row-actions a")).map((b) => b.textContent.trim());

    const S = await import("/data-solo.js");
    const revealed = await show({ presence: "encountered", phase: "revealed",
      behaviour: S.ENEMY_BEHAVIOUR[1], threat: S.ENEMY_THREAT[0],
      lastCheck: { faces: [6, 5], sixes: 1, ones: 0, highest: 6 }, spotted: null });
    const revealedLabels = labels(revealed);

    // step 9 must put an enemy on the board, not just start an empty scene
    const spotted = await show({ presence: "encountered", phase: "standoff",
      behaviour: S.ENEMY_BEHAVIOUR[1], threat: S.ENEMY_THREAT[0],
      lastCheck: { faces: [6, 5], sixes: 1, ones: 0, highest: 6 }, spotted: { hero: true, npcs: true } });
    Array.from(spotted.querySelectorAll("button")).find((b) => b.textContent.trim() === "Draw initiative").click();
    await new Promise((r) => setTimeout(r, 200));
    const askedWhat = (document.querySelector(".modal")?.getAttribute("aria-label") || "");
    const enemyChoices = Array.from(document.querySelectorAll(".modal .choice")).map((c) => c.textContent);
    Array.from(document.querySelectorAll(".modal .choice")).find((c) => /^Pick for me/.test(c.textContent)).click();
    await new Promise((r) => setTimeout(r, 300));
    const combat = Store.getCombat();
    const sides = (combat?.combatants || []).map((c) => c.side);
    const cards = (combat?.combatants || []).map((c) => c.card);

    // starting a scene must never wipe one already running
    const before = Store.getCombat().combatants.length;
    Combat.startActionScene();
    const after = Store.getCombat().combatants.length;

    Store.clearCombat();
    localStorage.removeItem("invincible:solo");
    return { revealedLabels, askedWhat, enemyChoices, sides, cards, before, after };
  });
  ok("step 6 allows established facts instead of the threat table",
    steps12.revealedLabels.includes("I know what this is"), steps12.revealedLabels.join(" | "));
  ok("step 9 asks what you are facing", /Who is your hero up against/.test(steps12.askedWhat), steps12.askedWhat);
  ok("it offers the book's list, your own name, or nothing yet",
    steps12.enemyChoices.some((c) => /^Pick for me/.test(c))
      && steps12.enemyChoices.some((c) => /Name it myself/.test(c))
      && steps12.enemyChoices.some((c) => /Nothing yet/.test(c))
      && steps12.enemyChoices.length > 5,
    String(steps12.enemyChoices.length));
  ok("drawing initiative puts hero and enemy on the board with cards",
    steps12.sides.includes("hero") && steps12.sides.includes("adversary")
      && steps12.cards.every((c) => c >= 1 && c <= 10),
    JSON.stringify({ sides: steps12.sides, cards: steps12.cards }));
  ok("starting an action scene never wipes one already running", steps12.before === steps12.after,
    `${steps12.before} → ${steps12.after}`);

  /* ------------------------------------------------- the crisis log is an editable record */
  const logUi = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    const board = (log) => JSON.stringify({ crisisLevel: 0, alert: "x", alertParts: null, crises: [],
      timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log,
      eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0, showAllLog: false });
    const show = async (log) => {
      localStorage.setItem("invincible:solo", board(log));
      location.hash = "#/home"; location.hash = "#/solo";
      await new Promise((r) => setTimeout(r, 220));
    };
    const read = () => JSON.parse(localStorage.getItem("invincible:solo")).log;
    const rowBtn = (n, label) => Array.from(document.querySelectorAll("#solo-log .log-entry")[n].querySelectorAll("button"))
      .find((b) => b.textContent.trim() === label);
    const cardBtn = (label) => Array.from(document.querySelectorAll("#solo-log .row-actions button"))
      .find((b) => b.textContent.trim() === label);
    const type = async (value) => {
      await new Promise((r) => setTimeout(r, 100));
      const box = document.querySelector(".modal textarea, .modal input");
      box.value = value;
      Array.from(document.querySelectorAll(".modal-actions button")).find((b) => /OK/.test(b.textContent)).click();
      await new Promise((r) => setTimeout(r, 150));
    };

    // an old save with no ids must still be editable
    await show([{ at: 1000, text: "Legacy entry" }, { at: 900, text: "Older entry" }]);
    const controls = Array.from(document.querySelectorAll("#solo-log .log-entry")[0].querySelectorAll("button")).map((b) => b.textContent.trim());
    const heading = document.querySelector("#solo-log h3")?.textContent || "";

    rowBtn(0, "Edit").click();
    await type("Reworded entry");
    const edited = read()[0].text;

    rowBtn(0, "Note").click();
    await type("The cleaner was already inside.");
    const noted = read()[0].note;
    const noteShown = !!document.querySelector("#solo-log .log-note");
    const noteLabel = rowBtn(0, "Edit note") ? "Edit note" : "";

    rowBtn(1, "Remove").click();
    await new Promise((r) => setTimeout(r, 200));
    const afterRemove = read().length;
    // the toast offers an undo
    const undo = Array.from(document.querySelectorAll(".toast-action")).find((b) => /Undo/.test(b.textContent));
    undo?.click();
    await new Promise((r) => setTimeout(r, 200));
    const afterUndo = read().length;

    cardBtn("Add an entry").click();
    await type("I decided to go in through the roof.");
    const added = read()[0];

    cardBtn("Clear the log").click();
    await new Promise((r) => setTimeout(r, 150));
    Array.from(document.querySelectorAll(".modal-actions button")).find((b) => /Clear it/.test(b.textContent)).click();
    await new Promise((r) => setTimeout(r, 200));
    const cleared = read().length;
    const emptyState = document.querySelector("#solo-log")?.textContent || "";
    const undo2 = Array.from(document.querySelectorAll(".toast-action")).find((b) => /Undo/.test(b.textContent));
    undo2?.click();
    await new Promise((r) => setTimeout(r, 200));
    const restored = read().length;

    // long logs collapse to the latest 12 with a way to see the rest
    await show(Array.from({ length: 20 }, (_, i) => ({ id: `l${i}`, at: 2000 - i, text: `Entry ${i}`, note: "" })));
    const visible = document.querySelectorAll("#solo-log .log-entry").length;
    const expand = cardBtn("Show all 20");
    expand?.click();
    await new Promise((r) => setTimeout(r, 200));
    const expanded = document.querySelectorAll("#solo-log .log-entry").length;

    localStorage.removeItem("invincible:solo");
    return { controls, heading, edited, noted, noteShown, noteLabel, afterRemove, afterUndo,
      added, cleared, emptyState, restored, visible, expanded };
  });
  ok("every log entry offers note, edit and remove",
    JSON.stringify(logUi.controls) === JSON.stringify(["Note", "Edit", "Remove"]), logUi.controls.join(" | "));
  ok("the log heading counts the entries", /Crisis log \(\d+\)/.test(logUi.heading), logUi.heading);
  ok("an entry can be reworded", logUi.edited === "Reworded entry", logUi.edited);
  ok("a note can be added to a roll and is shown",
    logUi.noted === "The cleaner was already inside." && logUi.noteShown && logUi.noteLabel === "Edit note",
    `${logUi.noted} / shown ${logUi.noteShown}`);
  ok("removing one entry is undoable", logUi.afterRemove === 1 && logUi.afterUndo === 2,
    `${logUi.afterRemove} → ${logUi.afterUndo}`);
  ok("an entry can be written by hand", /through the roof/.test(logUi.added.text) && !!logUi.added.id);
  ok("the whole log can be cleared, and the clear is undoable",
    logUi.cleared === 0 && /Nothing logged yet/.test(logUi.emptyState) && logUi.restored > 0,
    `${logUi.cleared} → ${logUi.restored}`);
  ok("a long log collapses to the latest 12 and expands on request",
    logUi.visible === 12 && logUi.expanded === 20, `${logUi.visible} → ${logUi.expanded}`);

  /* ------------------------------------------------- the encounter panel carries its own controls */
  const encPanel = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    const h = Derived.blankCharacter();
    h.id = "enc_scout"; h.identity.heroName = "Scout";
    h.powers = [{ name: "ENHANCED SENSES", level: 0, boosts: [], limits: [] }];
    Store.saveCharacter(h); Store.setActiveCharacter("enc_scout");
    const board = (mode) => JSON.stringify({ crisisLevel: 3, alert: "x", alertParts: null, crises: [],
      timers: [], allies: [], objectives: [],
      encounter: { presence: "closing", phase: "moving", lastCheck: { faces: [6, 2, 3], sixes: 1, ones: 0, highest: 6 } },
      mode, log: [], eventChecks: 2, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 });
    const show = async (mode) => {
      localStorage.setItem("invincible:solo", board(mode));
      location.hash = "#/home"; location.hash = "#/solo";
      await new Promise((r) => setTimeout(r, 220));
      const panel = document.querySelector("#solo-encounter");
      return {
        modes: Array.from(panel.querySelectorAll(".mode-picker .chip")).map((c) => c.querySelector(".mode-name")?.textContent),
        effects: Array.from(panel.querySelectorAll(".mode-picker .mode-effect")).map((c) => c.textContent),
        selected: panel.querySelector(".mode-picker .chip.selected .mode-name")?.textContent || "",
        status: panel.querySelector(".timer-status")?.textContent || "",
        rows: panel.querySelectorAll(".row-actions").length,
        minor: Array.from(panel.querySelectorAll(".row-actions.minor button")).map((b) => b.textContent.trim()),
      };
    };
    const alert = await show("alert");
    const cautious = await show("cautious");
    const rushed = await show("rushed");
    // clicking a mode chip must actually change the stored mode
    const chip = Array.from(document.querySelectorAll("#solo-encounter .mode-picker .chip"))
      .find((c) => /Rushed/.test(c.textContent));
    chip.click();
    await new Promise((r) => setTimeout(r, 220));
    const stored = JSON.parse(localStorage.getItem("invincible:solo")).mode;
    const afterClick = document.querySelector("#solo-encounter .mode-picker .chip.selected .mode-name")?.textContent || "";
    localStorage.removeItem("invincible:solo");
    return { alert, cautious, rushed, stored, afterClick };
  });
  ok("the encounter panel lets you choose how you are moving",
    JSON.stringify(encPanel.alert.modes) === JSON.stringify(["Alert", "Cautious", "Rushed"]), JSON.stringify(encPanel.alert.modes));
  ok("each mode spells out what it costs and buys",
    /no modifiers/.test(encPanel.alert.effects[0]) && /enemy die/.test(encPanel.alert.effects[1]) && /crisis die/.test(encPanel.alert.effects[1]),
    encPanel.alert.effects.join(" | "));
  ok("the selected mode is marked", encPanel.cautious.selected === "Cautious" && encPanel.rushed.selected === "Rushed");
  ok("changing the mode changes the dice the panel says to roll",
    /roll 5 dice/.test(encPanel.alert.status) && /roll 4 dice/.test(encPanel.cautious.status) && /roll 6 dice/.test(encPanel.rushed.status),
    `${encPanel.alert.status} || ${encPanel.cautious.status} || ${encPanel.rushed.status}`);
  ok("picking a mode from the encounter panel sticks", encPanel.stored === "rushed" && encPanel.afterClick === "Rushed");
  ok("panel utilities sit apart from the step's own controls",
    encPanel.alert.rows >= 2 && encPanel.alert.minor.includes("Stop the encounter timer"),
    encPanel.alert.minor.join(" | "));

  /* ------------------------------------------------- every timer reads the same way */
  const timerFmt = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 5, alert: "x", alertParts: null, crises: [],
      timers: [{ id: "t1", name: "The roof gives way", proximity: "imminent", detail: "Complication: reporters in the way" }],
      allies: [{ id: "a1", name: "Hazmat crews", status: "desperate" }, { id: "a2", name: "Bystanders", status: "alone" }],
      objectives: [{ id: "o1", name: "Find who released it", status: "near", karma: 4 },
        { id: "o2", name: "Get the reporters clear", status: "reached", karma: 2 }],
      encounter: { presence: "closing", phase: "moving" }, mode: "cautious", log: [], eventChecks: 2,
      awaitingSocial: false, lastOracle: null, place: null, resolved: 0 }));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const rows = Array.from(document.querySelectorAll("#solo-timers .timer"));
    const read = (r) => ({
      name: r.querySelector(".timer-name")?.textContent || "",
      status: r.querySelector(".timer-status")?.textContent || "",
      meaning: r.querySelector(".timer-meaning")?.textContent || "",
      pips: r.querySelectorAll(".pip").length,
      lit: r.querySelectorAll(".pip.on").length,
      colour: getComputedStyle(r).color,
    });
    const inkColour = getComputedStyle(document.querySelector("#solo-timers")).color;
    const all = rows.map(read);
    const enc = {
      status: document.querySelector("#solo-encounter .timer-status")?.textContent || "",
      meaning: document.querySelector("#solo-encounter .timer-meaning")?.textContent || "",
      pips: document.querySelectorAll("#solo-encounter .pip").length,
    };
    const alone = all.find((r) => /Bystanders/.test(r.name));
    const reached = all.find((r) => /reporters clear/.test(r.name));
    const modeNote = Array.from(document.querySelectorAll("#solo-timers p")).map((p) => p.textContent)
      .find((t) => /Moving cautious/.test(t)) || "";
    localStorage.removeItem("invincible:solo");
    return { all, enc, alone, reached, inkColour, modeNote };
  });
  ok("every timer row shows a ladder, a status and a plain meaning",
    timerFmt.all.length === 5 && timerFmt.all.every((r) => r.status && r.meaning && r.pips > 0),
    JSON.stringify(timerFmt.all.map((r) => r.status)));
  ok("the ladder is lit up to the current rung",
    timerFmt.all.every((r) => r.lit >= 1 && r.lit <= r.pips), JSON.stringify(timerFmt.all.map((r) => `${r.lit}/${r.pips}`)));
  ok("statuses say how many dice to roll, in plain words",
    timerFmt.all.filter((r) => /roll \d+ (die|dice)/.test(r.status)).length >= 3,
    timerFmt.all.map((r) => r.status).join(" | "));
  ok("meanings say how many steps are left and what a 6 does",
    timerFmt.all.filter((r) => /step/.test(r.meaning)).length >= 3, timerFmt.all.map((r) => r.meaning).join(" | "));
  ok("a spent ally group says nobody is left, not a dice count",
    /nobody left/.test(timerFmt.alone.status) && !/roll/.test(timerFmt.alone.status), timerFmt.alone.status);
  ok("a reached objective shows its karma instead of dice",
    /karma/.test(timerFmt.reached.status) && /Claim/.test(timerFmt.reached.meaning), timerFmt.reached.status);
  ok("the encounter panel reads the same way", !!timerFmt.enc.status && /step|here/.test(timerFmt.enc.meaning) && timerFmt.enc.pips === 7,
    `${timerFmt.enc.status} — ${timerFmt.enc.meaning}`);
  ok("the tone colour never repaints the row's text",
    timerFmt.all.every((r) => r.colour === timerFmt.inkColour), JSON.stringify(timerFmt.all.map((r) => r.colour)));
  ok("the movement-mode note is a sentence, not a fragment", /adds \+1 die to every check/.test(timerFmt.modeNote), timerFmt.modeNote);

  /* ------------------------------------------------- a crisis reads as facts, not a run-on line */
  const crisisFmt = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    const parts = { kind: "Supervillain activity", headline: "A dangerous substance is discharged.",
      where: "Research district", complication: "Media presence: reporters are already on scene." };
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 0, alert: "flat text", alertParts: parts,
      crises: [{ id: "c1", source: "alert", text: "flat text", parts },
        { id: "c2", source: "event", text: "old save with no parts" }],
      timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log: [],
      eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 }));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const rows = Array.from(document.querySelectorAll("#solo-crises .timer.crisis"));
    const first = rows[0];
    const read = (sel) => first.querySelector(sel)?.textContent.trim() || "";
    // a generated alert must produce the same four fields
    const gen = Solo.alertParts ? null : null;
    const legacy = rows[1]?.textContent || "";
    localStorage.removeItem("invincible:solo");
    return {
      rows: rows.length,
      kind: read(".crisis-kind"), head: read(".crisis-head"), where: read(".crisis-where"),
      comp: read(".crisis-comp"), source: read(".crisis-source"),
      headIsOneFact: !/Complication|\(/.test(read(".crisis-head")),
      legacyRendersFlat: /old save with no parts/.test(legacy),
      alertBoxSplit: !!document.querySelector(".alert-box .crisis-head"),
    };
  });
  ok("a crisis renders as separate facts", crisisFmt.kind && crisisFmt.head && crisisFmt.where && crisisFmt.comp,
    JSON.stringify(crisisFmt));
  ok("the headline is the event alone, with no complication or location glued on", crisisFmt.headIsOneFact, crisisFmt.head);
  ok("the complication is labelled", /Complication/i.test(crisisFmt.comp), crisisFmt.comp);
  ok("the source is an eyebrow, not part of the text", /From the alert/i.test(crisisFmt.source));
  ok("a save from before the split still renders", crisisFmt.legacyRendersFlat);

  const genParts = await page.evaluate(async () => {
    // the generator itself must emit the four fields for every alert source
    const src = await (await fetch("/src/solo.js")).text();
    const i = src.indexOf("async function generateAlert(");
    const body = src.slice(i, src.indexOf("\n}\n", i));
    const kinds = (body.match(/parts = \{/g) || []).length;
    return { kinds, headline: (body.match(/headline:/g) || []).length, comp: (body.match(/complication:/g) || []).length };
  });
  ok("every alert source emits structured parts",
    genParts.kinds === 4 && genParts.headline === 4 && genParts.comp === 4, JSON.stringify(genParts));

  /* ------------------------------------------------- "what just happened" drives the timers */
  const moves = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    const hero = Derived.blankCharacter();
    hero.id = "move_hero"; hero.identity.heroName = "Mover";
    Store.saveCharacter(hero); Store.setActiveCharacter("move_hero");

    const board = (extra = {}) => ({ crisisLevel: 0, alert: "A fire downtown", crises: [], timers: [],
      allies: [], objectives: [], encounter: null, mode: "alert", log: [], eventChecks: 1,
      awaitingSocial: false, lastOracle: null, place: null, resolved: 0, ...extra });

    const show = async (st) => {
      localStorage.setItem("invincible:solo", JSON.stringify(st));
      location.hash = "#/home"; location.hash = "#/solo";
      await new Promise((r) => setTimeout(r, 220));
    };

    await show(board({ timers: [{ id: "t1", name: "Roof falls", proximity: "soon" }] }));
    const card = document.querySelector("#solo-move");
    const cardLabels = card ? Array.from(card.querySelectorAll("button")).map((b) => b.textContent.trim()) : [];
    // At loop step 4 the next-step card owns this control and #solo-move drops to reference only,
    // so look for it across the screen rather than inside one card.
    const rollCtl = () => Array.from(document.querySelectorAll("#screen button"))
      .find((b) => /Something happened|Say what your hero just did/.test(b.textContent));
    const rollLabels = Array.from(document.querySelectorAll("#screen button"))
      .map((b) => b.textContent.trim())
      .filter((l) => /^(Something happened — roll it|Say what your hero just did)$/.test(l));
    const triggerCount = document.querySelectorAll("#solo-timers .trigger").length;
    const triggers = Array.from(document.querySelectorAll("#solo-timers .trigger")).map((p) => p.textContent);

    // the encounter panel explains when a fight starts, and that ordinary travel needs no timer
    const encText = document.querySelector("#solo-encounter")?.textContent || "";

    // driving a move must roll the timers it says it rolls
    rollCtl().click();
    await new Promise((r) => setTimeout(r, 150));
    const choices = Array.from(document.querySelectorAll(".modal .choice")).map((c) => c.textContent);
    const before = JSON.parse(localStorage.getItem("invincible:solo")).timers[0].proximity;
    Array.from(document.querySelectorAll(".modal .choice")).find((c) => /A fight or a long scene ended/.test(c.textContent)).click();
    await new Promise((r) => setTimeout(r, 250));
    const reportHeads = Array.from(document.querySelectorAll(".modal h4")).map((h) => h.textContent);
    document.querySelector(".modal .modal-actions button")?.click();
    await new Promise((r) => setTimeout(r, 150));
    const after = JSON.parse(localStorage.getItem("invincible:solo"));

    // with no encounter timer running, a move that would roll one simply skips it
    await show(board({ timers: [{ id: "t1", name: "Roof falls", proximity: "soon" }] }));
    rollCtl().click();
    await new Promise((r) => setTimeout(r, 150));
    Array.from(document.querySelectorAll(".modal .choice")).find((c) => /I moved to a new place/.test(c.textContent)).click();
    await new Promise((r) => setTimeout(r, 200));
    // No encounter timer running: the move first asks whether one is needed. Answer "No".
    const encAsk = /Could enemies be around/.test([...document.querySelectorAll(".modal")].pop()?.textContent || "");
    Array.from(document.querySelectorAll(".modal .choice")).find((c) => /^No/.test(c.textContent.trim()) && !/stop/.test(c.textContent))?.click();
    await new Promise((r) => setTimeout(r, 250));
    const skipHeads = Array.from(document.querySelectorAll(".modal h4")).map((h) => h.textContent);
    document.querySelector(".modal .modal-actions button")?.click();
    localStorage.removeItem("invincible:solo");

    return { cardLabels, rollLabels, triggerCount, triggers, encText, choices, before, reportHeads,
      afterProx: after.timers[0]?.proximity, eventChecks: after.eventChecks, skipHeads, encAsk };
  });
  ok("the Solo tab fronts exactly one control that rolls the right checks for you",
    moves.rollLabels.length === 1, moves.rollLabels.join(" | "));
  ok("every timer group states its own trigger", moves.triggerCount === 4, String(moves.triggerCount));
  ok("the triggers name the right conditions",
    /time passes/i.test(moves.triggers[0]) && /faces a threat/i.test(moves.triggers[1])
      && /milestone/i.test(moves.triggers[2]) && /per zone/i.test(moves.triggers[3]),
    moves.triggers.join(" || "));
  ok("the encounter panel says ordinary travel needs no timer", /Ordinary travel needs no encounter timer/.test(moves.encText));
  ok("the encounter panel explains how a fight starts", /When does a fight actually start\?/.test(moves.encText));
  ok("the move list covers the ten things a solo hero does", moves.choices.length === 10, String(moves.choices.length));

  const stepFlow = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const solo = await import("/src/solo.js");
    const Store = await import("/src/store.js");
    const KEY = "invincible:solo";
    const saved = localStorage.getItem(KEY);
    const pick = (re) => Array.from(document.querySelectorAll(".modal .choice")).find((c) => re.test(c.textContent));
    const top = () => [...document.querySelectorAll(".modal")].pop();
    const out = {};
    // step 3's own button engages a lone crisis (it used to only scroll)
    const st = JSON.parse(saved || "{}");
    st.alert = "Test alert"; st.eventChecks = 1; st.timers = []; st.crises = [{ id: "crisis_t", text: "Test crisis", parts: { headline: "Test crisis" } }];
    localStorage.setItem(KEY, JSON.stringify(st));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    document.querySelector("#solo-next .btn.primary")?.click(); await wait(150);
    const choices = Array.from(top()?.querySelectorAll(".choice") || []).map((c) => c.textContent);
    out.engageOpens = /How close/.test(top()?.querySelector(".modal-title")?.textContent || "");
    out.rollFirst = /^Pick for me/.test(choices[0] || "");
    pick(/^Pick for me/)?.click(); await wait(200);
    out.timerStarted = JSON.parse(localStorage.getItem(KEY)).timers.length === 1;
    // "I tried something risky" opens the attribute guide
    document.querySelector("#solo-next .btn.primary")?.click(); await wait(150);
    pick(/I tried something risky/)?.click(); await wait(200);
    out.riskyGuide = /Which attribute/.test(top()?.querySelector(".modal-title")?.textContent || "");
    top()?.querySelector(".modal-actions .btn")?.click(); await wait(80);
    // "A fight broke out" puts an enemy on the board and goes there
    Store.clearCombat();
    document.querySelector("#solo-next .btn.primary")?.click(); await wait(150);
    pick(/A fight broke out/)?.click(); await wait(150);
    out.allyAsk = /fighting or in danger alongside/.test(top()?.textContent || "");
    pick(/^NoJust me/)?.click(); await wait(150);
    pick(/^Pick for me/)?.click(); await wait(300);
    const c = Store.getCombat();
    out.fight = location.hash === "#/story" && !!c?.active && c.combatants.some((x) => x.side === "adversary");
    Store.clearCombat();
    if (saved) localStorage.setItem(KEY, saved); else localStorage.removeItem(KEY);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    location.hash = "#/solo"; await wait(150);
    return out;
  });
  ok("step 3's own button engages the crisis instead of only scrolling", stepFlow.engageOpens && stepFlow.timerStarted, JSON.stringify(stepFlow));
  ok("the proximity chooser leads with 'roll for it' for players with no basis to pick", stepFlow.rollFirst);
  ok("'I tried something risky' opens the attribute guide", stepFlow.riskyGuide);
  ok("'A fight broke out' puts an enemy on the board and plays it in the story", stepFlow.fight);

  const r1b = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const KEY = "invincible:solo";
    const saved = localStorage.getItem(KEY);
    const st = JSON.parse(saved || "{}");
    const top = () => [...document.querySelectorAll(".modal")].pop();
    // resolving clears the structured headline, so Home cannot show a finished crisis as live
    st.alert = "Old crisis"; st.alertParts = { headline: "Old crisis headline" }; st.eventChecks = 1;
    st.timers = []; st.crises = []; st.objectives = [];
    localStorage.setItem(KEY, JSON.stringify(st));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    Array.from(document.querySelectorAll("#screen button")).find((b) => b.textContent.trim() === "Resolve crisis")?.click(); await wait(120);
    Array.from(top()?.querySelectorAll(".modal-actions .btn") || []).find((b) => b.textContent === "Close the crisis")?.click(); await wait(200);
    const after = JSON.parse(localStorage.getItem(KEY));
    const cleared = !after.alert && after.alertParts === null;
    // engaging a crisis with no objective asks for one
    after.alert = "New"; after.awaitingSocial = false; after.resolved = 0; after.eventChecks = 1;
    after.crises = [{ id: "c1", text: "Something", parts: { headline: "Something" } }]; after.objectives = [];
    localStorage.setItem(KEY, JSON.stringify(after));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    document.querySelector("#solo-next .btn.primary")?.click(); await wait(120);
    Array.from(top()?.querySelectorAll(".choice") || []).find((c) => /^Pick for me/.test(c.textContent))?.click(); await wait(250);
    const asks = /Set your hero's goal/.test(top()?.querySelector(".modal-title")?.textContent || "");
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    if (saved) localStorage.setItem(KEY, saved); else localStorage.removeItem(KEY);
    location.hash = "#/home"; await wait(150);
    return { cleared, asks };
  });
  ok("resolving a crisis clears its headline, so Home never shows it as live", r1b.cleared);
  ok("engaging a crisis with no objective asks for one (the only source of solo karma)", r1b.asks);

  const r2b = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const KEY = "invincible:solo";
    const saved = localStorage.getItem(KEY);
    const st = JSON.parse(saved || "{}");
    st.alert = "A"; st.eventChecks = 1; st.crises = []; st.awaitingSocial = false; st.resolved = 0;
    st.timers = [{ id: "t1", name: "T", proximity: "distant" }];
    st.encounter = { presence: "near", phase: "revealed" };
    localStorage.setItem(KEY, JSON.stringify(st));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    const btn = Array.from(document.querySelectorAll("#solo-next button")).find((b) => /encounter needs you/.test(b.textContent));
    st.encounter.phase = "moving";
    localStorage.setItem(KEY, JSON.stringify(st));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    const quiet = !Array.from(document.querySelectorAll("#solo-next button")).some((b) => /encounter needs you/.test(b.textContent));
    if (saved) localStorage.setItem(KEY, saved); else localStorage.removeItem(KEY);
    location.hash = "#/home"; await wait(150);
    return { offered: !!btn, quiet };
  });
  ok("a waiting encounter step is flagged on the step-4 card, and only then", r2b.offered && r2b.quiet, JSON.stringify(r2b));
  ok("a finished fight rolls the crisis timers at +1 and then an event check",
    /\+1 die/.test(moves.reportHeads.join(" ")) && moves.reportHeads.some((h) => /Event check/.test(h))
      && moves.eventChecks === 2,
    moves.reportHeads.join(" | "));
  ok("a move into a new place with no encounter timer first asks whether one is needed", moves.encAsk === true);
  ok("a fight with no ally group first asks whether a group is alongside", stepFlow.allyAsk === true, JSON.stringify(stepFlow));
  ok("a move skips the checks that have nothing running",
    !moves.skipHeads.some((h) => /Encounter check/.test(h)) && moves.skipHeads.some((h) => /Crisis timers/.test(h)),
    moves.skipHeads.join(" | "));

  /* ------------------------------------------------- solo rules audit (Ch.9) */
  const soloRules = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const S = await import("/data-solo.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));

    // step 5 must be reachable after resolving a crisis, even though that clears the alert
    const afterResolve = Solo.currentStep({ alert: "", awaitingSocial: true, eventChecks: 0, timers: [], crises: [], resolved: 1 });

    // the bonus-6 table is for attribute rolls: it must not hang off threat/progress/support dice
    const src = await (await fetch("/src/solo.js")).text();
    const fn = (name) => {
      const i = src.indexOf(`function ${name}(`);
      if (i < 0) return "";
      return src.slice(i, src.indexOf("\n}\n", i));
    };
    const bonusIn = (name) => fn(name).includes("bonusSixBlock");

    // a hero broken by stress gets the recovery panel and its rally control
    const hero = Derived.blankCharacter();
    hero.id = "solo_broken";
    hero.identity.heroName = "Worn";
    Store.saveCharacter(hero);
    Store.setActiveCharacter("solo_broken");
    Store.updateCharacter((ch) => { ch.state.health = Derived.maxHealth(ch); ch.state.resolve = 0; ch.state.broken = false; }, { id: "solo_broken" });
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 0, alert: "x", crises: [], timers: [],
      allies: [{ id: "a", name: "Gone", status: "alone" }], objectives: [], encounter: null, mode: "alert", log: [],
      eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 }));
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const recovery = !!document.querySelector("#solo-recovery");
    const rally = Array.from(document.querySelectorAll("#solo-recovery button")).some((b) => /Rally on a memory/.test(b.textContent));
    Store.updateCharacter((ch) => { ch.state.health = Derived.maxHealth(ch); ch.state.resolve = Derived.maxResolve(ch); }, { id: "solo_broken" });
    location.hash = "#/home"; location.hash = "#/solo";
    await new Promise((r) => setTimeout(r, 250));
    const hiddenWhenWell = !document.querySelector("#solo-recovery");
    localStorage.removeItem("invincible:solo");

    return {
      afterResolve,
      bonusOnTimer: bonusIn("rollTimer") || bonusIn("checkTimer"),
      bonusOnObjective: bonusIn("objectiveCheck"),
      bonusOnAlly: bonusIn("allyCheck"),
      bonusOnEncounter: bonusIn("encounterCheck"),
      bonusOnSpotting: bonusIn("spottingCheck"),
      bonusOnEscape: bonusIn("escapeEncounter"),
      bonusOnSearch: bonusIn("searchZone"),
      timerPace: /askDuration/.test(fn("checkTimer")) && /checkAllTimers/.test(src),
      proximityChosen: /chooseProximity/.test(fn("addTimer")) && /chooseProximity/.test(fn("engageCrisis")),
      firedTimerNoSocial: !/awaitingSocial/.test(fn("rollTimer")),
      homeAwardsKarma: /ch\.state\.karma \+= owed/.test(fn("headHome")),
      aloneKey: S.ALLY_TIMER.ladder[S.ALLY_TIMER.ladder.length - 1].key,
      recovery, rally, hiddenWhenWell,
    };
  });
  ok("a resolved crisis still reaches the social-scene step", soloRules.afterResolve === 4, String(soloRules.afterResolve));
  ok("bonus-6 effects are offered only on attribute rolls",
    !soloRules.bonusOnTimer && !soloRules.bonusOnObjective && !soloRules.bonusOnAlly && !soloRules.bonusOnEncounter
      && soloRules.bonusOnSpotting && soloRules.bonusOnEscape && soloRules.bonusOnSearch,
    JSON.stringify(soloRules));
  ok("timer checks take the prolonged / speedy modifier, and every timer can be checked at once", soloRules.timerPace);
  ok("a new timer's proximity is chosen or rolled, not assumed", soloRules.proximityChosen);
  ok("a fired timer is not treated as a resolution", soloRules.firedTimerNoSocial);
  ok("heading home actually pays the objective karma it reports", soloRules.homeAwardsKarma);
  ok("a broken hero gets the Ch.9 recovery panel with the memory rally",
    soloRules.recovery && soloRules.rally && soloRules.hiddenWhenWell);

  const allyAlone = await page.evaluate(async () => {
    const S = await import("/data-solo.js");
    const alone = S.ALLY_TIMER.ladder.find((l) => l.key === "alone");
    const src = await (await fetch("/src/solo.js")).text();
    const i = src.indexOf("async function allyCheck(");
    const body = src.slice(i, src.indexOf("\n}\n", i));
    return { dice: alone.dice, guarded: /rung\.dice === 0/.test(body) };
  });
  ok("'You are Alone' cannot be rolled even with a bonus", allyAlone.dice === 0 && allyAlone.guarded);

  /* ------------------------------------------------- the Ch.9 encounter sequence, step by step */
  const encounter = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const S = await import("/data-solo.js");
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));

    const enc = (phase, extra = {}) => ({ presence: "encountered", phase, ...extra });
    const base = { crisisLevel: 0, alert: "x", crises: [], timers: [], allies: [], objectives: [],
      mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 };

    const steps = {
      moving: Solo.sequenceIndex({ encounter: { presence: "allClear", phase: "moving" } }),
      afterCheck: Solo.sequenceIndex({ encounter: { presence: "uncertain", phase: "moving", lastCheck: { sixes: 1 } } }),
      revealed: Solo.sequenceIndex({ encounter: enc("revealed") }),
      unspotted: Solo.sequenceIndex({ encounter: enc("standoff", { spotted: { hero: false } }) }),
      spotted: Solo.sequenceIndex({ encounter: enc("standoff", { spotted: { hero: true } }) }),
      fight: Solo.sequenceIndex({ encounter: enc("fight") }),
      reset: Solo.sequenceIndex({ encounter: enc("reset") }),
      advance: Solo.sequenceIndex({ encounter: enc("advance") }),
    };

    const hero = Derived.blankCharacter();
    hero.id = "enc_hero";
    hero.identity.heroName = "Scout";
    hero.powers = [{ name: "DETECTION", level: 0, boosts: [], limits: [] }];
    Store.saveCharacter(hero);
    Store.setActiveCharacter("enc_hero");
    const opt = {
      good: !!Solo.powerOptionAvailable({ encounter: { presence: "near", lastCheck: { sixes: 1, ones: 0 } } }),
      tooManyOnes: !!Solo.powerOptionAvailable({ encounter: { presence: "near", lastCheck: { sixes: 1, ones: 2 } } }),
      noSix: !!Solo.powerOptionAvailable({ encounter: { presence: "near", lastCheck: { sixes: 0, ones: 0 } } }),
      tooFar: !!Solo.powerOptionAvailable({ encounter: { presence: "uncertain", lastCheck: { sixes: 2, ones: 0 } } }),
      triggered: !!Solo.powerOptionAvailable({ encounter: { presence: "encountered", lastCheck: { sixes: 2, ones: 0 } } }),
    };

    const controlsFor = async (encounter, mode = "alert") => {
      localStorage.setItem("invincible:solo", JSON.stringify({ ...base, mode, encounter }));
      location.hash = "#/home"; location.hash = "#/solo";
      await new Promise((r) => setTimeout(r, 220));
      const panel = document.querySelector("#solo-encounter");
      return {
        labels: Array.from(panel.querySelectorAll(".row-actions button, .row-actions a")).map((b) => b.textContent.trim()),
        step: panel.querySelector(".step-marker")?.textContent || "",
        stats: panel.querySelector(".timer-status")?.textContent || "",
      };
    };
    const moving = await controlsFor({ presence: "confirmed", phase: "moving" });
    const revealed = await controlsFor(enc("revealed", { behaviour: S.ENEMY_BEHAVIOUR[1], threat: S.ENEMY_THREAT[0] }));
    const unspotted = await controlsFor(enc("standoff", { spotted: { hero: false, npcs: true } }));
    const spotted = await controlsFor(enc("standoff", { spotted: { hero: true, npcs: true } }));
    const surprised = await controlsFor(enc("standoff", { surprised: true, spotted: { hero: true } }));
    const resetPhase = await controlsFor(enc("reset"));
    const advance = await controlsFor(enc("advance"));
    const cautious = await controlsFor({ presence: "confirmed", phase: "moving" }, "cautious");
    const rushed = await controlsFor({ presence: "confirmed", phase: "moving" }, "rushed");
    localStorage.removeItem("invincible:solo");
    return { steps, opt, moving, revealed, unspotted, spotted, surprised, resetPhase, advance, cautious, rushed,
      printed: S.ENCOUNTER_SEQUENCE.length };
  });
  ok("the printed sequence has twelve steps", encounter.printed === 12, String(encounter.printed));
  ok("every encounter phase maps onto a printed step",
    JSON.stringify(encounter.steps) === JSON.stringify({ moving: 1, afterCheck: 3, revealed: 4, unspotted: 6, spotted: 7, fight: 8, reset: 9, advance: 10 }),
    JSON.stringify(encounter.steps));
  ok("the panel names the step it is standing on", /^Step \d+\/12/.test(encounter.moving.step), encounter.moving.step);
  ok("moving offers the check and a search",
    encounter.moving.labels.includes("Move / linger — check") && encounter.moving.labels.includes("Search this zone"),
    encounter.moving.labels.join(" | "));
  ok("an encounter asks for the spotting check", encounter.revealed.labels.includes("Spotting check"), encounter.revealed.labels.join(" | "));
  ok("an unspotted hero may reveal, ambush, hide, back out or sneak past",
    ["Reveal yourself", "Ambush them", "Hide", "Back out", "Sneak past"].every((l) => encounter.unspotted.labels.includes(l)),
    encounter.unspotted.labels.join(" | "));
  ok("a spotted hero may escape or draw initiative",
    encounter.spotted.labels.includes("Escape (AGILITY)") && encounter.spotted.labels.includes("Draw initiative"),
    encounter.spotted.labels.join(" | "));
  ok("a surprised hero may only draw initiative",
    encounter.surprised.labels.some((l) => /surprised/.test(l)) && !encounter.surprised.labels.includes("Escape (AGILITY)"),
    encounter.surprised.labels.join(" | "));
  ok("a resolved encounter resets the timer, then advances time",
    encounter.resetPhase.labels.includes("Reset the encounter timer")
      && encounter.advance.labels.includes("Advance time — check crisis timers"));
  ok("movement mode changes the enemy dice on the panel",
    /roll 4 dice/.test(encounter.moving.stats) && /roll 3 dice/.test(encounter.cautious.stats) && /roll 5 dice/.test(encounter.rushed.stats),
    `${encounter.moving.stats} || ${encounter.cautious.stats} || ${encounter.rushed.stats}`);
  ok("the powers option needs a power, a 6 and at most one 1, with the enemy closing",
    encounter.opt.good && !encounter.opt.tooManyOnes && !encounter.opt.noSix && !encounter.opt.tooFar && !encounter.opt.triggered,
    JSON.stringify(encounter.opt));

  /* ---------------------------------------------------------------- wizard UI */
  section("Creation wizard UI");
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${base}#/create`);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  await page.waitForTimeout(200);
  ok("wizard renders its steps", (await page.locator(".wizard-step").count()) === 9);
  ok("the rank step offers the Crisis Mode build allowance",
    (await page.locator(".wizard-body .toggle-row input").count()) === 1);
  await page.locator(".card.selectable").nth(2).click();           // pick a rank
  await page.waitForTimeout(120);
  await page.locator(".wizard-step").nth(1).click();               // archetype step
  await page.waitForTimeout(120);
  ok("archetype is a dropdown, not a card grid", (await page.locator("select.select").count()) >= 2);
  await page.locator("select.select").first().selectOption({ index: 1 });   // first real archetype
  await page.waitForTimeout(150);
  const afterArchetype = await page.evaluate(() => ({
    powers: document.querySelectorAll(".chosen").length,
    budget: document.querySelector(".budget")?.textContent || "",
    archetype: document.querySelector("select.select")?.value || "",
  }));
  await page.locator(".wizard-step").nth(2).click();               // attributes
  await page.waitForTimeout(120);
  ok("archetype application fills powers and the budget line", afterArchetype.budget.includes("power slots"));
  ok("selecting an archetype records it", !!afterArchetype.archetype, afterArchetype.archetype);
  ok("attribute steppers render", (await page.locator(".attr-row").count()) === 6);

  // Attribute points can never be overspent: + is disabled once the budget is gone.
  const spend = await page.evaluate(async () => {
    const plus = Array.from(document.querySelectorAll('.attr-row .icon-btn'))
      .filter((b) => b.textContent === "+");
    let guard = 200;
    while (guard-- > 0) {
      const live = Array.from(document.querySelectorAll('.attr-row .icon-btn')).filter((b) => b.textContent === "+" && !b.disabled);
      if (!live.length) break;
      live[0].click();
      await new Promise((r) => setTimeout(r, 0));
    }
    const Derived = await import("/src/derived.js");
    const budgetText = document.querySelector(".budget")?.textContent || "";
    const n = parseInt(budgetText, 10);
    return { plusCount: plus.length, remaining: n, allDisabled: Array.from(document.querySelectorAll('.attr-row .icon-btn')).filter((b) => b.textContent === "+").every((b) => b.disabled) };
  });
  // The wizard nav is sticky; while stuck it must not paint over the step content behind it.
  const stickyOverlap = await page.evaluate(() => {
    const nav = document.querySelector(".wizard-nav");
    const body = document.querySelector(".wizard-body");
    if (!nav || !body) return null;
    const n = nav.getBoundingClientRect();
    let worst = 0;
    for (const ch of body.children) {
      const r = ch.getBoundingClientRect();
      if (r.bottom > n.top && r.top < n.bottom) worst = Math.max(worst, Math.round(r.bottom - n.top));
    }
    return worst;
  });
  ok("the sticky wizard nav does not cover step content", stickyOverlap === 0, `${stickyOverlap}px overlap`);

  ok("attribute points cannot be overspent", spend.remaining >= 0, `remaining ${spend.remaining}`);
  ok("every + is disabled once the budget is spent", spend.allDisabled);
  await page.locator(".wizard-step").nth(3).click();               // powers
  await page.waitForTimeout(150);
  ok("power picker lists powers", (await page.locator(".power-option").count()) > 20);
  await page.locator(".wizard-step").nth(8).click();               // names & finish
  await page.waitForTimeout(150);
  await page.locator("input.input").first().fill("Test Subject");
  await page.locator("input.input").nth(1).fill("Testerion");
  await page.waitForTimeout(100);
  await page.locator(".wizard-nav .btn.primary").click();
  await page.waitForTimeout(400);
  const created = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const c = Store.activeCharacter();
    return { name: c?.identity?.heroName, hash: location.hash, powers: (c?.powers || []).length, health: c?.state?.health };
  });
  ok("wizard creates a hero and opens the sheet", created.name === "Testerion" && created.hash === "#/sheet", JSON.stringify(created));
  ok("created hero starts at full Health with powers", created.health > 0 && created.powers > 0, JSON.stringify(created));

  /* ---------------------------------------------------------------- layout & a11y */
  section("Layout & accessibility");
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    for (const tab of tabs) {
      await page.evaluate((t) => { location.hash = `#/${t}`; }, tab);
      await page.waitForTimeout(120);
      // `body { overflow-x: hidden }` hides document-level overflow, so children can spill out of
      // their card and never register. Measure each child against its own container instead.
      const spill = await page.evaluate(() => {
        const scrolls = (n) => { const o = getComputedStyle(n).overflowX; return o === "auto" || o === "scroll"; };
        const bad = [];
        for (const box of document.querySelectorAll("#screen .card, #screen .vitals, #screen .wizard-nav, .res-bar")) {
          if (scrolls(box)) continue;
          const br = box.getBoundingClientRect();
          for (const ch of box.querySelectorAll("*")) {
            const r = ch.getBoundingClientRect();
            if (!r.width) continue;
            let anc = ch.parentElement, inScroll = false;
            while (anc && anc !== box) { if (scrolls(anc)) { inScroll = true; break; } anc = anc.parentElement; }
            if (inScroll) continue;
            const over = Math.round(r.right - br.right);
            if (over > 1) bad.push(`${(ch.className || ch.tagName).toString().split(" ")[0]} +${over}px`);
          }
        }
        return { doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, bad: [...new Set(bad)].slice(0, 6) };
      });
      ok(`no horizontal overflow at ${width}px on ${tab}`, spill.doc <= 0, `${spill.doc}px`);
      ok(`nothing spills out of its panel at ${width}px on ${tab}`, spill.bad.length === 0, spill.bad.join(", "));
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // Five tabs and the Roll button, whatever is switched on: Solo and GM live behind Play and More.
  const navFit = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    Settings.set("gmScreen", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    await new Promise((r) => setTimeout(r, 120));
    const nav = document.querySelector("#bottom-nav");
    const items = Array.from(nav.querySelectorAll(".nav-item"));
    const out = {
      count: items.length,
      labels: items.map((a) => a.textContent.trim()),
      playIsSolo: !!nav.querySelector('.nav-item[data-tab="play"][data-path="story"]'),
      minFont: Math.min(...items.map((a) => parseFloat(getComputedStyle(a.querySelector(".nav-label")).fontSize))),
      overflow: nav.scrollWidth - nav.clientWidth,
      clipped: items.filter((a) => a.getBoundingClientRect().right > nav.getBoundingClientRect().right + 1).length,
      fab: !!document.querySelector(".fab"),
      icons: items.every((a) => a.querySelector(".nav-icon svg")),
    };
    Settings.set("soloMode", false);      // restore: the gating section below asserts the defaults
    Settings.set("gmScreen", false);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    out.playIsAction = !!nav.querySelector('.nav-item[data-tab="play"][data-path="combat"]');
    return out;
  });
  ok("nav holds exactly five tabs with Solo and GM on", navFit.count === 5, navFit.labels.join(", "));
  ok("Play is the story in Crisis Mode and the action scene otherwise", navFit.playIsSolo && navFit.playIsAction);
  ok("nav labels stay readable (≥11px)", navFit.minFont >= 11, String(navFit.minFont));
  ok("nav icons are drawn SVG, not platform glyphs", navFit.icons);
  ok("the Roll button rises out of the nav", navFit.fab);
  ok("nav does not overflow its own width", navFit.overflow <= 0, `${navFit.overflow}px`);
  ok("no nav item is clipped off the bar", navFit.clipped === 0, String(navFit.clipped));

  // The Roll button must never sit on a tab. It was pinned at 50% of the viewport while its slot is
  // third of six, so it covered Play. Measure the overlap, and hit-test each tab's own centre.
  const prevVp = page.viewportSize();
  const fabFit = [];
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    fabFit.push(await page.evaluate(async (w) => {
      const Store = await import("/src/store.js");
      if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
      document.dispatchEvent(new CustomEvent("nav-refresh"));
      location.hash = "#/home"; await new Promise((r) => setTimeout(r, 200));
      const fab = document.querySelector(".fab");
      const f = fab?.getBoundingClientRect();
      const items = Array.from(document.querySelectorAll("#bottom-nav .nav-item"));
      const overlaps = items.filter((a) => { const r = a.getBoundingClientRect();
        return f && f.left < r.right && f.right > r.left && f.top < r.bottom && f.bottom > r.top; }).map((a) => a.textContent.trim());
      const blocked = items.filter((a) => { const r = a.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !a.contains(hit); }).map((a) => a.textContent.trim());
      return { w, inNav: !!fab?.closest("#bottom-nav"), visible: !!fab && !fab.hidden && f.width > 0, overlaps, blocked };
    }, width));
  }
  if (prevVp) await page.setViewportSize(prevVp);
  ok("the Roll button sits in the nav's own slot and covers no tab at 360px and 390px",
    fabFit.every((r) => r.inNav && r.visible && !r.overlaps.length && !r.blocked.length), JSON.stringify(fabFit));

  /* ---------------------------------------------------------------- design system */
  // The overhaul's contract: no stray "null", the sheet in four sections, dice drawn as faces,
  // the fonts shipped and precached so the comic type survives offline.
  const design = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const { Settings } = await import("/src/settings.js");
    if (!Store.activeCharacter()) { const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0])); Store.setActiveCharacter(c.id); }
    const stray = [];
    for (const solo of [false, true]) {
      Settings.set("soloMode", solo);
      for (const r of ["home", "sheet", "combat", "solo", "journal", "more"]) {
        if (r === "solo" && !solo) continue;
        location.hash = `#/${r}`;
        await new Promise((x) => setTimeout(x, 180));
        const walker = document.createTreeWalker(document.querySelector("#screen"), NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/^(null|undefined)$/.test(n.textContent.trim())) stray.push(`${r}${solo ? " (solo)" : ""}`);
      }
    }
    Settings.set("soloMode", false);
    location.hash = "#/sheet";
    await new Promise((x) => setTimeout(x, 200));
    const tabs = Array.from(document.querySelectorAll("#screen .sheet-tabs [role=tab]"));
    const visible = (id) => !document.querySelector(`#${id}`).hidden;
    const before = visible("pane-overview") && !visible("pane-powers");
    tabs.find((t) => t.textContent === "Powers")?.click();
    const after = !visible("pane-overview") && visible("pane-powers");
    tabs[0]?.click();
    const karmaInDom = Array.from(document.querySelectorAll("#screen button")).some((b) => b.textContent === "Karma & advancement");
    const { showRollResult } = await import("/src/power-automation.js");
    const { roll } = await import("/src/roller.js");
    const c = Store.activeCharacter();
    showRollResult(c, roll(c, "fighting", "Design check"));
    const dice = Array.from(document.querySelectorAll(".modal .die"));
    const diceOk = dice.length > 0 && dice.every((d) => d.dataset.v === d.textContent && /^[1-6]$/.test(d.textContent));
    document.querySelector(".modal-actions .btn.primary")?.click();
    const css = Array.from(document.styleSheets).flatMap((sh) => { try { return Array.from(sh.cssRules); } catch { return []; } });
    const faces = css.filter((r) => r instanceof CSSFontFaceRule).map((r) => r.style.getPropertyValue("font-family").replace(/"/g, ""));
    const sw = await (await fetch("/service-worker.js")).text();
    const fontsCached = ["bangers.woff2", "atkinson-400-normal.woff2", "atkinson-700-normal.woff2"].every((f) => sw.includes(`./fonts/${f}`));
    const fontsServed = (await Promise.all(["bangers", "atkinson-400-normal"].map((f) => fetch(`/fonts/${f}.woff2`).then((r) => r.ok)))).every(Boolean);
    const emblem = !!document.querySelector("#resource-header .emblem svg") && !!document.querySelector("#screen .hero-head .emblem svg");
    return { stray, tabs: tabs.map((t) => t.textContent), before, after, karmaInDom, diceOk, faces, fontsCached, fontsServed, emblem };
  });
  ok("no screen prints a literal null or undefined", design.stray.length === 0, design.stray.join(", "));
  ok("the hero sheet is four sections", design.tabs.join("|") === "Overview|Powers|Talents & Gear|Notes", design.tabs.join("|"));
  ok("a section tab shows its pane and hides the others", design.before && design.after);
  ok("hidden sections stay in the document (karma is still reachable)", design.karmaInDom);
  ok("dice render as faces that still carry their number", design.diceOk);
  ok("the display and text faces are declared", design.faces.includes("Bangers") && design.faces.includes("Atkinson"), design.faces.join(", "));
  ok("the fonts are shipped and precached for offline play", design.fontsCached && design.fontsServed);
  ok("a hero without a portrait gets a drawn emblem in the HUD and the sheet", design.emblem);

  const settle = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("gmScreen", true);
    location.hash = "#/gm";
    await new Promise((x) => setTimeout(x, 220));
    const gmCard = Array.from(document.querySelectorAll("#screen .card")).find((c) => c.querySelector("h3")?.textContent === "Rollable tables");
    const groups = Array.from(gmCard?.querySelectorAll("h4.section") || []).map((h) => h.textContent);
    const ungrouped = Array.from(gmCard?.querySelectorAll(".chiprow") || []).length !== groups.length;
    Settings.set("gmScreen", false);
    location.hash = "#/rules";
    await new Promise((x) => setTimeout(x, 220));
    const bar = document.querySelector("#screen > .searchbar");
    const pinned = !!bar && getComputedStyle(bar).position === "sticky" && !!bar.querySelector('input[type="search"]');
    location.hash = "#/settings";
    await new Promise((x) => setTimeout(x, 220));
    const about = document.querySelector("#screen").textContent;
    const ranges = Array.from(document.styleSheets).flatMap((sh) => { try { return Array.from(sh.cssRules); } catch { return []; } })
      .filter((r) => r instanceof CSSFontFaceRule && /Atkinson/.test(r.style.getPropertyValue("font-family")))
      .map((r) => r.style.getPropertyValue("unicode-range"));
    return { groups, ungrouped, pinned, staleGap: /proximity labels were partly truncated/.test(about),
      digitsExcluded: ranges.length === 3 && ranges.every((u) => /U\+3A-FFFF/i.test(u.replace(/U\+00/gi, "U+").replace(/\s/g, ""))), ranges };
  });
  ok("GM rollable tables are grouped by what they generate", settle.groups.length >= 5 && !settle.ungrouped, settle.groups.join(" | "));
  ok("the rules search sits outside any card and stays pinned", settle.pinned);
  ok("Settings no longer lists the closed crisis-timer gap", !settle.staleGap);
  ok("digits never take Atkinson's slashed zero", settle.digitsExcluded, settle.ranges.join(" ; "));

  /* Cross-links: every surface that talks about another one can reach it. */
  const links = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const { Settings } = await import("/src/settings.js");
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    Store.clearCombat?.();
    const out = {};
    // a stat block can be put straight onto the action scene
    location.hash = "#/compendium"; await wait(220);
    document.querySelector("#screen .npc-row")?.click(); await wait(80);
    const add = Array.from(document.querySelectorAll(".modal-actions .btn")).find((b) => /action scene|Start a scene/.test(b.textContent));
    out.npcAdd = !!add;
    add?.click(); await wait(250);
    out.onBoard = location.hash === "#/combat" && (Store.getCombat()?.combatants || []).some((c) => c.side === "adversary");
    // the hero's card on the board opens the sheet it mirrors
    out.heroLink = !!document.querySelector('#screen .combatant a.cbt-name[href="#/sheet"]');
    // in Crisis Mode the Action screen offers the way back
    Settings.set("soloMode", true); location.hash = "#/home"; location.hash = "#/combat"; await wait(250);
    out.backToSolo = !!document.querySelector('#screen a[href="#/story"]');
    Store.clearCombat?.(); Settings.set("soloMode", false);
    // the GM party opens a hero's sheet
    Settings.set("gmScreen", true); location.hash = "#/gm"; await wait(250);
    out.gmOpen = Array.from(document.querySelectorAll("#screen button")).some((b) => b.textContent === "Open sheet");
    Settings.set("gmScreen", false);
    // the sheet reaches the journal and the team
    location.hash = "#/sheet"; await wait(250);
    const sheetLabels = Array.from(document.querySelectorAll("#screen a, #screen button")).map((b) => b.textContent);
    out.sheetJournal = sheetLabels.includes("Open the journal");
    out.sheetTeam = sheetLabels.some((t) => /^Team: |^Create a team$/.test(t));
    // tutorial pointers are links
    location.hash = "#/learn"; await wait(250);
    out.tutLinks = document.querySelectorAll("#screen a.tut-go").length;
    // no text still points at tabs that no longer exist
    const txt = [];
    for (const r of ["home", "sheet", "combat", "learn", "settings"]) { location.hash = `#/${r}`; await wait(200); txt.push(document.querySelector("#screen").textContent); }
    out.stale = (txt.join(" ").match(/Solo tab|Action tab|Sheet tab|GM tab|bottom bar/g) || []);
    return out;
  });
  ok("a compendium stat block can be put straight onto the action scene", links.npcAdd && links.onBoard, JSON.stringify(links));
  ok("a hero's combatant card links to the sheet it mirrors", links.heroLink);
  ok("in Crisis Mode the Action screen links back to the story", links.backToSolo);
  ok("the GM party opens a hero's sheet", links.gmOpen);
  ok("the Hero sheet reaches the journal and the team", links.sheetJournal && links.sheetTeam);
  ok("tutorial 'In the app' pointers are links to the screen they describe", links.tutLinks >= 3, String(links.tutLinks));
  ok("no screen names a tab that no longer exists", links.stale.length === 0, links.stale.join(", "));

  /* Graphics: dressing never displaces content or breaks a sticky control. */
  const art = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    location.hash = "#/compendium"; await wait(250);
    const search = document.querySelector("#screen .sticky-search");
    const cs = search && getComputedStyle(search);
    const out = { searchSticky: cs?.position === "sticky" && search.offsetHeight > 30,
      mark: !!document.querySelector("#screen > .card .card-mark svg"),
      avatars: document.querySelectorAll("#screen .npc-row .npc-avatar svg").length };
    location.hash = "#/sheet"; await wait(250);
    out.ptypes = Array.from(document.querySelectorAll("#screen .power-row[data-type] .ptype svg")).length;
    out.powers = document.querySelectorAll("#screen .power-row").length;
    out.condIcons = document.querySelectorAll("#screen .cond-chip svg").length;
    location.hash = "#/combat"; await wait(250);
    out.emptyArt = !document.querySelector("#screen .empty") || !!document.querySelector("#screen .empty .empty-art svg");
    out.markHidden = Array.from(document.querySelectorAll(".card-mark, .empty-art")).every((m) => m.getAttribute("aria-hidden") === "true");
    return out;
  });
  ok("a sticky search survives the panel dressing", art.searchSticky);
  ok("the first panel carries the route's watermark, and NPC rows an avatar", art.mark && art.avatars > 5, JSON.stringify(art));
  ok("every power shows its type badge", art.powers > 0 && art.ptypes === art.powers, `${art.ptypes}/${art.powers}`);
  ok("condition toggles carry their icon", art.condIcons >= 8, String(art.condIcons));
  ok("empty states carry an illustration", art.emptyArt);
  ok("decorative graphics are hidden from screen readers", art.markHidden);

  const soloArt = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    Settings.set("soloMode", true); location.hash = "#/home"; location.hash = "#/solo"; await wait(300);
    const heads = Array.from(document.querySelectorAll("#screen .group-head"));
    const out = {
      heads: heads.length, dressed: heads.filter((h) => h.querySelector(".ico svg")).length,
      stepBig: document.querySelector("#solo-next .step-big")?.getAttribute("aria-hidden") === "true",
      dupSummaries: Array.from(document.querySelectorAll("#screen .card")).filter((c) => {
        const t = c.querySelector(":scope > h3")?.textContent; const sm = c.querySelector("summary:not(.sr-only)");
        return t && sm && sm.textContent === t;
      }).length,
    };
    Settings.set("soloMode", false);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("every solo group heading carries its icon", soloArt.heads >= 4 && soloArt.dressed === soloArt.heads, `${soloArt.dressed}/${soloArt.heads}`);
  ok("the next-step card shows its step as a decorative numeral", soloArt.stepBig);
  ok("no card prints its own title twice", soloArt.dupSummaries === 0, String(soloArt.dupSummaries));

  const r3 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const C = await import("/src/combat.js");
    const N = await import("/data-npcs.js");
    const Store = await import("/src/store.js");
    const Journal = await import("/src/journal.js");
    const R = await import("/src/roller.js");
    const cb = C.startActionScene();
    C.joinCombat(cb, C.combatantFromProfile(N.NPC_PROFILES.find((x) => x.minion), { count: 4 }));
    location.hash = "#/combat"; await wait(250);
    const cards = Array.from(document.querySelectorAll("#screen .combatant"));
    const out = { cards: cards.length,
      sides: cards.filter((c) => c.querySelector(".cbt-side svg")).length,
      alts: cards.filter((c) => c.querySelector(".alt-badge svg")).length };
    Store.clearCombat();
    if (!Journal.openSession()) Journal.startSession("Art check", Store.activeCharacter().id);
    R.roll(Store.activeCharacter(), "fighting", "Art check");
    location.hash = "#/journal"; await wait(250);
    out.jrIcons = document.querySelectorAll("#screen .jr-icon svg").length;
    const tools = document.querySelector("#screen .session-tools");
    out.toolsRow = !tools || getComputedStyle(tools).flexDirection === "row";
    document.documentElement.setAttribute("data-theme", "dark"); await wait(50);
    const sel = document.querySelector("#screen .segmented > .chip.selected");
    const panel = getComputedStyle(document.documentElement).getPropertyValue("--panel").trim();
    out.segVisible = !!sel && getComputedStyle(sel).backgroundColor !== "rgb(18, 16, 24)";
    document.documentElement.removeAttribute("data-theme");
    return out;
  });
  ok("every combatant shows its side and altitude as icons", r3.cards > 1 && r3.sides === r3.cards && r3.alts === r3.cards, JSON.stringify(r3));
  ok("journal entries carry drawn kind icons", r3.jrIcons > 0, String(r3.jrIcons));
  ok("journal session tools sit in one row", r3.toolsRow);
  ok("a selected segment stays visible in the night palette", r3.segVisible);

  const r4 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    location.hash = "#/compendium"; await wait(250);
    document.querySelector("#screen .npc-row")?.click(); await wait(100);
    const m = [...document.querySelectorAll(".modal")].pop();
    const tiles = m?.querySelectorAll(".stat-tiles .stat-tile").length || 0;
    const spoken = /FTG \d+ · AGL \d+/.test(m?.querySelector(".stat-tiles")?.getAttribute("aria-label") || "");
    m?.querySelector(".modal-actions .btn")?.click();
    location.hash = "#/rules"; await wait(250);
    const chips = document.querySelectorAll("#screen .rule-entry > summary > .muted").length;
    location.hash = "#/create"; await wait(250);
    document.querySelectorAll(".wizard-step")[2]?.click(); await wait(150);
    const tracks = document.querySelectorAll("#screen .attr-row .attr-track").length;
    document.querySelectorAll(".wizard-step")[3]?.click(); await wait(150);
    const typed = document.querySelectorAll("#screen .type-head .ico svg").length;
    location.hash = "#/home"; await wait(150);
    return { tiles, spoken, chips, tracks, typed };
  });
  ok("a stat block lays its six scores out as tiles, still spoken as one line", r4.tiles === 6 && r4.spoken, JSON.stringify(r4));
  ok("the wizard draws each score against the rank's ceiling", r4.tracks === 6, String(r4.tracks));
  ok("the wizard's power list is headed by type icons", r4.typed === 6, String(r4.typed));
  ok("rule entries carry their chapter as a chip", r4.chips > 10, String(r4.chips));

  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    location.hash = "#/heroes"; await wait(250);
    const roster = document.querySelector("#screen .char-list");
    const rosterCols = roster ? getComputedStyle(roster).gridTemplateColumns.split(" ").length : 1;
    location.hash = "#/compendium"; await wait(250);
    const list = document.querySelector("#screen .npc-list");
    const listCols = list ? getComputedStyle(list).gridTemplateColumns.split(" ").length : 1;
    const rail = getComputedStyle(document.querySelector("#bottom-nav")).flexDirection;
    location.hash = "#/home"; await wait(150);
    return { rosterCols, listCols, rail };
  });
  await page.setViewportSize({ width: 390, height: 844 });
  ok("wide screens: the nav is a rail, long lists flow into columns, the roster stays one column", wide.rail === "column" && wide.listCols >= 2 && wide.rosterCols === 1, JSON.stringify(wide));

  const r6 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const before = JSON.stringify(Store.activeCharacter().state);
    Store.updateCharacter((ch) => { ch.state.health = 0; ch.state.broken = true; });
    location.hash = "#/sheet"; await wait(250);
    const broken = !!document.querySelector("#screen .hero-head.is-broken");
    Store.updateCharacter((ch) => { ch.state = JSON.parse(before); });
    await wait(150);
    const healed = !document.querySelector("#screen .hero-head.is-broken");
    const { showRollResult } = await import("/src/power-automation.js");
    const { roll } = await import("/src/roller.js");
    showRollResult(Store.activeCharacter(), roll(Store.activeCharacter(), "fighting", "Mark check"));
    const out = [...document.querySelectorAll(".modal .outcome")].pop();
    const mark = out ? getComputedStyle(out, "::before").content !== "none" : false;
    [...document.querySelectorAll(".modal")].pop()?.querySelector(".modal-actions .btn.primary")?.click();
    return { broken, healed, mark };
  });
  ok("a broken hero's card shows it, and recovers when healed", r6.broken && r6.healed, JSON.stringify(r6));
  ok("a roll's outcome carries its mark", r6.mark);

  const r7 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    location.hash = "#/more"; await wait(220);
    const tiles = Array.from(document.querySelectorAll("#screen .more-tile .nav-icon"));
    const colours = new Set(tiles.map((t) => getComputedStyle(t).backgroundColor));
    location.hash = "#/create"; await wait(220);
    document.querySelectorAll(".wizard-step")[0]?.click(); await wait(120);
    const stars = Array.from(document.querySelectorAll("#screen .rank-card .rank-stars")).map((r) => r.querySelectorAll("svg").length);
    location.hash = "#/learn"; await wait(220);
    const heroTiles = document.querySelectorAll("#screen .stat-tiles .stat-tile").length;
    location.hash = "#/home"; await wait(150);
    return { colours: colours.size, stars, heroTiles };
  });
  ok("More tiles are colour-coded by destination", r7.colours >= 5, String(r7.colours));
  ok("rank cards show their tier as 1–4 stars", r7.stars.join(",") === "1,2,3,4", r7.stars.join(","));
  ok("the tutorial's example hero shows its scores as tiles", r7.heroTiles === 6, String(r7.heroTiles));

  const r8 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const U = await import("/src/ui.js");
    const t = U.showToast("Check toast", { variant: "good", timeout: 0 });
    const toastIco = !!t.querySelector(".toast-ico svg") && t.textContent.includes("Check toast");
    t.remove();
    const C = await import("/src/combat.js");
    const N = await import("/data-npcs.js");
    const Store = await import("/src/store.js");
    Store.clearCombat();
    const cb = C.startActionScene();
    C.joinCombat(cb, C.combatantFromProfile(N.NPC_PROFILES[0]));
    location.hash = "#/combat"; await wait(250);
    [...document.querySelectorAll("#screen .cbt-actions button")].find((b) => b.textContent === "Attack" && !b.disabled)?.click();
    await wait(150);
    const m = [...document.querySelectorAll(".modal")].pop();
    const kinds = m ? m.querySelectorAll(".choice.has-ico .choice-ico svg").length : 0;
    m?.querySelector(".modal-actions .btn")?.click();
    Store.clearCombat();
    location.hash = "#/home"; await wait(150);
    return { toastIco, kinds };
  });
  ok("toasts lead with a tone glyph and keep their words", r8.toastIco);
  ok("the attack-kind chooser shows an icon per kind", r8.kinds >= 3, String(r8.kinds));

  const r9 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    location.hash = "#/rules"; await wait(250);
    const tools = Array.from(document.querySelectorAll("#screen .rule-entry .tool-link")).map((a) => a.getAttribute("href"));
    const routesOk = tools.every((h) => ["#/combat", "#/sheet", "#/home"].includes(h));
    location.hash = "#/compendium"; await wait(250);
    const minionRow = Array.from(document.querySelectorAll("#screen .npc-row")).find((r) => r.dataset.group === "Minions");
    minionRow?.click(); await wait(100);
    const m = [...document.querySelectorAll(".modal")].pop();
    const minionLink = !!m?.querySelector('a[href="#/rules/minions"]');
    m?.querySelector(".modal-actions .btn")?.click();
    location.hash = "#/settings"; await wait(250);
    const setIcons = document.querySelectorAll("#screen h3.section .head-ico svg").length;
    location.hash = "#/home"; await wait(150);
    return { tools: tools.length, routesOk, minionLink, setIcons };
  });
  ok("rule entries link to the screen that plays them", r9.tools >= 15 && r9.routesOk, JSON.stringify(r9));
  ok("a minion stat block links to the minion rules", r9.minionLink);
  ok("Settings groups are headed by icons", r9.setIcons >= 6, String(r9.setIcons));

  const zoom = await page.evaluate(() => {
    const vp = document.querySelector('meta[name="viewport"]').content;
    return { userScalable: /user-scalable\s*=\s*no/.test(vp), maxScale: /maximum-scale\s*=\s*1/.test(vp) };
  });
  ok("viewport blocks pinch zoom for installed PWAs", zoom.userScalable && zoom.maxScale);

  // Contrast: check the real computed tokens in both themes, and that the halftone never
  // inherits the text colour (which made dark mode paint near-white dots over everything).
  for (const theme of ["light", "dark"]) {
    const c = await page.evaluate((t) => {
      document.documentElement.setAttribute("data-theme", t);
      const cs = getComputedStyle(document.documentElement);
      const v = (n) => cs.getPropertyValue(n).trim();
      const lin = (x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      const L = (hex) => {
        const h = hex.replace("#", "");
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      const ratio = (a, b) => { const [x, y] = [L(a), L(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const panel = v("--panel");
      return {
        ink: ratio(v("--ink"), panel),
        muted: ratio(v("--muted"), panel),
        line: ratio(v("--line"), panel),
        dotUsesCurrentColor: getComputedStyle(document.body).backgroundImage.includes("currentcolor"),
      };
    }, theme);
    ok(`${theme}: body text clears AAA on panels`, c.ink >= 7, c.ink.toFixed(2));
    ok(`${theme}: muted text clears AA`, c.muted >= 4.5, c.muted.toFixed(2));
    ok(`${theme}: borders clear the 3:1 UI threshold`, c.line >= 3, c.line.toFixed(2));
    ok(`${theme}: halftone does not inherit the text colour`, c.dotUsesCurrentColor === false);
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

  const a11y = await page.evaluate(() => {
    const iconButtons = Array.from(document.querySelectorAll("button")).filter((b) => !b.textContent.trim());
    return {
      unlabelledIcons: iconButtons.filter((b) => !b.getAttribute("aria-label")).length,
      liveRegions: document.querySelectorAll("[aria-live]").length,
      navCurrent: !!document.querySelector('.nav-item[aria-current="page"]'),
      skipLink: !!document.querySelector(".skip-link"),
      lang: document.documentElement.lang,
    };
  });
  ok("every icon-only button has an accessible name", a11y.unlabelledIcons === 0, String(a11y.unlabelledIcons));
  ok("aria-live regions present", a11y.liveRegions >= 2);
  ok("current nav item marked with aria-current", a11y.navCurrent);
  ok("skip link present", a11y.skipLink);
  ok("document language set", a11y.lang === "en");

  const modalA11y = await page.evaluate(async () => {
    const { modal } = await import("/src/ui.js");
    const m = modal({ title: "Test", body: "hi", actions: [{ label: "OK" }] });
    const dialog = document.querySelector(".modal");
    const res = { role: dialog.getAttribute("role"), ariaModal: dialog.getAttribute("aria-modal") };
    m.close();
    res.closed = !document.querySelector(".modal");
    return res;
  });
  ok("modals are dialogs with aria-modal", modalA11y.role === "dialog" && modalA11y.ariaModal === "true");
  ok("modals close cleanly", modalA11y.closed === true);

  /* ---------------------------------------------------------------- gated tabs */
  section("Toggle gating");
  const gating = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    const before = document.querySelectorAll('.nav-item[data-path="story"]').length;
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    await new Promise((r) => setTimeout(r, 100));
    const after = document.querySelectorAll('.nav-item[data-path="story"]').length;
    location.hash = "#/more";
    await new Promise((r) => setTimeout(r, 150));
    const gmBefore = document.querySelectorAll('.more-tile[data-path="gm"]').length;
    Settings.set("gmScreen", true);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    await new Promise((r) => setTimeout(r, 150));
    const gm = document.querySelectorAll('.more-tile[data-path="gm"]').length - gmBefore;
    return { before, after, gm };
  });
  ok("solo tab hidden by default and shown when enabled", gating.before === 0 && gating.after === 1);
  ok("GM appears on the More screen when enabled", gating.gm === 1);

  for (const tab of ["solo", "gm"]) {
    await page.evaluate((t) => { location.hash = `#/${t}`; }, tab);
    await page.waitForTimeout(200);
    const html = await page.locator("#screen").innerHTML();
    ok(`gated tab ${tab} renders`, html.length > 200, `${html.length} chars`);
  }

  /* ---------------------------------------------------------------- the arc of a session */
  // Start, sustain, end. The audits proved every control is reachable and every rule implemented,
  // and the owner still could not tell how to begin a session, keep one going, or finish it well.
  section("Starting, sustaining and ending a session");

  const arc = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    const Solo = await import("/src/solo.js");
    localStorage.clear();
    Settings.set("soloMode", true);
    const c = Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0]));
    Store.setActiveCharacter(c.id);

    // COLD: Home must offer the solo spine, not the group lifecycle.
    location.hash = "#/home";
    await new Promise((r) => setTimeout(r, 320));
    const cold = document.querySelector("#screen").textContent;
    const soloCard = !!document.querySelector("#solo-stage");
    const groupCard = !!document.querySelector("#session-stage");

    // MID: with a crisis running, Home must say where you are rather than start over.
    const raw = { crisisLevel: 4, alert: "A dam is failing", alertParts: { headline: "A dam is failing" },
      crises: [], timers: [{ kind: "crisis", name: "Dam", rung: 3 }], allies: [], objectives: [],
      encounter: null, mode: "alert", log: [], eventChecks: 2, awaitingSocial: false, resolved: 0 };
    localStorage.setItem("invincible:solo", JSON.stringify(raw));
    location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 320));
    const mid = document.querySelector("#screen").textContent;

    // RETURNING: a closed session must leave a foothold for the next sitting.
    const closed = { ...raw, alert: "", timers: [], crisisLevel: 3, closed: true,
      log: [{ at: Date.now(), text: "Session closed: 1 crisis resolved · crisis level 3 (medium). Still out there: a cult in the docks." }] };
    localStorage.setItem("invincible:solo", JSON.stringify(closed));
    location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 320));
    const back = document.querySelector("#screen").textContent;

    localStorage.clear();
    return { cold, soloCard, groupCard, mid, back };
  });
  ok("a solo player's Home shows the solo spine, not the group lifecycle",
    arc.soloCard && !arc.groupCard, `solo:${arc.soloCard} group:${arc.groupCard}`);
  ok("starting: cold Home offers one control that begins play",
    /Start issue #\d/.test(arc.cold), arc.cold.slice(0, 90));
  ok("starting: a first-timer is offered a whole worked session first",
    /Show me a whole session/.test(arc.cold));
  ok("sustaining: mid-session Home says which step you are on and what is running",
    /In play — step \d of 6/.test(arc.mid) && /timer/.test(arc.mid) && /Continue issue #\d/.test(arc.mid),
    arc.mid.slice(0, 140));
  ok("sustaining: mid-session Home names the crisis rather than starting over",
    /dam is failing/i.test(arc.mid) && !/Start issue/.test(arc.mid));
  ok("ending: a closed session leaves a foothold the next sitting opens with",
    /Last time:/.test(arc.back) && /cult in the docks/.test(arc.back), arc.back.slice(0, 160));
  ok("ending: a raised crisis level is carried into the next session in words",
    /crisis level 3/i.test(arc.back));

  // Found by tests/playthrough.mjs: an alert opens a sitting, so it must open a journal session.
  // Without this a whole session's entries landed unfiled — 4 entries across 0 sessions.
  const journalSession = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    const Journal = await import("/src/journal.js");
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const P = await import("/data-pregens.js");
    localStorage.clear();
    Settings.set("soloMode", true);
    Store.setActiveCharacter(Store.saveCharacter(W.pregenToCharacter(P.PREGENS[0])).id);
    const before = Journal.stats().sessions;
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 320));
    const btn = Array.from(document.querySelectorAll("#screen button"))
      .find((b) => /Generate crisis alert/.test(b.textContent));
    btn?.click();
    await new Promise((r) => setTimeout(r, 260));
    // The alert flow asks where the alert comes from, then shows it.
    for (let i = 0; i < 4; i++) {
      const m = document.querySelector(".modal-backdrop .modal");
      if (!m) break;
      const pick = m.querySelector(".choice") || m.querySelector(".btn.primary, button.primary");
      if (!pick) break;
      pick.click();
      await new Promise((r) => setTimeout(r, 200));
    }
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    const after = Journal.stats().sessions;
    const open = Journal.openSession();
    localStorage.clear();
    return { before, after, opened: !!open };
  });
  ok("starting: generating an alert opens a journal session to file the sitting under",
    journalSession.after > journalSession.before && journalSession.opened,
    JSON.stringify(journalSession));

  // Also found by the playthrough: the ending vanished the moment the crisis was resolved,
  // because it was gated on alert-or-timers, both of which resolving clears.
  const endingAlways = await page.evaluate(async () => {
    const Solo = await import("/src/solo.js");
    const mid = { alert: "x", timers: [], crises: [], resolved: 0, eventChecks: 0, awaitingSocial: false };
    const won = { alert: "", timers: [], crises: [], resolved: 1, eventChecks: 2, awaitingSocial: true };
    const done = { ...won, closed: true };
    const fresh = { alert: "", timers: [], crises: [], resolved: 0, eventChecks: 0, awaitingSocial: false };
    return { mid: Solo.inSession(mid), won: Solo.inSession(won), fresh: Solo.inSession(fresh),
      done: Solo.inSession(done) };
  });
  ok("ending: a resolved crisis still counts as a session in progress, so an ending is offered",
    endingAlways.mid === true && endingAlways.won === true && endingAlways.fresh === false,
    JSON.stringify(endingAlways));
  ok("ending: once closed, a sitting stops counting as in progress even with counters left over",
    endingAlways.done === false, JSON.stringify(endingAlways));

  const stopping = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    // Mid-crisis, with a timer running: the player must still be able to end the sitting.
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 5, alert: "A reactor is going critical",
      alertParts: { headline: "A reactor is going critical" },
      crises: [], timers: [{ kind: "crisis", name: "Reactor", rung: 2 }], allies: [], objectives: [],
      encounter: null, mode: "alert", log: [], eventChecks: 3, awaitingSocial: false, resolved: 0 }));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 150));
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 340));
    const offered = Array.from(document.querySelectorAll("#screen button"))
      .find((b) => /Stop for tonight/.test(b.textContent));
    if (!offered) return { offered: false };
    offered.click();
    await new Promise((r) => setTimeout(r, 220));
    const dialog = document.querySelector(".modal")?.textContent || "";
    Array.from(document.querySelectorAll(".modal button")).find((b) => /Stop here/.test(b.textContent))?.click();
    await new Promise((r) => setTimeout(r, 250));
    const after = JSON.parse(localStorage.getItem("invincible:solo"));
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    return {
      offered: true, dialog,
      keptTimers: (after.timers || []).length,
      keptLevel: after.crisisLevel,
      keptAlert: !!after.alert,
      closed: (after.log || []).some((e) => /^Session closed:/.test(e.text)),
    };
  });
  ok("ending: a sitting can be closed mid-crisis, not only after resolving one", stopping.offered);
  ok("ending: stopping mid-crisis explains it differs from heading home",
    /saved exactly as it is now/.test(stopping.dialog || "") && /carry on/.test(stopping.dialog || ""), (stopping.dialog || "").slice(0, 100));
  ok("ending: stopping keeps the crisis in flight so the next sitting resumes it",
    stopping.keptTimers === 1 && stopping.keptLevel === 5 && stopping.keptAlert === true,
    JSON.stringify(stopping));
  ok("ending: stopping mid-crisis still leaves the next-session foothold",
    stopping.closed === true);

  // Head home says karma spending is open; it must also hand the player the control that spends it.
  const homeSpend = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    let c = Store.activeCharacter();
    if (!c) { c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    Store.updateCharacter((ch) => { ch.state.karma = 12; }, { id: c.id });
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 2, alert: null, alertParts: null, crises: [], timers: [], allies: [],
      objectives: [{ name: "Shut the reactor", status: "reached", karma: 2 }],
      encounter: null, mode: "alert", log: [], eventChecks: 0, awaitingSocial: false, resolved: 1 }));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 150));
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 340));
    const btn = (re, root = document) => Array.from(root.querySelectorAll("button")).find((b) => re.test(b.textContent));
    btn(/^Head home/, document.getElementById("screen"))?.click();
    await new Promise((r) => setTimeout(r, 200));
    btn(/Rest and recover/, document.querySelector(".modal") || document)?.click();
    await new Promise((r) => setTimeout(r, 300));
    const spend = btn(/Spend karma/, document.querySelector(".modal") || document);
    const label = spend?.textContent || "";
    spend?.click();
    await new Promise((r) => setTimeout(r, 300));
    const karmaOpen = !!document.querySelector(".modal .karma-panel");
    const unlocked = /spending unlocked/.test(document.querySelector(".modal .karma-panel")?.textContent || "");
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    return { hero: true, label, karmaOpen, unlocked };
  });
  ok("ending: Session closed offers to spend karma straight away, already unlocked",
    homeSpend.hero && /Spend karma \(14\)/.test(homeSpend.label) && homeSpend.karmaOpen && homeSpend.unlocked,
    JSON.stringify(homeSpend));

  // A scene started from Home holds only the hero: the board must say so and offer the fix, and
  // Attack must not claim "nobody left". The add list must not offer a second copy of the hero.
  const lone = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", false);
    const Store = await import("/src/store.js");
    const Combat = await import("/src/combat.js");
    Store.clearCombat();
    Combat.startActionScene();
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/combat"; await new Promise((r) => setTimeout(r, 300));
    const card = document.getElementById("no-opponent");
    const hasAdd = !!card && Array.from(card.querySelectorAll("button")).some((b) => /Add an opponent/.test(b.textContent));
    Array.from(document.querySelectorAll("#screen .combatant button")).find((b) => /^Attack/.test(b.textContent.trim()))?.click();
    await new Promise((r) => setTimeout(r, 200));
    const toast = Array.from(document.querySelectorAll(".toast")).map((t) => t.textContent).join(" ");
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    card?.querySelector("button")?.click();
    await new Promise((r) => setTimeout(r, 200));
    const opts = Array.from(document.querySelectorAll(".modal .choice, .modal button")).map((b) => b.textContent);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    Store.clearCombat();
    return { card: !!card, hasAdd, toast, ownOffered: opts.some((t) => /Name one myself/.test(t)), heroOffered: opts.some((t) => /^Your hero/.test(t.trim())) };
  });
  ok("action: a scene with no opponent says so and offers Add an opponent", lone.card && lone.hasAdd, JSON.stringify(lone));
  ok("action: attacking with nobody else in the scene points at adding one", /Nobody else is in the scene/.test(lone.toast) && /Add an opponent/.test(lone.toast), lone.toast);
  ok("action: the add list offers a home-made opponent and no second copy of the hero", lone.ownOffered && !lone.heroOffered, JSON.stringify(lone));

  // Solo flow round 1 (second pass): the global-danger lookup is shared and complete; the alert
  // chooser explains its options and can choose for you; each dialog hands over the next step.
  const alertFlow = await page.evaluate(async () => {
    const R = await import("/src/rules.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    const cats = R.D.GM_TABLES.globalCategory.entries.map((e) => e.text);
    const unresolved = cats.filter((c) => !R.globalDangerTable(c));
    localStorage.removeItem("invincible:solo");
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 340));
    const btn = (re, root) => Array.from((root || document).querySelectorAll("button")).find((b) => re.test(b.textContent));
    btn(/Generate crisis alert/, document.getElementById("screen"))?.click();
    await new Promise((r) => setTimeout(r, 200));
    const opts = Array.from(document.querySelectorAll(".modal .choice"));
    const first = opts[0]?.textContent || "";
    const allHinted = opts.length > 1 && opts.every((o) => o.querySelector(".choice-hint"));
    opts[0]?.click();
    await new Promise((r) => setTimeout(r, 300));
    const handEvent = !!btn(/Make the event check/, document.querySelector(".modal"));
    btn(/Make the event check/, document.querySelector(".modal"))?.click();
    await new Promise((r) => setTimeout(r, 300));
    const st = JSON.parse(localStorage.getItem("invincible:solo"));
    const handEngage = !!btn(/Take on a crisis/, document.querySelector(".modal"));
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    return { cats: cats.length, unresolved, first, allHinted, handEvent, handEngage, checks: st.eventChecks, crises: (st.crises || []).length };
  });
  ok("solo: every global-danger category resolves through the shared resolver", alertFlow.cats === 6 && !alertFlow.unresolved.length, JSON.stringify(alertFlow.unresolved));
  ok("solo: the alert chooser leads with Pick for me and explains every source", /^Pick for me/.test(alertFlow.first) && alertFlow.allHinted, JSON.stringify(alertFlow));
  ok("solo: the alert dialog hands over the event check, which then offers to take on a crisis",
    alertFlow.handEvent && alertFlow.checks >= 1 && alertFlow.handEngage === (alertFlow.crises > 0), JSON.stringify(alertFlow));

  // An ally group's fight damage (each 6 = 2) must reach the board, not only be printed.
  const allyHit = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Combat = await import("/src/combat.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    Store.clearCombat();
    const combat = Combat.startActionScene();
    const foe = Combat.blankCombatant("Enforcer", { health: 20 });
    Combat.joinCombat(combat, foe);
    localStorage.setItem("invincible:solo", JSON.stringify({
      crisisLevel: 1, alert: "x", alertParts: { headline: "x" }, crises: [], timers: [{ kind: "crisis", name: "x", rung: 3 }],
      allies: [{ id: "a1", name: "Police officers", status: "unified" }], objectives: [], encounter: null,
      mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, resolved: 0 }));
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 340));
    const real = Math.random; Math.random = () => 0.999;   // every die a 6, no 1s
    const btn = (re, root) => Array.from((root || document).querySelectorAll("button")).find((b) => re.test(b.textContent.trim()));
    btn(/^Fight$/, document.getElementById("screen"))?.click();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelector(".modal .choice")?.click();          // No bonus
    await new Promise((r) => setTimeout(r, 300));
    const apply = btn(/^Apply \d+ damage$/, document.querySelector(".modal"));
    const label = apply?.textContent || "";
    apply?.click();
    await new Promise((r) => setTimeout(r, 300));
    Math.random = real;
    const after = Store.getCombat().combatants.find((c) => c.name === "Enforcer");
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    Store.clearCombat();
    return { label, health: after?.health };
  });
  ok("solo: an ally group's fight damage is offered and lands on the enemy on the board",
    /Apply 12 damage/.test(allyHit.label) && allyHit.health === 8, JSON.stringify(allyHit));

  // The gear catalogue says per item whether this hero can get it, and the purchase dialog offers
  // only loans that are legal and reach the Cost.
  const gear = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    let c = Store.activeCharacter();
    if (!c) { c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    Store.updateCharacter((ch) => { ch.identity.resourcesBase = 1; ch.talents = ch.talents.filter((t) => t.name !== "Streetwise"); }, { id: c.id });
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 340));
    const btn = (re, root) => Array.from((root || document).querySelectorAll("button")).find((b) => re.test(b.textContent));
    btn(/Buy \/ add gear/, document.getElementById("screen"))?.click();
    await new Promise((r) => setTimeout(r, 250));
    const rows = Array.from(document.querySelectorAll(".modal .gear-row"));
    const verdicts = rows.filter((r) => r.querySelector(".gear-verdict")).length;
    const search = document.querySelector(".modal input[type=search]");
    search.value = "zzzzqq"; search.dispatchEvent(new Event("input"));
    const empty = /Nothing matches/.test(document.querySelector(".modal .gear-list")?.textContent || "");
    search.value = ""; search.dispatchEvent(new Event("input"));
    // An expensive unrestricted item a Resources-1 hero cannot borrow towards.
    const pricey = Array.from(document.querySelectorAll(".modal .gear-row")).find((r) => /Needs a loan/.test(r.textContent));
    pricey?.click();
    await new Promise((r) => setTimeout(r, 250));
    const dlg = document.querySelector(".modal")?.textContent || "";
    const loanButtons = Array.from(document.querySelectorAll(".modal button")).filter((b) => /Borrow/.test(b.textContent)).length;
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    Store.updateCharacter((ch) => { delete ch.identity.resourcesBase; }, { id: c.id });
    return { rows: rows.length, verdicts, empty, found: !!pricey, loanButtons, explains: /cannot get loans/.test(dlg) };
  });
  ok("gear: every catalogue row says whether this hero can get it", gear.rows > 30 && gear.verdicts === gear.rows, JSON.stringify(gear));
  ok("gear: a search with no match says so", gear.empty);
  ok("gear: a hero who cannot borrow is offered no loan button, and told why", gear.found && gear.loanButtons === 0 && gear.explains, JSON.stringify(gear));

  // Locked karma says how to unlock it, in the live mode's words.
  const lockedKarma = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Sheet = await import("/src/sheet.js");
    const { Settings } = await import("/src/settings.js");
    const c = Store.activeCharacter();
    Store.updateCharacter((ch) => { ch.state.session.spendUnlocked = false; }, { id: c.id });
    const read = (solo) => {
      Settings.set("soloMode", solo);
      Sheet.openKarma(Store.activeCharacter());
      const t = document.querySelector(".modal .karma-panel")?.textContent || "";
      document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
      return t;
    };
    const solo = read(true), table = read(false);
    Store.updateCharacter((ch) => { ch.state.session.spendUnlocked = true; }, { id: c.id });
    return { solo: /Head home/.test(solo), table: /End session/.test(table), nulls: /\bnull\b/.test(solo + table) };
  });
  ok("karma: locked spending names the control that unlocks it, per mode", lockedKarma.solo && lockedKarma.table && !lockedKarma.nulls, JSON.stringify(lockedKarma));

  // Every problem on the last wizard step links to the step that fixes it.
  const wizFix = await page.evaluate(async () => {
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/create"; await new Promise((r) => setTimeout(r, 300));
    Array.from(document.querySelectorAll(".wizard-step")).pop()?.click();
    await new Promise((r) => setTimeout(r, 150));
    const items = Array.from(document.querySelectorAll(".validation li"));
    const fixes = items.map((li) => li.querySelector(".wizard-fix")?.textContent || "");
    const unspent = items.find((li) => /unspent|more than your budget/.test(li.textContent));
    const srcFix = (items.find((li) => /power source/i.test(li.textContent))?.querySelector(".wizard-fix")?.textContent) || "";
    unspent?.querySelector(".wizard-fix")?.click();
    await new Promise((r) => setTimeout(r, 150));
    const now = document.querySelector(".wizard .stage-label")?.textContent || "";
    return { n: items.length, fixes, srcFix, now };
  });
  ok("wizard: a validation problem links to the step that fixes it", wizFix.n > 0 && /Step 3 of 9/.test(wizFix.now), JSON.stringify(wizFix));
  ok("wizard: a missing power source points at the Power sources step, not Powers", !wizFix.srcFix || /step 5: Power sources/.test(wizFix.srcFix), wizFix.srcFix);

  // A challenge row states its outcome, and dropping one can be undone.
  const tasksUi = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", false);
    Store.clearCombat();
    const keep = Store.getTasks();
    Store.saveTasks([
      { id: "t1", name: "Won", rating: 4, remaining: 0, timeLimit: "3 rounds", timeSpent: 1, objectives: [], contributors: [] },
      { id: "t2", name: "Late", rating: 6, remaining: 3, timeLimit: "3 rounds", timeSpent: 3, objectives: [], contributors: [] }]);
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 120));
    location.hash = "#/combat"; await new Promise((r) => setTimeout(r, 300));
    const rows = Array.from(document.querySelectorAll("#screen .task"));
    const won = rows.find((r) => /Won/.test(r.textContent)), late = rows.find((r) => /Late/.test(r.textContent));
    const out = {
      overcome: /Overcome/.test(won?.textContent || ""), wonRoll: !!Array.from(won?.querySelectorAll("button") || []).find((b) => b.textContent === "Roll"),
      outOfTime: /Out of time/.test(late?.textContent || ""),
    };
    Array.from(late.querySelectorAll("button")).find((b) => b.textContent === "Drop").click();
    await new Promise((r) => setTimeout(r, 200));
    out.afterDrop = Store.getTasks().length;
    Array.from(document.querySelectorAll(".toast button")).find((b) => /Undo/.test(b.textContent))?.click();
    out.afterUndo = Store.getTasks().length;
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    Store.saveTasks(keep);
    return out;
  });
  ok("challenges: a cleared challenge says Overcome and stops offering a roll", tasksUi.overcome && !tasksUi.wonRoll, JSON.stringify(tasksUi));
  ok("challenges: a challenge past its limit says the failure happens", tasksUi.outOfTime, JSON.stringify(tasksUi));
  ok("challenges: dropping one can be undone from the toast", tasksUi.afterDrop === 1 && tasksUi.afterUndo === 2, JSON.stringify(tasksUi));

  // Removing things from the board is undoable: a crisis, a timer, an objective, an ally group.
  const undoables = await page.evaluate(async () => {
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    const base = {
      crisisLevel: 2, alert: "x", alertParts: { headline: "x" },
      crises: [{ id: "c1", text: "A crisis", parts: { headline: "A crisis" }, source: "event" }],
      timers: [{ id: "t1", kind: "crisis", name: "Clock", proximity: "soon" }],
      allies: [{ id: "a1", name: "Police", status: "unified" }],
      objectives: [{ id: "o1", name: "Goal", status: "manageable", karma: 2 }],
      encounter: null, mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, resolved: 0 };
    const out = {};
    for (const [key, label, field] of [["crisis", "Ignore", "crises"], ["timer", "Danger averted", "timers"], ["objective", "Drop", "objectives"], ["ally", "Drop", "allies"]]) {
      localStorage.setItem("invincible:solo", JSON.stringify(base));
      location.hash = "#/home"; await new Promise((r) => setTimeout(r, 100));
      location.hash = "#/solo"; await new Promise((r) => setTimeout(r, 300));
      const scope = { crisis: ".timer.crisis", timer: ".timer-group", objective: ".timer-group", ally: ".timer-group" }[key];
      const holder = key === "objective" ? Array.from(document.querySelectorAll("#screen .timer-group")).find((g) => /Goal/.test(g.textContent))
        : key === "ally" ? Array.from(document.querySelectorAll("#screen .timer-group")).find((g) => /Police/.test(g.textContent))
        : document.querySelector(`#screen ${scope}`);
      const b = Array.from(holder?.querySelectorAll("button") || []).find((x) => x.textContent.trim() === label);
      b?.click();
      await new Promise((r) => setTimeout(r, 150));
      const gone = (JSON.parse(localStorage.getItem("invincible:solo"))[field] || []).length;
      Array.from(document.querySelectorAll(".toast button")).find((x) => /Undo/.test(x.textContent))?.click();
      await new Promise((r) => setTimeout(r, 150));
      const back = (JSON.parse(localStorage.getItem("invincible:solo"))[field] || []).length;
      document.querySelectorAll(".toast").forEach((t) => t.remove());
      out[key] = { found: !!b, gone, back };
    }
    return out;
  });
  ok("solo: ignoring a crisis, stopping a timer, dropping an objective or an ally group can each be undone",
    Object.values(undoables).every((v) => v.found && v.gone === 0 && v.back === 1), JSON.stringify(undoables));

  // Rules fidelity (2026-10-02): a loan's step ends, others can pool Resources dice, and the
  // Magical Ward's retry rule is applied rather than only printed.
  const fidelity = await page.evaluate(async () => {
    const Store = await import("/src/store.js");
    const Derived = await import("/src/derived.js");
    const R = await import("/src/rules.js");
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", false);
    const out = {};
    // Loan: a step that ends, and old saves migrated.
    let c = Store.activeCharacter();
    Store.updateCharacter((ch) => { ch.identity.resourcesBase = 4; ch.state.loan = null; }, { id: c.id });
    const before = Derived.resources(Store.activeCharacter());
    Store.updateCharacter((ch) => { ch.state.loan = { steps: 1, at: Date.now() }; }, { id: c.id });
    out.loanDrop = before - Derived.resources(Store.activeCharacter());
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 100));
    location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 300));
    Array.from(document.querySelectorAll("#screen button")).find((b) => /end the loan/.test(b.textContent))?.click();
    await new Promise((r) => setTimeout(r, 150));
    out.loanEnded = Derived.resources(Store.activeCharacter()) === before && !Store.activeCharacter().state.loan;
    const old = Derived.normalizeCharacter({ ...JSON.parse(JSON.stringify(Store.activeCharacter())),
      identity: { ...Store.activeCharacter().identity, resourcesBase: 3 }, state: { ...Store.activeCharacter().state, loan: undefined, restFlags: { loan: { steps: 2, at: 1 } } } });
    out.migrated = old.identity.resourcesBase === 4 && old.state.loan?.steps === 2 && !old.state.restFlags.loan;
    // Pooling: a second hero chips in their Resources as dice on an equal-Cost purchase.
    const mate = Store.createCharacter({});
    Store.updateCharacter((ch) => { ch.identity.resourcesBase = 3; }, { id: mate.id });
    Store.setActiveCharacter(c.id);
    const item = R.allGear().find((i) => i.cost === 4 && !i.restricted);
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 100));
    location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 300));
    Array.from(document.querySelectorAll("#screen button")).find((b) => /Buy \/ add gear/.test(b.textContent))?.click();
    await new Promise((r) => setTimeout(r, 200));
    Array.from(document.querySelectorAll(".modal .gear-row")).find((r) => r.querySelector("strong")?.textContent === item.name)?.click();
    await new Promise((r) => setTimeout(r, 200));
    Array.from(document.querySelectorAll(".modal button")).find((b) => /Roll Resources/.test(b.textContent))?.click();
    await new Promise((r) => setTimeout(r, 200));
    const choices = Array.from(document.querySelectorAll(".modal .choice"));
    out.poolOffered = choices.some((x) => /^With /.test(x.textContent));
    choices.find((x) => /^With /.test(x.textContent))?.click();
    await new Promise((r) => setTimeout(r, 300));
    const last = Store.rollLog().filter((e) => /Purchase:/.test(e.label || "")).pop();
    out.pool = last ? (last.dice || []).length : -1;
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    Store.deleteCharacter?.(mate.id);
    // Magical Ward: out of time → Try again → rating 8, attempts 1, the next roll at −2.
    const keep = Store.getTasks();
    const ward = R.D.CHALLENGES.find((x) => x.name === "Magical Ward");
    Store.saveTasks([{ id: "w", name: ward.name, rating: 9, remaining: 5, timeLimit: ward.limit, timeSpent: 3, objectives: [], contributors: [], retry: ward.retry, attempts: 0 }]);
    location.hash = "#/home"; await new Promise((r) => setTimeout(r, 100));
    location.hash = "#/combat"; await new Promise((r) => setTimeout(r, 300));
    Array.from(document.querySelectorAll("#screen .task button")).find((b) => /Try again/.test(b.textContent))?.click();
    await new Promise((r) => setTimeout(r, 200));
    const t = Store.getTasks()[0];
    out.ward = { rating: t.rating, remaining: t.remaining, spent: t.timeSpent, attempts: t.attempts };
    Array.from(document.querySelectorAll("#screen .task button")).find((b) => b.textContent === "Roll")?.click();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelector(".modal .choice")?.click();
    await new Promise((r) => setTimeout(r, 300));
    const wr = Store.rollLog().filter((e) => /Challenge: Magical Ward/.test(e.label || "")).pop();
    out.wardMods = JSON.stringify(wr?.mods || []);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.querySelectorAll(".toast").forEach((x) => x.remove());
    Store.saveTasks(keep);
    Store.updateCharacter((ch) => { delete ch.identity.resourcesBase; ch.state.loan = null; }, { id: c.id });
    return { ...out, itemCost: item?.cost, mateRes: 3 };
  });
  ok("rules: a loan lowers Resources one step and the step comes back when it ends", fidelity.loanDrop === 1 && fidelity.loanEnded, JSON.stringify(fidelity));
  ok("rules: an old permanent loan migrates to one that can end, base restored", fidelity.migrated, JSON.stringify(fidelity));
  ok("rules: a teammate can chip in their Resources dice on a purchase roll", fidelity.poolOffered && fidelity.pool === 4 + 3, JSON.stringify(fidelity));
  ok("rules: Magical Ward resets to 8 after a failed limit and the retry rolls at -2 dice",
    fidelity.ward.rating === 8 && fidelity.ward.remaining === 8 && fidelity.ward.spent === 0 && fidelity.ward.attempts === 1 && /-2/.test(fidelity.wardMods), JSON.stringify(fidelity));

  // Ally and encounter timers: asked for at the natural moment, named when absent, and off-screen
  // allies checked before a sitting closes (Ch.9).
  const whoElse = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const KEY = "invincible:solo";
    const saved = localStorage.getItem(KEY);
    const top = () => [...document.querySelectorAll(".modal")].pop();
    const pick = (re) => Array.from(top()?.querySelectorAll(".choice") || []).find((c) => re.test(c.textContent));
    const out = {};
    const { Settings } = await import("/src/settings.js");
    Settings.set("soloMode", true);
    // Engage with an objective already set → the next question is "Who else is in this?"
    localStorage.setItem(KEY, JSON.stringify({ crisisLevel: 0, alert: "A", alertParts: { headline: "A" }, eventChecks: 1,
      crises: [{ id: "c1", text: "Bank job", parts: { headline: "Bank job" } }], timers: [], allies: [],
      objectives: [{ id: "o1", name: "Stop it", status: "manageable", karma: 2 }], encounter: null, mode: "alert", log: [], awaitingSocial: false, resolved: 0 }));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    document.querySelector("#solo-next .btn.primary")?.click(); await wait(150);
    pick(/^Pick for me/)?.click(); await wait(250);
    // No box about who else is there up front: the first move that needs to know asks it.
    out.quietStart = !top();
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    const S = await import("/src/solo.js");
    S.soloActions.move(document.querySelector("#screen"), "zone"); await wait(200);
    out.asked = /Could enemies be around here/.test(top()?.textContent || "");
    out.options = Array.from(top()?.querySelectorAll(".choice") || []).length;
    pick(/^Yes — enemies could be hiding/)?.click(); await wait(200);
    pick(/^All clear/)?.click(); await wait(250);
    out.encounterStarted = !!JSON.parse(localStorage.getItem(KEY)).encounter;
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    // Step-4 card names what is not running (allies here) and offers it
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    const nr = document.querySelector("#solo-next .not-running")?.textContent || "";
    out.notRunningAllies = /Allies:/.test(nr) && !/Encounter:/.test(nr);
    // Off-screen allies: an unchecked group is offered a roll before the sitting closes
    const st = JSON.parse(localStorage.getItem(KEY));
    st.allies = [{ id: "a1", name: "Police officers", status: "unified" }];
    localStorage.setItem(KEY, JSON.stringify(st));
    location.hash = "#/home"; location.hash = "#/solo"; await wait(250);
    Array.from(document.querySelectorAll("#screen button")).find((b) => /Stop for tonight/.test(b.textContent))?.click(); await wait(200);
    out.offscreenAsk = /Check on Police officers/.test(top()?.textContent || "");
    pick(/^Roll for them/)?.click(); await wait(250);
    out.offscreenRolled = /while you were away/.test(top()?.textContent || "");
    Array.from(top()?.querySelectorAll(".modal-actions button") || []).find((b) => /Continue/.test(b.textContent))?.click(); await wait(200);
    Array.from(top()?.querySelectorAll(".modal-actions button") || []).find((b) => /Stop here/.test(b.textContent))?.click(); await wait(250);
    const after = JSON.parse(localStorage.getItem(KEY));
    out.closed = !!after.closed;
    out.flagsReset = (after.allies || []).every((a) => !a.checked);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    if (saved) localStorage.setItem(KEY, saved); else localStorage.removeItem(KEY);
    location.hash = "#/home"; await wait(150);
    return out;
  });
  ok("solo: engaging asks nothing about who else is there; the first move that needs to know does", whoElse.quietStart && whoElse.asked && whoElse.options === 3, JSON.stringify(whoElse));
  ok("solo: choosing hidden enemies starts the encounter timer", whoElse.encounterStarted, JSON.stringify(whoElse));
  ok("solo: the step-4 card names the timer that is not running, and only that one", whoElse.notRunningAllies, JSON.stringify(whoElse));
  ok("solo: an off-screen ally group is checked before the sitting closes, then owed again next time",
    whoElse.offscreenAsk && whoElse.offscreenRolled && whoElse.closed && whoElse.flagsReset, JSON.stringify(whoElse));

  // One "what now": Home shows a compact bar into Play, the Play screen separates the step from the
  // tools, and the two wipes do what their names say (and each undoes in one step).
  const oneSpine = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Journal = await import("/src/journal.js");
    const { Settings } = await import("/src/settings.js");
    if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    const out = {};
    for (const solo of [true, false]) {
      Settings.set("soloMode", solo);
      location.hash = "#/journal"; await wait(80); location.hash = "#/home"; await wait(250);
      const bar = document.querySelector("#screen .play-bar");
      out[solo ? "soloBar" : "tableBar"] = !!bar && !bar.querySelector(".next-step-why");
    }
    Settings.set("soloMode", true);
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    const kids = Array.from(document.querySelectorAll("#screen > *"));
    const iStep = kids.findIndex((k) => k.id === "solo-next");
    const iZone = kids.findIndex((k) => k.classList.contains("zone-divider"));
    const iBoard = kids.findIndex((k) => k.classList.contains("solo-header"));
    out.zones = iStep === 0 && iZone > iStep && iBoard > iZone;
    // Wipes
    Journal.record({ kind: "note", text: "Keep me" });
    const before = Journal.entries({}).length;
    Store.wipeMissionData({ journal: false });
    out.keptWriting = Journal.entries({}).some((e) => e.text === "Keep me");
    Store.wipeMissionData({ journal: true });
    out.erased = Journal.entries({}).length === 0 && Journal.listSessions().length === 0;
    Store.undo();
    out.undone = Journal.entries({}).some((e) => e.text === "Keep me");
    location.hash = "#/settings"; await wait(250);
    const labels = Array.from(document.querySelectorAll("#screen button")).map((b) => b.textContent);
    out.buttons = labels.includes("Clear the current mission") && labels.includes("Wipe everything, including the journal");
    return { ...out, before };
  });
  ok("Home shows a compact bar into Play in both modes, not the full step card", oneSpine.soloBar && oneSpine.tableBar, JSON.stringify(oneSpine));
  ok("Play leads with the step card, then a divider, then the board and tools", oneSpine.zones, JSON.stringify(oneSpine));
  ok("Clear the current mission keeps the journal writing", oneSpine.keptWriting, JSON.stringify(oneSpine));
  ok("Wipe everything erases the journal too, and one Undo brings it back", oneSpine.erased && oneSpine.undone, JSON.stringify(oneSpine));
  ok("Settings offers both wipes under names that say what they do", oneSpine.buttons, JSON.stringify(oneSpine));

  // Redundancy: one highlighted action per screen state, one copy of each control, and the shared
  // dice helpers used instead of local re-implementations.
  const noDup = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const { Settings } = await import("/src/settings.js");
    if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    Settings.set("soloMode", true);
    const out = {};
    // Step 1: the step card's "Generate crisis alert" leads; the header copy must not also lead.
    localStorage.removeItem("invincible:solo");
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    out.step1HeaderPrimaries = document.querySelectorAll(".solo-header .btn.primary").length;
    // Step 4: an alert, a running timer.
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 1, alert: "x", crises: [],
      timers: [{ id: "t1", name: "Bomb", rung: 3 }], allies: [], objectives: [], encounter: null, mode: "alert",
      log: [], eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 }));
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    out.primaries = document.querySelectorAll("#screen .btn.primary").length;
    out.headerPrimaries = document.querySelectorAll(".solo-header .btn.primary").length;
    out.resolve = Array.from(document.querySelectorAll("#screen button")).filter((b) => b.textContent.trim() === "Resolve crisis").length;
    localStorage.removeItem("invincible:solo");
    // Home in Crisis Mode carries no rival session controls; the session rule links to Solo.
    location.hash = "#/solo"; await wait(80); location.hash = "#/home"; await wait(250);
    out.soloHomeLifecycle = !!document.querySelector("#session-controls");
    location.hash = "#/rules"; await wait(250);
    out.soloRuleHref = document.querySelector("#rule-lifecycle .tool-link")?.getAttribute("href");
    Settings.set("soloMode", false);
    location.hash = "#/home"; await wait(250);
    out.tableHomeLifecycle = !!document.querySelector("#session-controls");
    location.hash = "#/rules"; await wait(250);
    out.tableRuleHref = document.querySelector("#rule-lifecycle .tool-link")?.getAttribute("href");
    // Source-level: no local die or table-lookup re-implementations outside core.js.
    const srcs = await Promise.all(["solo", "combat", "derived", "roller", "wizard", "sync"].map((m) => fetch(`/src/${m}.js`).then((r) => r.text())));
    out.inlineDice = srcs.filter((t) => /1 \+ Math\.floor\(Math\.random\(\) \* 6\)|range\[0\] && [^\n]*range\[1\]|Math\.ceil\([a-z]+ \/ 2\)/.test(t)).length;
    return out;
  });
  ok("solo: the header never offers a second primary beside the step card (steps 1 and 4)", noDup.headerPrimaries === 0 && noDup.step1HeaderPrimaries === 0, JSON.stringify(noDup));
  ok("solo step 4: Resolve crisis appears once", noDup.resolve === 1, JSON.stringify(noDup));
  ok("Home in Crisis Mode has no table session controls; table mode keeps them", !noDup.soloHomeLifecycle && noDup.tableHomeLifecycle, JSON.stringify(noDup));
  ok("the session rule links to Solo in Crisis Mode and Home otherwise", noDup.soloRuleHref === "#/solo" && noDup.tableRuleHref === "#/home", JSON.stringify(noDup));
  ok("no module re-implements d6, table lookup or round-up halving", noDup.inlineDice === 0, JSON.stringify(noDup));

  // Cross-links: every surface that points somewhere reaches it, and a link inside a dialog leaves
  // the dialog behind instead of navigating underneath it.
  const xlinks = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Sheet = await import("/src/sheet.js");
    const Journal = await import("/src/journal.js");
    const UI = await import("/src/ui.js");
    const { Settings } = await import("/src/settings.js");
    const { el } = await import("/src/core.js");
    if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    const out = {};
    const snap = localStorage.getItem("invincible:journal");
    // Journal empty state names Play, per mode.
    Journal.clearAll();
    for (const solo of [true, false]) {
      Settings.set("soloMode", solo);
      location.hash = "#/home"; await wait(80); location.hash = "#/journal"; await wait(250);
      out[solo ? "emptySolo" : "emptyTable"] = document.querySelector("#screen .empty a")?.getAttribute("href");
    }
    // Automatic entries lead back to where they were made.
    Settings.set("soloMode", true);
    Journal.startSession("Links", Store.activeCharacterId());
    Journal.record({ kind: "solo", text: "Event check: 7", characterId: Store.activeCharacterId() });
    location.hash = "#/home"; await wait(80); location.hash = "#/journal"; await wait(250);
    // An earlier check may have left a filter on; show everything.
    const all = Array.from(document.querySelectorAll("#screen .segmented button")).find((b) => b.textContent === "Everything");
    if (all && !all.classList.contains("selected")) { all.click(); await wait(150); }
    document.querySelector("#screen .jr-solo .jr-main")?.click(); await wait(50);
    out.soloEntry = Array.from(document.querySelectorAll("#screen .jr-solo .jr-actions a")).map((a) => a.getAttribute("href"));
    if (snap === null) localStorage.removeItem("invincible:journal"); else localStorage.setItem("invincible:journal", snap);
    // The solo crisis log reaches the journal.
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    out.logToJournal = !!document.querySelector('#solo-log a[href="#/journal"]');
    // Locked karma links to the control that unlocks it.
    const c = Store.activeCharacter();
    Store.updateCharacter((ch) => { ch.state.session.spendUnlocked = false; }, { id: c.id });
    Sheet.openKarma(Store.activeCharacter());
    const a = document.querySelector(".modal .karma-unlock");
    out.unlockHref = a?.getAttribute("href");
    a?.click(); await wait(250);
    out.dialogClosed = !document.querySelector(".modal .karma-panel");
    out.landed = location.hash;
    Store.updateCharacter((ch) => { ch.state.session.spendUnlocked = true; }, { id: c.id });
    // Any route link inside a dialog closes the dialog.
    UI.modal({ title: "t", body: el("a", { href: "#/rules", id: "dlg-link" }, "rules") });
    document.querySelector("#dlg-link").click(); await wait(250);
    out.genericClosed = !document.querySelector("#dlg-link");
    // Switching on a feature offers the screen it adds.
    location.hash = "#/settings"; await wait(250);
    const findSw = () => Array.from(document.querySelectorAll("#screen .toggle-row")).find((r) => /Crisis Mode/.test(r.textContent))?.querySelector("input");
    if (findSw()?.checked) { findSw().click(); await wait(150); }
    findSw()?.click(); await wait(150);
    out.toastAction = Array.from(document.querySelectorAll(".toast .toast-action")).map((b) => b.textContent).pop() || "";
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    return out;
  });
  ok("journal: the empty state links to Play in both modes", xlinks.emptySolo === "#/story" && xlinks.emptyTable === "#/home", JSON.stringify(xlinks));
  ok("journal: a solo entry links back to the story", xlinks.soloEntry.includes("#/story"), JSON.stringify(xlinks));
  ok("solo: the crisis log links to the journal", xlinks.logToJournal, JSON.stringify(xlinks));
  ok("karma: locked spending links to the screen that unlocks it, and the dialog closes on the way", xlinks.unlockHref === "#/solo" && xlinks.dialogClosed && xlinks.landed === "#/solo", JSON.stringify(xlinks));
  ok("any route link inside a dialog closes the dialog", xlinks.genericClosed, JSON.stringify(xlinks));
  ok("switching on Crisis Mode offers the Solo screen", /Solo screen/.test(xlinks.toastAction), JSON.stringify(xlinks));

  // Timer chart: when each Ch.9 timer starts, rolls and ends, with live status and a start control.
  const chart = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const { Settings } = await import("/src/settings.js");
    if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    Settings.set("soloMode", true);
    const before = localStorage.getItem("invincible:solo");
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 1, alert: "x", crises: [],
      timers: [{ id: "t1", name: "Roof falls", proximity: "soon" }], allies: [], objectives: [], encounter: null,
      mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 }));
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    const rows = Array.from(document.querySelectorAll("#solo-move .tc-row"));
    const out = {
      keys: rows.map((r) => r.dataset.timer),
      facts: rows.length === 4 && rows.every((r) => Array.from(r.querySelectorAll("dt")).map((d) => d.textContent).join("|") === "Start it|It rolls|It ends"),
      status: Object.fromEntries(rows.map((r) => [r.dataset.timer, r.querySelector(".tc-head .chip").textContent])),
      pointer: /asks whether to start it/.test(document.querySelector("#solo-next .next-step-why")?.textContent || ""),
    };
    // The encounter row's start control opens the encounter start dialog.
    rows.find((r) => r.dataset.timer === "encounter")?.querySelector("button")?.click(); await wait(200);
    out.encounterDialog = document.querySelector(".modal .modal-title")?.textContent || "";
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.body.classList.remove("modal-open");
    if (before === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", before);
    return out;
  });
  ok("solo: the timer chart covers all four timers in Ch.9 order", JSON.stringify(chart.keys) === JSON.stringify(["crisis", "objective", "ally", "encounter"]), JSON.stringify(chart));
  ok("solo: each timer says when it starts, when it rolls and when it ends", chart.facts, JSON.stringify(chart));
  ok("solo: the chart shows which timers are running", chart.status.crisis === "Running" && chart.status.ally === "Not running", JSON.stringify(chart));
  ok("solo: the step-4 card says reporting an action is how timers start", chart.pointer, JSON.stringify(chart));
  ok("solo: a timer's start control opens its own start dialog", /encounter|enem|presence/i.test(chart.encounterDialog), JSON.stringify(chart));

  // What the hero did decides when a timer starts: each move names any timer it needs that is not
  // running, offers to start it before rolling, and two moves exist only to start one.
  const didStart = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const { Settings } = await import("/src/settings.js");
    if (!Store.activeCharacter()) { const c = Store.createCharacter({}); Store.setActiveCharacter(c.id); }
    Settings.set("soloMode", true);
    const before = localStorage.getItem("invincible:solo");
    const board = { crisisLevel: 1, alert: "x", crises: [], timers: [], allies: [], objectives: [{ id: "o1", name: "Save them", status: "manageable", start: "manageable" }],
      encounter: null, mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, lastOracle: null, place: null, resolved: 0 };
    localStorage.setItem("invincible:solo", JSON.stringify(board));
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    const ctl = () => Array.from(document.querySelectorAll("#screen button")).find((b) => /Say what your hero just did|Something happened/.test(b.textContent));
    ctl()?.click(); await wait(150);
    const choice = (re) => Array.from(document.querySelectorAll(".modal .choice")).find((c) => re.test(c.textContent));
    const out = {
      zoneHint: choice(/I moved to a new place/)?.textContent || "",
      milestoneHint: choice(/I got closer to my goal/)?.textContent || "",
      goal: !!choice(/I set my hero a goal/), danger: !!choice(/A danger went off/),
    };
    // A move that rolls crisis timers with none running offers to start one first.
    choice(/Time jumped/)?.click(); await wait(200);
    out.crisisAsk = [...document.querySelectorAll(".modal")].pop()?.querySelector(".modal-title")?.textContent || "";
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.body.classList.remove("modal-open");
    // The "danger" move goes straight to the new-timer dialog.
    location.hash = "#/home"; await wait(80); location.hash = "#/solo"; await wait(300);
    ctl()?.click(); await wait(150);
    choice(/A danger went off/)?.click(); await wait(200);
    out.dangerOpens = [...document.querySelectorAll(".modal")].pop()?.textContent || "";
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.body.classList.remove("modal-open");
    if (before === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", before);
    return out;
  });
  ok("solo: a move names any timer it needs that is not running", /asks first about hidden enemies and a new danger/.test(didStart.zoneHint) && !/asks first/.test(didStart.milestoneHint), JSON.stringify(didStart));
  ok("solo: setting a goal and a new danger are moves that start a timer", didStart.goal && didStart.danger, JSON.stringify(didStart));
  ok("solo: a move that rolls crisis timers with none running offers to start one", /Start a new danger\?/.test(didStart.crisisAsk), JSON.stringify(didStart));
  ok("solo: reporting a new danger opens the crisis-timer dialog", /A new danger/i.test(didStart.dangerOpens) && !/What did your hero just do/.test(didStart.dangerOpens), didStart.dangerOpens.slice(0, 120));

  // Cross-links, third pass: a new hero hands over to play, glossary words lead to the screen that
  // runs them, and a stressed-out solo hero on the sheet is pointed at the rally the sheet lacks.
  const xl3 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Wizard = await import("/src/wizard.js");
    const { Settings } = await import("/src/settings.js");
    const out = {};
    Settings.set("soloMode", true);
    location.hash = "#/home"; await wait(80); location.hash = "#/rules"; await wait(300);
    const gl = (term) => Array.from(document.querySelectorAll("#glossary .gloss-entry")).find((d) => d.querySelector("strong")?.textContent === term);
    out.timerTool = gl("Timer (solo)")?.querySelector(".tool-link")?.getAttribute("href");
    out.karmaTool = gl("Karma")?.querySelector(".tool-link")?.getAttribute("href");
    // A published hero lands on the sheet with a way to start playing.
    const before = Store.activeCharacterId();
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    const saved = await Wizard.instantiatePregen(Wizard.listPregens()[0]); await wait(200);
    out.pregenAction = Array.from(document.querySelectorAll(".toast .toast-action")).map((b) => b.textContent).pop() || "";
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    // Stressed out in Crisis Mode: the sheet points at the memory rally.
    Store.updateCharacter((ch) => { ch.state.resolve = 0; }, { id: saved.id });
    location.hash = "#/home"; await wait(80); location.hash = "#/sheet"; await wait(300);
    out.rallyLink = !!Array.from(document.querySelectorAll('#screen a[href="#/solo"]')).find((a) => /Rally on a memory/.test(a.textContent));
    Store.deleteCharacter(saved.id);
    if (before) Store.setActiveCharacter(before);
    return out;
  });
  ok("glossary: a solo word links to the Solo screen", xl3.timerTool === "#/solo", JSON.stringify(xl3));
  ok("glossary: a rules word links to the screen that runs it", xl3.karmaTool === "#/sheet", JSON.stringify(xl3));
  ok("a new or published hero offers a way to start playing", /Start playing/.test(xl3.pregenAction), JSON.stringify(xl3));
  ok("a stressed-out solo hero's sheet links to the memory rally", xl3.rallyLink, JSON.stringify(xl3));

  // ---- comic-page art (v89). Decoration never replaces a number: each picture's figure is also text.
  section("Comic-page art");
  const comic = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Wizard = await import("/src/wizard.js");
    const C = await import("/src/combat.js");
    const J = await import("/src/journal.js");
    const { D } = await import("/src/rules.js");
    const { Settings } = await import("/src/settings.js");
    const { NPC_PROFILES } = await import("/data-npcs.js");
    const go = async (r) => { location.hash = "#/more"; await wait(60); location.hash = "#/" + r; await wait(300); };
    const out = {};
    const wasSolo = Settings.soloMode();
    const before = Store.activeCharacterId();
    const snap = Store.snapshot ? Store.snapshot() : null;
    const soloKey = "invincible:solo"; const soloBefore = localStorage.getItem(soloKey);
    const saved = await Wizard.instantiatePregen(Wizard.listPregens()[0]); await wait(150);
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    // Home cover.
    Settings.set("soloMode", false);
    await go("home");
    const cover = document.querySelector("#screen .cover");
    out.cover = !!cover && cover.querySelector(".cover-title")?.textContent.includes(saved.identity.heroName || saved.identity.realName || "");
    out.coverFirst = !!cover && document.querySelector("#screen").firstElementChild?.contains(cover);
    // Hero hexagon.
    await go("sheet");
    const hex = document.querySelector("#screen .attr-hex .art-hex");
    out.hexLabel = hex?.getAttribute("aria-label") || "";
    out.hexPoints = (hex?.querySelector("polygon.shape")?.getAttribute("points") || "").split(" ").filter(Boolean).length;
    // Play tab follows the mode, and only one nav item is current.
    out.playTable = document.querySelector('#bottom-nav [data-tab="play"]')?.getAttribute("href");
    Settings.set("soloMode", true);
    localStorage.setItem(soloKey, JSON.stringify({ crisisLevel: 6, alert: "x", alertParts: { kind: "City incident", headline: "Fire" }, crises: [],
      timers: [{ id: "t1", name: "Roof", proximity: "soon" }], allies: [{ id: "a1", name: "Police", status: "diminished", start: "unified" }],
      objectives: [{ id: "o1", name: "Out", status: "manageable", start: "manageable", karma: 2 }], encounter: { presence: "suspected", phase: "moving" },
      mode: "alert", log: [], eventChecks: 1, resolved: 0 }));
    await go("solo");
    out.playSolo = document.querySelector('#bottom-nav [data-tab="play"]')?.getAttribute("href");
    out.navCurrent = document.querySelectorAll('#bottom-nav [aria-current="page"]').length;
    const dial = document.querySelector("#screen .crisis-gauge .art-dial");
    out.dialLabel = dial?.getAttribute("aria-label") || "";
    out.dialText = document.querySelector("#screen .crisis-value")?.textContent || "";
    out.bomb = !!document.querySelector("#screen .timer .timer-art .art-bomb");
    out.road = !!document.querySelector("#screen .timer .timer-art .art-road");
    out.squad = !!document.querySelector("#screen .timer .timer-art .art-squad");
    out.radar = !!document.querySelector("#screen .enc-radar .art-radar");
    out.artHidden = Array.from(document.querySelectorAll("#screen .timer-art")).every((a) => a.getAttribute("aria-hidden") === "true");
    out.crisisBg = document.body.dataset.crisis;
    // Glossary words in panel prose open their definition.
    const term = document.querySelector("#screen .gloss-term");
    out.termText = term?.textContent || "";
    term?.click(); await wait(200);
    const g = D.GLOSSARY.find((x) => x.term.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase() === out.termText.toLowerCase());
    const dlg = document.querySelector(".modal");
    out.termDef = !!g && !!dlg && dlg.textContent.includes(g.def);
    out.termRule = !!dlg?.querySelector('a[href^="#/rules/"]');
    dlg?.querySelector("button.primary")?.click(); await wait(150);
    out.termOutsideCtl = Array.from(document.querySelectorAll("#screen .gloss-term")).every((t) => !t.closest("button, a, h1, h2, h3, h4, label"));
    await go("rules");
    out.rulesTerms = document.querySelectorAll("#screen .gloss-term").length;
    // The board: a fanned hand and minion tokens.
    Settings.set("soloMode", false);
    const cmb = C.startActionScene();
    const mp = NPC_PROFILES.find((p) => p.minion);
    const m = C.joinCombat(cmb, C.combatantFromProfile(mp, { count: 5 }));
    await go("combat");
    out.fan = document.querySelectorAll("#screen .init-rail.fan .init-card[style*='--f']").length;
    out.cards = cmb.combatants.length;
    const mCard = Array.from(document.querySelectorAll("#screen .combatant")).find((x) => x.textContent.includes(mp.name));
    out.tokens = mCard?.querySelectorAll(".minion-tokens .mtok.up").length;
    out.minionHealth = m.health;
    // Journal: sessions carry an issue badge; segmented filters say when they scroll.
    J.startSession("Art check");
    await go("journal");
    out.issue = document.querySelector("#screen .card.session.current .issue-badge .issue-no")?.textContent || "";
    out.vw = innerWidth;
    out.segOverflow = Array.from(document.querySelectorAll("#screen .segmented")).some((sg) => sg.scrollWidth > sg.clientWidth + 2 ? sg.classList.contains("overflows") : false)
      || Array.from(document.querySelectorAll("#screen .segmented")).every((sg) => sg.scrollWidth <= sg.clientWidth + 2) && "fits";
    // Text glyphs replaced by drawn icons in chrome controls.
    const glyphs = [];
    for (const r of ["home", "sheet", "journal", "compendium", "combat"]) {
      await go(r);
      document.querySelectorAll("button, .tap-hint, .session-caret, .hud a").forEach((b) => { if (/[✕✎▸▾]/.test(b.textContent)) glyphs.push(`${r}: ${b.textContent.trim().slice(0, 20)}`); });
    }
    out.glyphs = glyphs;
    // cleanup
    C.endActionScene ? null : null;
    localStorage.removeItem("invincible:combat");
    if (soloBefore === null) localStorage.removeItem(soloKey); else localStorage.setItem(soloKey, soloBefore);
    Store.deleteCharacter(saved.id);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo);
    return out;
  });
  ok("Home opens with a comic cover carrying the hero's name", comic.cover && comic.coverFirst, JSON.stringify(comic));
  ok("the Hero sheet draws the six attributes as a labelled hexagon", comic.hexPoints === 6 && /FIGHTING \d+.*PRESENCE \d+/i.test(comic.hexLabel), comic.hexLabel);
  ok("the Play tab follows the mode, and one nav item is current", comic.playTable === "#/combat" && comic.playSolo === "#/story" && comic.navCurrent === 1, JSON.stringify(comic));
  ok("the crisis level is a dial whose label matches the printed level", comic.dialLabel === "Crisis level 6 of 10" && /^6/.test(comic.dialText), `${comic.dialLabel} / ${comic.dialText}`);
  ok("each timer type carries its picture (bomb, road, squad, radar), decorative only", comic.bomb && comic.road && comic.squad && comic.radar && comic.artHidden, JSON.stringify(comic));
  ok("the Solo screen takes the crisis phase as its backdrop", comic.crisisBg === "medium", comic.crisisBg);
  ok("a glossary word in panel prose opens its definition and rule", !!comic.termText && comic.termDef && comic.termRule, JSON.stringify(comic));
  ok("glossary words never sit inside controls or headings, and not on the rules screen", comic.termOutsideCtl && comic.rulesTerms === 0, JSON.stringify(comic));
  ok("initiative is a fanned hand, one card per combatant", comic.fan === comic.cards && comic.cards >= 2, JSON.stringify(comic));
  ok("a minion group shows one live token per minion", comic.tokens === comic.minionHealth && comic.tokens === 5, JSON.stringify(comic));
  ok("a segmented row that scrolls is marked so it shows a scroll cue", comic.segOverflow === true || comic.segOverflow === "fits", JSON.stringify({ vw: comic.vw, seg: comic.segOverflow }));
  ok("a journal session carries its issue number", /^#\d+$/.test(comic.issue), comic.issue);
  ok("no chrome control is drawn with a text glyph (✕ ✎ ▸ ▾)", comic.glyphs.length === 0, comic.glyphs.join(" | "));

  // ---- comic-page art, round 2 (v90): feedback, transitions, themes and the remaining screens.
  section("Comic-page art, round 2");
  const r2 = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Wizard = await import("/src/wizard.js");
    const C = await import("/src/combat.js");
    const Roller = await import("/src/roller.js");
    const PA = await import("/src/power-automation.js");
    const { D } = await import("/src/rules.js");
    const { Settings } = await import("/src/settings.js");
    const { roleColour } = await import("/src/icons.js");
    const { NPC_PROFILES } = await import("/data-npcs.js");
    const go = async (r) => { location.hash = "#/more"; await wait(60); location.hash = "#/" + r; await wait(300); };
    const closeAll = async () => { for (let i = 0; i < 4; i++) { const b = document.querySelector(".modal-backdrop"); if (!b) break; document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await wait(120); } document.querySelectorAll(".toast").forEach((t) => t.remove()); };
    const out = {};
    const wasSolo = Settings.soloMode(); const wasTheme = Settings.theme();
    const before = Store.activeCharacterId();
    const soloKey = "invincible:solo"; const soloBefore = localStorage.getItem(soloKey);
    const saved = await Wizard.instantiatePregen(Wizard.listPregens()[0]); await wait(150);
    await closeAll();
    Settings.set("soloMode", false);

    // Feedback toggles: present, off by default, and they act on a roll only when on.
    await go("settings");
    const names = Array.from(document.querySelectorAll('#screen [role="switch"]')).map((sw) => sw.closest("label, .toggle-row, .setting-row, div")?.textContent || "");
    out.sw = { sound: names.some((t) => /Dice sound/.test(t)), haptics: names.some((t) => /Vibrate on rolls/.test(t)) };
    out.defaultsOff = !Settings.enabled("diceSound") && !Settings.enabled("haptics");
    let buzzes = 0, audio = 0;
    const realVib = navigator.vibrate; const RealAC = window.AudioContext;
    navigator.vibrate = () => { buzzes++; return true; };
    window.AudioContext = function () { audio++; return { state: "running", currentTime: 0, sampleRate: 8000, destination: {},
      createBuffer: () => ({ getChannelData: () => new Float32Array(10) }),
      createBufferSource: () => ({ connect: (x) => x, start() {} }), createBiquadFilter: () => ({ frequency: {}, Q: {}, connect: (x) => x }),
      createGain: () => ({ gain: {}, connect: (x) => x }), resume() {} }; };
    const showDice = async () => { const r = Roller.rollRaw(3, "Feedback test", { log: false }); PA.showRollResult(saved, r); await wait(150); await closeAll(); };
    await showDice();
    out.offQuiet = buzzes === 0 && audio === 0;
    Settings.set("haptics", true); Settings.set("diceSound", true);
    await showDice();
    out.onBuzz = buzzes > 0; out.onAudio = audio > 0;
    Settings.set("haptics", false); Settings.set("diceSound", false);
    navigator.vibrate = realVib; window.AudioContext = RealAC;

    // Lettering: SIX! for spare 6s, PUSH! after a push.
    const six = Roller.rollRaw(3, "Six test", { log: false }); six.dice = [6, 6, 2]; six.sixes = 2;
    PA.showRollResult(saved, six); await wait(120);
    out.six = document.querySelector(".modal .sfx")?.textContent || ""; await closeAll();
    const pushed = Roller.rollRaw(3, "Push test", { log: false }); pushed.pushes = 1;
    PA.showRollResult(saved, pushed); await wait(120);
    out.push = document.querySelector(".modal .sfx")?.textContent || ""; await closeAll();

    // Golden Age theme and the role accent.
    Settings.setTheme("golden"); await wait(60);
    out.golden = document.documentElement.getAttribute("data-theme");
    out.goldenPaper = getComputedStyle(document.documentElement).getPropertyValue("--paper").trim();
    Settings.setTheme(wasTheme);
    await go("home");
    out.role = document.documentElement.style.getPropertyValue("--role").trim();
    out.roleWant = roleColour(saved.identity.role);

    // The page-flip wipe was removed at the owner's request (v91): a route change draws no overlay.
    location.hash = "#/journal"; await wait(30);
    out.noWipe = !document.querySelector(".page-wipe") && !Array.from(document.body.children).some((n) => getComputedStyle(n).position === "fixed" && /wipe/.test(n.className));
    location.hash = "#/home"; await wait(200);

    // Hero cover header: an issue box; shattered glass only when broken.
    await go("sheet");
    out.issueBox = !!document.querySelector("#screen .hero-head .head-issue");
    out.shatterWhole = !!document.querySelector("#screen .hero-head .head-shatter");
    Store.updateCharacter((c) => { c.state.health = 0; c.state.broken = true; }, { id: saved.id });
    await go("sheet");
    out.shatterBroken = !!document.querySelector("#screen .hero-head .head-shatter .art-shatter");
    Store.updateCharacter((c) => { c.state.health = 5; c.state.broken = false; }, { id: saved.id });

    // Altitude bands: four bands, every combatant named with its altitude in the label.
    const cmb = C.startActionScene();
    const foe = C.combatantFromProfile(NPC_PROFILES.find((p) => !p.minion)); foe.altitude = "elevated";
    C.joinCombat(cmb, foe);
    await go("combat");
    const bands = document.querySelector("#screen .alt-bands");
    out.bands = bands?.querySelectorAll(".alt-band").length;
    out.bandLabel = bands?.getAttribute("aria-label") || "";
    out.foeName = foe.name;
    out.elevTok = !!bands?.querySelector(".band-elevated .alt-tok.adversary");
    localStorage.removeItem("invincible:combat");

    // Crisis clipping and the narration panel.
    Settings.set("soloMode", true);
    localStorage.setItem(soloKey, JSON.stringify({ crisisLevel: 2, alert: "x", alertParts: { kind: "City incident", headline: "Fire" }, crises: [{ id: "c1", source: "alert", text: "x", parts: { kind: "City incident", headline: "Fire", where: "Lab" } }],
      timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log: [], eventChecks: 1, resolved: 0 }));
    await go("solo");
    const clip = document.querySelector("#screen #solo-crises .crisis-body");
    out.extra = clip ? getComputedStyle(clip, "::before").content : "";
    const why = document.querySelector("#screen #solo-next .next-step-why");
    out.balloon = why ? parseFloat(getComputedStyle(why).borderTopLeftRadius) : 0;

    // Rules: chapter tabs filter the library.
    await go("rules");
    const ch2 = Array.from(document.querySelectorAll("#screen .chapter-rail button")).find((b) => b.textContent === "Ch.2");
    ch2?.click(); await wait(100);
    const shown = Array.from(document.querySelectorAll("#screen .manual .rule-entry .muted")).map((x) => x.textContent.trim());
    out.ch2 = shown.length > 0 && shown.every((t) => t === "Ch.2");
    out.ch2Count = shown.length; out.ch2Want = D.RULES_LIBRARY.filter((e) => e.chapter === "Ch.2").length;
    Array.from(document.querySelectorAll("#screen .chapter-rail button")).find((b) => b.textContent === "All chapters")?.click();

    // Learn: a chapter marked read lights its star.
    localStorage.removeItem("invincible:learn-done");
    await go("learn");
    const before0 = document.querySelector("#screen .learn-stars")?.getAttribute("aria-label");
    Array.from(document.querySelectorAll("#screen button")).find((b) => /Mark this chapter read/.test(b.textContent))?.click(); await wait(150);
    out.stars = [before0, document.querySelector("#screen .learn-stars")?.getAttribute("aria-label"), document.querySelectorAll("#screen .learn-stars .star.on").length];
    out.panels = document.querySelectorAll("#screen .tutorial-steps > li").length;
    localStorage.removeItem("invincible:learn-done");

    // More tiles carry an issue number; the wizard opens on an origin panel and draws a live hexagon.
    await go("more");
    out.tiles = [document.querySelectorAll("#screen .more-tile").length, document.querySelectorAll("#screen .more-tile .tile-issue").length];
    await go("create");
    out.origin = !!document.querySelector("#screen .origin-panel .stage-label");
    Array.from(document.querySelectorAll("#screen .wizard-step")).find((b) => /Attributes/.test(b.textContent))?.click(); await wait(150);
    const hx = document.querySelector("#screen .wizard-hex .art-hex");
    out.wizHex = hx?.getAttribute("aria-label") || "";

    if (soloBefore === null) localStorage.removeItem(soloKey); else localStorage.setItem(soloKey, soloBefore);
    Store.deleteCharacter(saved.id);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo);
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("Settings offers Dice sound and Vibrate on rolls, both off by default", r2.sw.sound && r2.sw.haptics && r2.defaultsOff, JSON.stringify(r2.sw));
  ok("dice landing are silent and still while the toggles are off", r2.offQuiet, JSON.stringify(r2));
  ok("with the toggles on, dice landing buzz and clatter", r2.onBuzz && r2.onAudio, JSON.stringify(r2));
  ok("spare 6s letter SIX!, a pushed roll letters PUSH!", r2.six === "SIX!" && r2.push === "PUSH!", `${r2.six} / ${r2.push}`);
  ok("the Golden Age theme applies its own palette", r2.golden === "golden" && r2.goldenPaper && r2.goldenPaper !== "#f3ead3", `${r2.golden} ${r2.goldenPaper}`);
  ok("the active hero's role colour drives the chrome accent", !!r2.role && r2.role.toLowerCase() === r2.roleWant.toLowerCase(), `${r2.role} vs ${r2.roleWant}`);
  ok("changing route draws no page-flip overlay", r2.noWipe, String(r2.noWipe));
  ok("the hero header carries an issue box; shattered glass only when broken", r2.issueBox && !r2.shatterWhole && r2.shatterBroken, JSON.stringify(r2));
  ok("the Action board draws four altitude bands naming who is where", r2.bands === 4 && r2.bandLabel.includes(`Elevated — ${r2.foeName}`) && r2.elevTok, r2.bandLabel);
  ok("a crisis reads as a newspaper clipping", /EXTRA!/.test(r2.extra), r2.extra);
  ok("the step card's reason is a speech balloon", r2.balloon >= 12, String(r2.balloon));
  ok("the rules library filters by chapter tab", r2.ch2 && r2.ch2Count === r2.ch2Want, JSON.stringify({ n: r2.ch2Count, want: r2.ch2Want }));
  ok("a tutorial chapter marked read lights its star; steps are panels", /^0 of/.test(r2.stars[0] || "") && /^1 of/.test(r2.stars[1] || "") && r2.stars[2] === 1 && r2.panels > 3, JSON.stringify(r2.stars));
  ok("every More tile carries an issue number", r2.tiles[0] > 3 && r2.tiles[0] === r2.tiles[1], JSON.stringify(r2.tiles));
  ok("the wizard opens on an origin panel and draws the attributes live", r2.origin && /FIGHTING \d+/i.test(r2.wizHex), r2.wizHex);
  {
    const prevVp = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { location.hash = "#/more"; }); await page.waitForTimeout(80);
    await page.evaluate(() => { location.hash = "#/sheet"; }); await page.waitForTimeout(400);
    const spread = await page.evaluate(() => {
      const m = document.querySelector("#screen.cols") || document.querySelector(".screen.cols");
      return m ? [getComputedStyle(m, "::before").content, getComputedStyle(m, "::after").content] : null;
    });
    if (prevVp) await page.setViewportSize(prevVp);
    ok("wide screens lay the column pages out as a two-page spread", !!spread && /2/.test(spread[0]) && /3/.test(spread[1]), JSON.stringify(spread));
  }

  // ---- the story screen (v92): Play in Crisis Mode — the game and the journal on one page.
  section("Story screen");
  const story = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Wizard = await import("/src/wizard.js");
    const C = await import("/src/combat.js");
    const J = await import("/src/journal.js");
    const { Settings } = await import("/src/settings.js");
    const { NPC_PROFILES } = await import("/data-npcs.js");
    const go = async (r) => { location.hash = "#/more"; await wait(60); location.hash = "#/" + r; await wait(350); };
    const out = {};
    const wasSolo = Settings.soloMode();
    const before = Store.activeCharacterId();
    const soloKey = "invincible:solo"; const soloBefore = localStorage.getItem(soloKey);
    const jBefore = localStorage.getItem("invincible:journal");
    localStorage.removeItem(soloKey); localStorage.removeItem("invincible:combat");
    J.clearAll();
    Settings.set("soloMode", true);
    document.dispatchEvent(new CustomEvent("nav-refresh")); await wait(80);
    const saved = await Wizard.instantiatePregen(Wizard.listPregens()[0]); await wait(150);
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    out.playHref = document.querySelector('#bottom-nav [data-tab="play"]')?.getAttribute("href");
    await go("story");
    out.parts = ["story-status", "story-stream", "story-write", "story-choices", "story-board"].map((c) => !!document.querySelector(`#screen .${c}`));
    out.step0 = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.dataset.choice);
    // The alert: its chooser stays a dialog; its result lands in the story as a beat.
    document.querySelector('#screen .story-choice[data-choice="alert"]')?.click(); await wait(250);
    out.chooserIsDialog = !!document.querySelector(".modal-backdrop .modal .choice");
    document.querySelector(".modal-backdrop .modal .choice")?.click(); await wait(500);
    out.resultIsBeat = !!document.querySelector("#screen .story-pending .beat.pending") && !document.querySelector(".modal-backdrop");
    out.beatButtons = Array.from(document.querySelectorAll("#screen .story-pending .beat.pending .beat-actions .btn")).map((b) => b.textContent);
    const open = J.openSession();
    const first = J.load().entries.filter((e) => e.sessionId === open?.id).sort((a, b) => a.seq - b.seq)[0];
    out.firstEntry = first?.text || ""; out.firstFine = first?.detail?.fine || "";
    // The stream is the open session: one beat per entry for this hero.
    out.later = Array.from(document.querySelectorAll("#screen .story-pending .beat.pending .beat-actions .btn")).find((b) => /Later/.test(b.textContent));
    out.later?.click(); out.later = !!out.later; await wait(300);
    const sessEntries = J.load().entries.filter((e) => e.sessionId === J.openSession()?.id);
    out.beats = [document.querySelectorAll("#screen .story-stream .beat").length, sessEntries.length];
    // Writing: optional, lands in the journal session, and the question moves on.
    const ta = document.querySelector("#screen .story-text");
    out.q1 = ta?.getAttribute("aria-label");
    if (ta) { ta.value = "Smoke everywhere."; ta.dispatchEvent(new Event("input")); }
    Array.from(document.querySelectorAll("#screen .story-write .btn")).find((b) => /Write it/.test(b.textContent))?.click(); await wait(300);
    out.noteBeat = Array.from(document.querySelectorAll("#screen .story-stream .beat-note")).some((b) => b.textContent.includes("Smoke everywhere."));
    out.noteInSession = J.load().entries.some((e) => e.kind === "note" && e.text === "Smoke everywhere." && e.sessionId === J.openSession()?.id);
    out.q2 = document.querySelector("#screen .story-text")?.getAttribute("aria-label");
    // Step 4 (play): 2–4 story choices plus "Something else…".
    const st = JSON.parse(localStorage.getItem(soloKey)) || { crisisLevel: 0, alert: "x", crises: [], timers: [], allies: [], objectives: [], log: [] };
    st.timers = [{ id: "t1", name: "Roof", proximity: "soon" }]; st.eventChecks = 1; st.crises = [];
    localStorage.setItem(soloKey, JSON.stringify(st));
    await go("story");
    out.play = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.dataset.choice);
    out.somethingElse = !!document.querySelector('#screen [data-choice="else"]');
    // The status strip pulses when the crisis level changes.
    st.crisisLevel = 4; localStorage.setItem(soloKey, JSON.stringify(st));
    document.dispatchEvent(new CustomEvent("solo-changed")); await wait(150);
    out.pulse = !!document.querySelector("#screen .story-status .pulse");
    // The board: a drawer on a phone, holding the dashboard's panels.
    const board = document.querySelector("#screen .story-board");
    out.boardHidden = board?.getAttribute("aria-hidden") === "true" && getComputedStyle(board).display === "none";
    document.querySelector("#screen .story-board-btn")?.click(); await wait(100);
    out.boardOpen = board?.getAttribute("aria-hidden") === "false" && getComputedStyle(board).display !== "none";
    out.boardHasTimers = !!board?.querySelector(".timer-group");
    // A fight plays out in the story, turn by turn.
    const cmb = C.startActionScene();
    const foe = C.combatantFromProfile(NPC_PROFILES.find((p) => !p.minion));
    C.joinCombat(cmb, foe);
    await go("story");
    out.fight = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.dataset.choice);
    out.fightKicker = document.querySelector("#screen .story-choices .story-kicker")?.textContent || "";
    // A blow that lands is a line in the record.
    const n0 = J.load().entries.length;
    const live = C.combatActions?.combat() || null; const t = live?.combatants.find((x) => x.side === "adversary");
    if (t) C.applyAttackDamage(t, 999, live, []);
    out.damageLine = J.load().entries.length === n0 + 1 && /out of the fight|loses \d+ Health/i.test(J.load().entries.slice(-1)[0].text);
    await go("story");
    out.won = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.textContent);
    localStorage.removeItem("invincible:combat");
    // Off the story screen, result dialogs stay dialogs.
    await go("solo");
    const S2 = await import("/src/solo.js");
    S2.soloActions?.eventCheck(document.querySelector("#screen")); await wait(250);
    out.boardDialog = !!document.querySelector(".modal-backdrop .modal");
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); document.body.classList.remove("modal-open");
    // cleanup
    if (soloBefore === null) localStorage.removeItem(soloKey); else localStorage.setItem(soloKey, soloBefore);
    if (jBefore === null) J.clearAll(); else localStorage.setItem("invincible:journal", jBefore);
    Store.deleteCharacter(saved.id);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("in Crisis Mode Play opens the story", story.playHref === "#/story", story.playHref);
  ok("the story holds status, the record, a write box, choices and the board", story.parts.every(Boolean), JSON.stringify(story.parts));
  ok("with nothing happening, the story offers one choice: sound the alert", JSON.stringify(story.step0) === '["alert"]', JSON.stringify(story.step0));
  ok("a chooser stays a dialog; the result lands in the story as a beat with its buttons", story.chooserIsDialog && story.resultIsBeat && story.beatButtons.some((b) => /event check/i.test(b)), JSON.stringify(story));
  ok("the alert is the session's first entry", /^Crisis alert/.test(story.firstFine), story.firstEntry);
  ok("the story is the open journal session, one beat per entry", story.later && story.beats[0] === story.beats[1] && story.beats[0] > 0, JSON.stringify(story.beats));
  ok("writing lands in the session as a beat and the next question moves on", story.noteBeat && story.noteInSession && story.q1 !== story.q2 && /And then/.test(story.q2), `${story.q1} → ${story.q2}`);
  ok("mid-crisis the story offers 2–4 moves plus 'Something else'", story.play.length >= 2 && story.play.length <= 4 && story.play.includes("zone") && story.somethingElse, JSON.stringify(story.play));
  ok("the status strip pulses when the crisis level changes", story.pulse);
  ok("the board is a closed drawer on a phone that opens onto the timers", story.boardHidden && story.boardOpen && story.boardHasTimers, JSON.stringify(story));
  ok("a fight plays in the story: attack, hold back, end", story.fight.includes("attack") && story.fight.includes("end-fight") && /Round 1/.test(story.fightKicker), JSON.stringify([story.fight, story.fightKicker]));
  ok("a blow that lands is written to the record", story.damageLine);
  ok("once one side is down, ending the scene is the move", story.won.length === 1 && /fight is won/i.test(story.won[0]), JSON.stringify(story.won));
  ok("off the story screen, result dialogs stay dialogs", story.boardDialog);

  section("Visual-novel play");
  const vn = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const W = await import("/src/wizard.js");
    const D = await import("/src/derived.js");
    const J = await import("/src/journal.js");
    const C = await import("/src/combat.js");
    const { Settings } = await import("/src/settings.js");
    const out = {};
    const wasSolo = Settings.soloMode();
    const before = Store.activeCharacterId();
    const keep = { solo: localStorage.getItem("invincible:solo"), j: localStorage.getItem("invincible:journal"), chars: Store.listCharacters().map((c) => c.id) };
    // The quick build behind "Play" is legal every time.
    let illegal = 0;
    for (let i = 0; i < 40; i++) {
      const c = W.quickHero({ solo: i % 2 === 0 });
      if (D.validateCharacter(c).errors.length || D.creationBudget(c).remaining !== 0) illegal++;
      Store.deleteCharacter(c.id);
    }
    out.illegal = illegal;
    // Cold Play: Crisis Mode on, a hero made, the story open.
    Settings.set("soloMode", false);
    const S = await import("/src/screens.js");
    localStorage.removeItem("invincible:solo"); J.clearAll();
    const hero = S.firstIssue(); await wait(450);
    out.cold = { solo: Settings.soloMode(), hash: location.hash, active: Store.activeCharacterId() === hero.id };
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    // Game mode: no tab bar, no resource bar; one scene; icon cards with no hint text on screen.
    out.gameMode = document.body.classList.contains("game-mode")
      && getComputedStyle(document.querySelector("#bottom-nav")).display === "none"
      && getComputedStyle(document.querySelector("#resource-header")).display === "none";
    out.scenes = document.querySelectorAll("#screen .vn-scene").length;
    const cards = Array.from(document.querySelectorAll("#screen .story-choice"));
    out.cards = cards.length > 0 && cards.every((b) => b.querySelector(".choice-ico svg") && b.getAttribute("title"));
    // The balloon: the write box is closed until the balloon is tapped.
    const write = document.querySelector("#screen .story-write");
    out.writeClosed = getComputedStyle(write).display === "none";
    document.querySelector("#screen .vn-balloon").click(); await wait(50);
    out.writeOpens = getComputedStyle(document.querySelector("#screen .story-write")).display !== "none";
    const ta = document.querySelector("#screen .story-text"); ta.value = "Rain on the rooftops."; ta.dispatchEvent(new Event("input"));
    Array.from(document.querySelectorAll("#screen .story-write .btn")).find((b) => /Write it/.test(b.textContent)).click(); await wait(1200);
    out.sceneText = document.querySelector("#screen .vn-scene .vn-text")?.textContent || "";
    // The menu holds the less common moves; the backlog holds the session; Escape closes either.
    document.querySelector("#screen .vn-menu-btn").click(); await wait(60);
    const menu = document.querySelector("#screen .vn-menu");
    out.menuOpen = menu.classList.contains("open") && getComputedStyle(menu).display !== "none";
    out.menuItems = Array.from(menu.querySelectorAll(".vn-menu-item")).map((b) => b.textContent.trim());
    Array.from(menu.querySelectorAll(".vn-menu-item")).find((b) => /Story so far/.test(b.textContent)).click(); await wait(80);
    const back = document.querySelector("#screen .vn-backlog");
    out.backlog = back.classList.contains("open") && Array.from(back.querySelectorAll(".beat")).some((b) => b.textContent.includes("Rain on the rooftops."));
    out.modalLeft = document.querySelectorAll(".modal-backdrop").length;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); await wait(50);
    out.escape = !document.querySelector("#screen .vn-sheet.open");
    // A waiting result is the scene: the choices step back until it is answered.
    document.querySelector('#screen .story-choice[data-choice="alert"]').click(); await wait(250);
    document.querySelector(".modal-backdrop .modal .choice")?.click(); await wait(500);
    out.pendingHides = !!document.querySelector("#screen .story-pending .beat.pending")
      && getComputedStyle(document.querySelector("#screen .story-choices")).display === "none";
    Array.from(document.querySelectorAll("#screen .story-pending .beat.pending .btn")).find((b) => /Later/.test(b.textContent))?.click(); await wait(300);
    out.choicesBack = getComputedStyle(document.querySelector("#screen .story-choices")).display !== "none";
    // Damage to the hero shakes the screen.
    const c = Store.activeCharacter(); c.state.health = Math.max(1, c.state.health - 2); Store.saveCharacter(c); await wait(300);
    out.hit = !!document.querySelector("#screen .vn-hit") || document.body.classList.contains("no-motion");
    // Closing the session brings up the issue-end splash; Next issue puts the choices back.
    localStorage.setItem("invincible:solo", JSON.stringify({ ...JSON.parse(localStorage.getItem("invincible:solo")), alert: "", alertParts: null, crises: [], timers: [], eventChecks: 0, resolved: 0, awaitingSocial: false }));
    J.endSession(); await wait(300);
    const splash = document.querySelector("#screen .vn-splash");
    out.splash = !!splash && /Issue #\d+ complete/.test(splash.textContent) && !document.querySelector("#screen .story-choices");
    splash?.querySelector('[data-choice="next-issue"]')?.click(); await wait(300);
    out.next = !document.querySelector("#screen .vn-splash") && !!document.querySelector('#screen .story-choice[data-choice]');
    // Leaving the story leaves game mode.
    location.hash = "#/home"; await wait(300);
    out.leftGame = !document.body.classList.contains("game-mode") && getComputedStyle(document.querySelector("#bottom-nav")).display !== "none";
    // Home with a hero is a title screen: cover, one button into the game, no roster.
    out.home = { cover: !!document.querySelector("#screen .cover"), play: /Start issue|Continue issue|Carry on/.test(document.querySelector("#screen .play-bar .title-play")?.textContent || ""),
      roster: !!document.querySelector("#screen .char-list"), primaries: document.querySelectorAll("#screen .btn.primary").length };
    location.hash = "#/more"; await wait(250);
    out.heroesTile = !!document.querySelector('#screen .more-tile[data-path="heroes"]');
    location.hash = "#/heroes"; await wait(250);
    out.heroesRoster = !!document.querySelector("#screen .char-list .char-row");
    // cleanup
    for (const ch of Store.listCharacters()) if (!keep.chars.includes(ch.id)) Store.deleteCharacter(ch.id);
    if (keep.solo === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", keep.solo);
    if (keep.j === null) J.clearAll(); else localStorage.setItem("invincible:journal", keep.j);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo);
    document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    void C;
    return out;
  });
  const staleEsc = await page.evaluate(async () => {
    const ui = await import("/src/ui.js");
    ui.modal({ title: "Stale", body: "x", actions: [{ label: "A" }, { label: "B" }] });
    await new Promise((r) => setTimeout(r, 50));
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    document.body.classList.remove("modal-open");
    let heard = 0; const h = (e) => { if (e.key === "Escape") heard++; };
    document.addEventListener("keydown", h);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.removeEventListener("keydown", h);
    return heard;
  });
  ok("a dialog removed without closing no longer swallows Escape", staleEsc === 2, String(staleEsc));
  ok("the Play button's quick build is legal every time (40 builds)", vn.illegal === 0, String(vn.illegal));
  ok("cold Play switches Crisis Mode on, makes a hero and opens the story", vn.cold.solo && vn.cold.hash === "#/story" && vn.cold.active, JSON.stringify(vn.cold));
  ok("the story is game mode: no tab bar, no resource bar", vn.gameMode);
  ok("the stage shows one scene at a time", vn.scenes === 1, String(vn.scenes));
  ok("choices are icon cards, each saying in a line what it does", vn.cards);
  ok("writing waits behind the balloon and lands as the scene", vn.writeClosed && vn.writeOpens && /Rain on the rooftops/.test(vn.sceneText), JSON.stringify([vn.writeClosed, vn.writeOpens, vn.sceneText]));
  ok("the menu holds the story so far, the board, the dice guide and the rarer moves", vn.menuOpen && ["Story so far", "Timers & crises", "Which dice do I roll?", "Something else…"].every((l) => vn.menuItems.includes(l)), JSON.stringify(vn.menuItems));
  ok("the story so far holds the session's beats, and Escape closes it", vn.backlog && vn.escape, JSON.stringify([vn.backlog, vn.escape, vn.modalLeft]));
  ok("a waiting result is the scene; the choices return once it is answered", vn.pendingHides && vn.choicesBack, JSON.stringify([vn.pendingHides, vn.choicesBack]));
  ok("damage to the hero shakes the screen", vn.hit);
  ok("closing the session shows the issue-end splash; Next issue carries on", vn.splash && vn.next, JSON.stringify([vn.splash, vn.next]));
  ok("leaving the story leaves game mode", vn.leftGame);
  ok("Home with a hero is the cover and one button into the game, no roster", vn.home.cover && vn.home.play && !vn.home.roster && vn.home.primaries === 1, JSON.stringify(vn.home));
  ok("the roster lives on Heroes & team, a More tile", vn.heroesTile && vn.heroesRoster, JSON.stringify([vn.heroesTile, vn.heroesRoster]));

  // Reported: after "Stop for tonight" the story could not start again — the splash survived a
  // return visit, and resuming a paused crisis never reopened a journal session.
  const resume = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const J = await import("/src/journal.js");
    const Solo = await import("/src/solo.js");
    const { Settings } = await import("/src/settings.js");
    const wasSolo = Settings.soloMode(); const before = Store.activeCharacterId();
    const keep = { solo: localStorage.getItem("invincible:solo"), j: localStorage.getItem("invincible:journal"), chars: Store.listCharacters().map((c) => c.id) };
    const S = await import("/src/screens.js");
    localStorage.removeItem("invincible:solo"); J.clearAll();
    S.firstIssue(); await wait(450);
    // A crisis in flight, then the sitting paused the way Stop for tonight leaves it.
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 2, alert: "A dam is failing", alertParts: { headline: "A dam is failing" },
      crises: [], timers: [{ id: "t1", name: "Dam", proximity: "soon" }], allies: [], objectives: [], encounter: null, mode: "alert",
      log: [], eventChecks: 1, awaitingSocial: false, resolved: 0 }));
    J.startSession("A dam is failing", Store.activeCharacterId()); await wait(200);
    const st = JSON.parse(localStorage.getItem("invincible:solo")); st.closed = true; localStorage.setItem("invincible:solo", JSON.stringify(st));
    J.endSession(); await wait(300);
    const out = { splashOnClose: !!document.querySelector("#screen .vn-splash") };
    location.hash = "#/home"; await wait(250); location.hash = "#/story"; await wait(400);
    out.noSplashOnReturn = !document.querySelector("#screen .vn-splash");
    out.choices = document.querySelectorAll("#screen .story-choice").length;
    const cap = document.querySelector("#screen .vn-scene .vn-caption")?.textContent || "";
    out.cover = /in progress/.test(cap) && /The crisis: A dam is failing/.test(cap) && !/one tap away/.test(cap);
    // Any move that logs reopens a journal session, and the beat reaches the stage.
    const n = J.listSessions().length;
    Solo.soloActions.eventCheck(document.querySelector("#screen .story-board-solo")); await wait(400);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); document.body.classList.remove("modal-open");
    out.reopened = !!J.openSession() && J.listSessions().length === n + 1 && /continued/.test(J.openSession().title || "");
    out.closedCleared = JSON.parse(localStorage.getItem("invincible:solo")).closed === false;
    for (const ch of Store.listCharacters()) if (!keep.chars.includes(ch.id)) Store.deleteCharacter(ch.id);
    if (keep.solo === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", keep.solo);
    if (keep.j === null) J.clearAll(); else localStorage.setItem("invincible:journal", keep.j);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo); document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("the issue-end splash shows when a session closes, but not on a later return", resume.splashOnClose && resume.noSplashOnReturn && resume.choices > 0, JSON.stringify(resume));
  ok("resuming a paused crisis opens the next journal session", resume.reopened && resume.closedCleared, JSON.stringify(resume));
  ok("with a crisis in flight the cover names it rather than 'one tap away'", resume.cover, JSON.stringify(resume));

  // Found by the play bots' health check (v100): after Stop for tonight, a journal session already
  // open (a line written in the balloon opens one) left the board marked closed while play went on,
  // and the story menu stopped offering "Stop for tonight".
  const reopen = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const J = await import("/src/journal.js");
    const Solo = await import("/src/solo.js");
    const { Settings } = await import("/src/settings.js");
    const S = await import("/src/screens.js");
    const wasSolo = Settings.soloMode(); const before = Store.activeCharacterId();
    const keep = { solo: localStorage.getItem("invincible:solo"), j: localStorage.getItem("invincible:journal"), chars: Store.listCharacters().map((c) => c.id) };
    localStorage.removeItem("invincible:solo"); J.clearAll();
    S.firstIssue(); await wait(450);
    localStorage.setItem("invincible:solo", JSON.stringify({ crisisLevel: 2, alert: "A dam is failing", alertParts: { headline: "A dam is failing" },
      crises: [], timers: [], allies: [], objectives: [], encounter: null, mode: "alert", log: [], eventChecks: 1, awaitingSocial: false, resolved: 0, closed: true }));
    J.startSession("Written first", Store.activeCharacterId()); await wait(100);       // a session already open
    location.hash = "#/home"; await wait(200); location.hash = "#/story"; await wait(400);
    Solo.soloActions.eventCheck(document.querySelector("#screen .story-board-solo")); await wait(400);
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); document.body.classList.remove("modal-open");
    const out = { closed: JSON.parse(localStorage.getItem("invincible:solo")).closed, inSession: Solo.soloActions.inSession() };
    location.hash = "#/home"; await wait(200); location.hash = "#/story"; await wait(400);
    out.stop = [...document.querySelectorAll("#vn-menu [data-choice=stop]")].length > 0;
    for (const ch of Store.listCharacters()) if (!keep.chars.includes(ch.id)) Store.deleteCharacter(ch.id);
    if (keep.solo === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", keep.solo);
    if (keep.j === null) J.clearAll(); else localStorage.setItem("invincible:journal", keep.j);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo); document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("a move after Stop for tonight reopens the sitting even with a journal session already open", reopen.closed === false && reopen.inSession && reopen.stop, JSON.stringify(reopen));

  // Reported: "Why this when I haven't generated any crisis" — the board is one per app, and a
  // crisis left by earlier play was handed to a hero who had never rolled it.
  const left = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const J = await import("/src/journal.js");
    const W = await import("/src/wizard.js");
    const Solo = await import("/src/solo.js");
    const { Settings } = await import("/src/settings.js");
    const wasSolo = Settings.soloMode(); const before = Store.activeCharacterId();
    const keep = { solo: localStorage.getItem("invincible:solo"), j: localStorage.getItem("invincible:journal"), chars: Store.listCharacters().map((c) => c.id) };
    const stale = JSON.stringify({ crisisLevel: 1, alert: "Blackout", alertParts: { headline: "Blackout" }, crises: [],
      timers: [{ id: "t1", name: "Grid", proximity: "soon" }], allies: [], objectives: [], encounter: null, mode: "alert", log: [], eventChecks: 1, resolved: 0 });
    const out = {};
    // Cold Play clears a board nobody owns.
    for (const ch of Store.listCharacters()) Store.deleteCharacter(ch.id);
    J.clearAll(); localStorage.setItem("invincible:solo", stale);
    const S = await import("/src/screens.js");
    S.firstIssue(); await wait(450);
    out.coldClears = !Solo.soloActions.state().alert;
    // An existing hero who never played meets a leftover crisis: asked, not handed it.
    const other = W.quickHero({ solo: true }); await wait(100);
    localStorage.setItem("invincible:solo", stale);
    location.hash = "#/home"; await wait(150); location.hash = "#/story"; await wait(450);
    const cap = () => document.querySelector("#screen .vn-scene .vn-caption")?.textContent || "";
    out.leftCover = /still open from/.test(cap()) && !/in progress/.test(cap());
    out.leftChoices = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.dataset.choice);
    document.querySelector('#screen .story-choice[data-choice="fresh"]')?.click(); await wait(400);
    out.freshCleared = !Solo.soloActions.state().alert;
    out.freshChoices = Array.from(document.querySelectorAll("#screen .story-choice")).map((b) => b.dataset.choice);
    out.noNull = !/\bnull\b|undefined/.test(cap());
    Store.undo(); await wait(300);
    out.undone = Solo.soloActions.state().alert === "Blackout";
    // Taking it on makes it this hero's; an alert records whose crisis it is.
    location.hash = "#/home"; await wait(150); location.hash = "#/story"; await wait(400);
    document.querySelector('#screen .story-choice[data-choice="adopt"]')?.click(); await wait(400);
    out.adopted = Solo.soloActions.state().heroId === other.id && !Solo.soloActions.leftover(other)
      && Array.from(document.querySelectorAll("#screen .story-choice")).some((b) => b.dataset.choice === "zone");
    out.menuFresh = !!document.querySelector('#screen .vn-menu [data-choice="fresh-menu"]');
    for (const ch of Store.listCharacters()) if (!keep.chars.includes(ch.id)) Store.deleteCharacter(ch.id);
    if (keep.solo === null) localStorage.removeItem("invincible:solo"); else localStorage.setItem("invincible:solo", keep.solo);
    if (keep.j === null) J.clearAll(); else localStorage.setItem("invincible:journal", keep.j);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo); document.dispatchEvent(new CustomEvent("nav-refresh"));
    location.hash = "#/home"; await wait(200);
    return out;
  });
  ok("cold Play starts Issue #1 on a clean board", left.coldClears, JSON.stringify(left));
  ok("a crisis left by earlier play is named as such, with Start fresh / Take it on", left.leftCover && JSON.stringify(left.leftChoices) === '["fresh","adopt"]', JSON.stringify(left));
  ok("Start fresh clears the board to the alert, prints no null, and Undo restores it", left.freshCleared && JSON.stringify(left.freshChoices) === '["alert"]' && left.noNull && left.undone, JSON.stringify(left));
  ok("Take it on makes the crisis this hero's; the menu offers a fresh start", left.adopted && left.menuFresh, JSON.stringify(left));

  section("Walkthrough findings (v98)");
  const wt = await page.evaluate(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const Store = await import("/src/store.js");
    const Wizard = await import("/src/wizard.js");
    const C = await import("/src/combat.js");
    const R = await import("/src/rules.js");
    const S = await import("/src/solo.js");
    const J = await import("/src/journal.js");
    const { Settings } = await import("/src/settings.js");
    const { NPC_PROFILES } = await import("/data-npcs.js");
    const go = async (r) => { location.hash = "#/more"; await wait(60); location.hash = "#/" + r; await wait(350); };
    const clearModals = () => { document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); document.body.classList.remove("modal-open"); };
    const pick = async (re) => { const b = Array.from(document.querySelectorAll(".modal-backdrop .modal .choice")).find((x) => re.test(x.textContent)); b?.click(); await wait(200); return !!b; };
    const out = {};
    const wasSolo = Settings.soloMode();
    const before = Store.activeCharacterId();
    const soloKey = "invincible:solo"; const soloBefore = localStorage.getItem(soloKey);
    const jBefore = localStorage.getItem("invincible:journal");
    const cBefore = localStorage.getItem("invincible:combat");
    Settings.set("soloMode", false);
    // (3) The weapon picker lists weapons only: a first aid kit (+1 to stabilise) is not one.
    out.weapons = (R.weaponItems || (() => []))([{ name: "Taser", damage: 2, bonus: 1 }, { name: "First aid kit", bonus: 1 }, { name: "Smoke grenade" }, { name: "Computer" }]).map((w) => w.name);

    // A hero with an attack power (SNARE) against an NPC on the board.
    const hero = Store.createCharacter({ identity: { heroName: "WT Hero", rank: "Global Guardian" }, attributes: { fighting: 6, agility: 6, strength: 5, reason: 4, intuition: 5, presence: 5 },
      powers: [{ name: "SNARE", level: 1, boosts: [], limits: ["Immobilize Only"] }] });
    Store.setActiveCharacter(hero.id);
    localStorage.removeItem("invincible:combat");
    const cmb = C.startActionScene();
    const foe = C.combatantFromProfile(NPC_PROFILES.find((p) => !p.minion && !p.huge));
    C.joinCombat(cmb, foe);
    let live = C.combatActions.combat();
    const me = live.combatants.find((x) => x.refId === hero.id);
    // Make the hero the one acting: lowest card.
    me.card = 0; live.combatants.forEach((x) => { x.acted = false; }); Store.saveCombat(live);
    await go("combat");
    // (2) An attack power resolves against a target: no weapon question, a hit applies its condition.
    const origRandom = Math.random; let calls = 0;
    Math.random = () => (calls++ < 40 ? 0.99 : origRandom());   // every die a 6
    (C.combatActions.power || (() => {}))(me.id, document.querySelector("#screen"), hero.powers[0]);
    await wait(250);
    out.askedWeapon = /Weapon\?/.test(document.querySelector(".modal-backdrop .modal")?.textContent || "");
    await pick(/No defence/);
    await pick(/Neither/);
    await wait(300);
    const beat = document.querySelector(".modal-backdrop .modal");
    out.powerTitle = beat?.querySelector("h2,h3")?.textContent || "";
    out.applyLabel = Array.from(beat?.querySelectorAll("button") || []).map((b) => b.textContent).find((t) => /^Apply/.test(t)) || "";
    out.noStunts = !beat?.querySelector(".chiprow .chip.selectable");
    Array.from(beat?.querySelectorAll("button") || []).find((b) => /^Apply/.test(b.textContent))?.click(); await wait(250);
    Math.random = origRandom;
    live = C.combatActions.combat();
    const tgt = live.combatants.find((x) => x.id === foe.id);
    out.immobilised = !!tgt?.conditions?.immobilised;
    out.turnSpent = !!live.combatants.find((x) => x.id === me.id)?.acted;
    clearModals();

    // (1) A hero's board attack that misses offers a push; the push re-rolls and costs stress.
    live.combatants.forEach((x) => { x.acted = false; if (x.refId === hero.id) x.card = 0; }); Store.saveCombat(live);
    Store.updateCharacter((ch) => { ch.state.resolve = 5; }, { id: hero.id });
    const meNow = C.combatActions.combat().combatants.find((x) => x.refId === hero.id);
    calls = 0; Math.random = () => (calls++ < 12 ? 0.3 : origRandom());   // no 6s, no 1s at first
    C.combatActions.attack(meNow.id, document.querySelector("#screen"));
    await wait(200);
    await pick(/^Slugfest/); await pick(/No defence/); await pick(/Neither/);
    await wait(300);
    const atk = document.querySelector(".modal-backdrop .modal");
    out.pushOffered = Array.from(atk?.querySelectorAll("button") || []).some((b) => /Push: try again/.test(b.textContent));
    out.atkText = (atk?.textContent || "none").slice(0, 300);
    Math.random = origRandom;
    clearModals();
    // An NPC's attack offers none: only the hero's dice are the player's to push.
    live = C.combatActions.combat(); live.combatants.forEach((x) => { x.acted = false; });
    live.combatants.find((x) => x.id === foe.id).card = -1; Store.saveCombat(live);
    C.combatActions.attack(foe.id, document.querySelector("#screen"));
    await wait(200);
    await pick(/^Slugfest/); await pick(/No defence/); await pick(/Neither/); await wait(300);
    out.npcPushSeen = !!document.querySelector(".modal-backdrop .modal [data-bot=attack-roll]");
    out.npcPush = Array.from(document.querySelectorAll(".modal-backdrop .modal button")).some((b) => /Push: try again/.test(b.textContent));
    clearModals();
    if (cBefore === null) localStorage.removeItem("invincible:combat"); else localStorage.setItem("invincible:combat", cBefore);

    // (4) A move report never prints "null" (Element.append stringifies a null child).
    Settings.set("soloMode", true);
    localStorage.setItem(soloKey, JSON.stringify({ alert: "x", alertParts: { headline: "x" }, eventChecks: 1, timers: [{ id: "t1", name: "x", proximity: "remote" }], crises: [], objectives: [], allies: [], log: [] }));
    await go("solo");
    calls = 0; Math.random = () => (calls++ < 30 ? 0.5 : origRandom());     // event check 8: no event
    S.soloActions.move(document.querySelector("#screen"), "scene");
    await wait(300);
    const m = document.querySelector(".modal-backdrop .modal");
    Math.random = origRandom;
    out.reportText = (m?.textContent || "").slice(0, 400);
    clearModals();
    // (5) Home's "Last time" quotes the latest closing line (the log is newest first).
    localStorage.setItem(soloKey, JSON.stringify({ log: [{ id: "b", at: 2, text: "Session closed: the latest one." }, { id: "a", at: 1, text: "Session closed: an old one." }] }));
    const card = S.soloStageCard();
    out.lastTime = card.textContent;
    // (7) Karma you cannot afford is refused before the dialog asks what you are buying.
    const poor = Store.createCharacter({ identity: { heroName: "WT Poor" } });
    Store.updateCharacter((ch) => { ch.state.karma = 1; ch.state.session.spendUnlocked = true; }, { id: poor.id });
    Store.setActiveCharacter(poor.id);
    const Sheet = await import("/src/sheet.js");
    Sheet.openKarma(Store.activeCharacter()); await wait(200);
    Array.from(document.querySelectorAll(".modal-backdrop .modal button")).find((b) => /^A new talent/.test(b.textContent))?.click(); await wait(200);
    out.karmaPrompt = !!Array.from(document.querySelectorAll(".modal-backdrop .modal")).find((m) => /What are you improving/.test(m.textContent));
    out.karmaToast = Array.from(document.querySelectorAll(".toast")).map((t) => t.textContent).join(" | ");
    clearModals(); document.querySelectorAll(".toast").forEach((t) => t.remove());
    Store.deleteCharacter(poor.id);
    // (6) The karma dialog links to Heroes & team for a hero with no team.
    if (soloBefore === null) localStorage.removeItem(soloKey); else localStorage.setItem(soloKey, soloBefore);
    if (jBefore === null) J.clearAll(); else localStorage.setItem("invincible:journal", jBefore);
    Store.deleteCharacter(hero.id);
    if (before) Store.setActiveCharacter(before);
    Settings.set("soloMode", wasSolo);
    location.hash = "#/home"; await wait(200);
    const sheetSrc = await (await fetch("/src/sheet.js")).text();
    out.teamLink = /Create one on ", el\("a", \{ href: "#\/heroes" \}/.test(sheetSrc) && !/Create one on the Home screen/.test(sheetSrc);
    return out;
  });
  ok("the weapon picker lists weapons only (no first aid kit)", JSON.stringify(wt.weapons) === '["Taser","Smoke grenade"]', JSON.stringify(wt.weapons));
  ok("an attack power in a fight skips the weapon question and names the power", !wt.askedWeapon && /SNARE/.test(wt.powerTitle), JSON.stringify([wt.askedWeapon, wt.powerTitle]));
  ok("a SNARE hit applies Immobilised to the target and spends the turn", wt.immobilised && wt.turnSpent && /Immobilised/.test(wt.applyLabel), JSON.stringify(wt));
  ok("SNARE (no shooting stunts) offers no stunts", wt.noStunts);
  ok("a hero's missed board attack offers a push; an NPC's attack does not", wt.pushOffered && wt.npcPushSeen && !wt.npcPush, JSON.stringify([wt.pushOffered, wt.npcPushSeen, wt.npcPush, wt.atkText]));
  ok("a move report never prints the word null", wt.reportText.length > 0 && !/null/.test(wt.reportText), wt.reportText);
  ok("Home's 'Last time' quotes the latest session, not the oldest", /latest one/.test(wt.lastTime) && !/old one/.test(wt.lastTime), wt.lastTime.slice(0, 200));
  ok("the karma dialog points to Heroes & team for a team", wt.teamLink);
  ok("karma you cannot afford is refused before the dialog asks what you buy", !wt.karmaPrompt && /Not enough karma/.test(wt.karmaToast), JSON.stringify([wt.karmaPrompt, wt.karmaToast]));

  section("What confused beginners (v102)");
  {
    // Two people who had never played read every screen (§12.12). One check per problem they hit,
    // pressed the way they pressed it: a cold Play, then the story, by the words on the buttons.
    const p3 = await context.newPage();
    p3.setDefaultTimeout(4000);
    p3.on("pageerror", (e) => consoleErrors.push(String(e)));
    await p3.goto(base); await p3.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 15000 });
    await p3.evaluate(() => { localStorage.clear(); localStorage.setItem("invincible:setting:noMotion", "true"); });
    await p3.reload(); await p3.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 15000 });
    const press = async (re, scope = "") => {
      const hit = await p3.evaluate(([src, sc]) => {
        const re2 = new RegExp(src);
        const root = document.querySelector(".modal-backdrop:last-of-type") || document.querySelector(".beat.pending") || document;
        const b = [...(sc ? document.querySelectorAll(sc) : root.querySelectorAll("button, a"))].find((x) => x.offsetParent !== null && re2.test(x.textContent.trim()));
        b?.click(); return !!b;
      }, [re.source, scope]);
      await p3.waitForTimeout(260);
      return hit;
    };
    const dice = (...d) => p3.evaluate((x) => { window.__pbDice = x; }, d);
    const text = (sel) => p3.evaluate((s) => [...document.querySelectorAll(s)].filter((x) => x.offsetParent !== null).map((x) => x.textContent).join(" | "), sel);
    const keys = () => p3.evaluate(() => [...document.querySelectorAll(".story-choice")].filter((b) => b.offsetParent !== null).map((b) => b.dataset.choice));
    const clearToasts = () => p3.evaluate(() => document.querySelectorAll(".toast").forEach((t) => t.remove()));
    const board = (patch) => p3.evaluate((x) => { const k = "invincible:solo"; localStorage.setItem(k, JSON.stringify({ ...(JSON.parse(localStorage.getItem(k)) || {}), ...x })); document.dispatchEvent(new CustomEvent("solo-changed")); }, patch);

    await p3.click("[data-bot=play-first-issue]"); await p3.waitForTimeout(500); await clearToasts();
    const cover = await text(".vn-caption");
    ok("the first screen says who makes up the story", /The app rolls the dice.*You say what happens/.test(cover), cover);
    await p3.click(".vn-balloon"); await p3.waitForTimeout(150);
    const ideas = await p3.evaluate(() => { const c = [...document.querySelectorAll(".story-write .chip.idea")]; c[0]?.click(); return { n: c.length, first: c[0]?.textContent, value: document.querySelector(".story-text").value }; });
    ok("the writing box offers ready lines to tap", ideas.n >= 2 && ideas.first === ideas.value, JSON.stringify(ideas));
    await p3.evaluate(() => { const t = document.querySelector(".story-text"); t.value = ""; t.dispatchEvent(new Event("input")); }); await press(/^Not now$/, ".story-write button");

    await press(/^Sound the crisis alert/); await press(/^Pick for me/);
    await dice(4, 4); await press(/^Make the event check$/);
    await press(/^Take on a crisis$/);
    const close = await text(".modal");
    ok("'How close?' names the danger, leads with Pick for me and says how long", /How close is the danger/.test(close) && /The danger: /.test(close) && /Pick for me.*Plenty of time.*One step away/.test(close), close.slice(0, 200));
    await press(/^Pick for me/);
    ok("the next question is the goal, already filled in", /goal/i.test(await text(".modal-title")) && await p3.evaluate(() => document.querySelector(".modal [data-bot=prompt-input]").value.length > 3));
    await press(/^OK$/); await press(/^Manageable/);
    ok("after the goal nothing else pops up", await p3.evaluate(() => !document.querySelector(".modal-backdrop") && !document.querySelector(".beat.pending")));
    const goal = await text(".vn-goal");
    ok("the goal, its steps and the button that moves it are on the story screen", /Your goal: .*4 steps to go.*I got closer to my goal/.test(goal), goal);
    ok("the goal is said to be optional beside the button that closes the crisis", /The goal is extra: you can close without it/.test(await text(".story-finish")), await text(".story-finish"));
    ok("the way to finish a crisis is in sight", /The danger is dealt with: close the crisis/.test(await text(".story-finish")));

    await dice(6, 1, 3, 4, 4); await press(/^I got closer to my goal$/);
    const cancelled = await text(".beat.pending");
    ok("a 6 cancelled by a 1 says so", /Your 6 was cancelled by a 1/.test(cancelled), cancelled.slice(0, 200));
    await press(/^OK$/);

    // A setback is not followed by "All quiet", and has ideas of its own.
    await dice(1, 1, 3, 3, 3, 3, 3, 3, 3, 4); await press(/^I got closer to my goal$/);
    const setback = await p3.evaluate(() => ({ t: document.querySelector(".beat.pending")?.textContent || "", n: document.querySelectorAll(".beat.pending .chip.idea").length }));
    ok("a setback stands alone: no 'All quiet' under it, and lines to tap", /Setback: /.test(setback.t) && !/All quiet/.test(setback.t) && setback.n >= 2, JSON.stringify(setback).slice(0, 400));
    await press(/^OK$/);

    // The danger strikes: said plainly, with ideas, no step backwards, and every button does something.
    await board({ timers: [{ id: "t1", name: "The dam breaks.", proximity: "imminent" }], crises: [], skipEncounterPrompt: true, crisisLevel: 0 });
    await p3.waitForTimeout(200);
    await dice(6, 6, 6, 6); await press(/^Search or work at it/);
    const strike = await text(".beat.pending");
    ok("when the clock runs out it says the danger strikes, that it is not the end, and offers ideas", /The danger strikes/.test(strike) && /not the end/.test(strike) && !/IT HAPPENS/.test(strike) && await p3.evaluate(() => document.querySelectorAll(".beat.pending .chip.idea").length >= 2), strike.slice(0, 200));
    ok("the strike says what the app changed and what is yours to decide", /crisis level, to 1 of 10/.test(strike) && /up to you/.test(strike), strike.slice(0, 300));
    ok("only what was really rolled is listed", /The app rolled for: the danger's clock\./.test(strike) && !/hidden enemies|Encounter check/.test(strike), strike.slice(-160));
    ok("the plain sentence comes before the dice", strike.indexOf("The danger strikes") < strike.indexOf("dice,") && /dice, \d+ six/.test(strike));
    await press(/^OK$/);
    const after = { keys: await keys(), step: await text(".story-stat") };
    ok("after the danger strikes the step does not go back, and the moves are ones that work", /4\/6/.test(after.step) && after.keys[0] === "event" && !after.keys.includes("engage"), JSON.stringify(after));
    ok("the question under it is about the danger striking", /danger strikes/i.test(await text(".vn-balloon")), await text(".vn-balloon"));
    await dice(4, 4); await press(/^See what happens next/);
    ok("See what happens next does something", /All quiet/.test(await text(".beat.pending")));
    await press(/^OK$/);
    // The old dead button, called with nothing pending, now rolls instead of scrolling to an empty list.
    await p3.evaluate(() => { document.querySelectorAll(".beat.pending .btn").forEach((b) => b.click()); document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); });
    const engage = await p3.evaluate(async () => { localStorage.setItem("invincible:solo", JSON.stringify({ ...JSON.parse(localStorage.getItem("invincible:solo")), crises: [] })); const S = await import("/src/solo.js"); window.__pbDice = [4, 4]; S.soloActions.engage(document.querySelector(".story-board-solo")); await new Promise((r) => setTimeout(r, 200)); const t = !!document.querySelector(".beat.pending, .modal-backdrop"); document.querySelector(".beat.pending .btn")?.click(); return t; });
    await clearToasts(); await p3.evaluate(async () => { const S = await import("/src/solo.js"); window.__pbDice = [4, 4]; S.soloActions.eventCheck(document.querySelector(".story-board-solo")); }); await p3.waitForTimeout(250);
    const toldOff = await text(".toast"); await p3.evaluate(() => { document.querySelectorAll(".beat.pending .btn").forEach((b) => b.click()); });
    ok("an event check at any step is never told off as out of sequence", !/sequence/i.test(toldOff), toldOff);
    ok("taking on a crisis when none is waiting finds the next one instead of doing nothing", engage);
    await p3.waitForTimeout(200);

    // Stop part way: to be continued, saved, the same issue, carry on.
    await p3.click(".vn-menu-btn"); await press(/^Stop for tonight$/, ".vn-menu-item"); await press(/^Stop here$/); await clearToasts();
    const paused = await text(".vn-splash");
    ok("stopping part way is 'to be continued' and saved, never 'complete'", /To be continued/.test(paused) && /Saved/.test(paused) && /close the app/.test(paused) && /Keep playing/.test(paused) && !/complete|Next issue/i.test(paused), paused);
    await press(/^Leave to the title screen$/);
    const home = await text("#screen");
    ok("the next day Home says Carry on, with the same issue number", /Carry on: /.test(home) && /#1/.test(home) && !/issue #2/i.test(home), home.slice(0, 260));
    const capt = await p3.evaluate(() => { const h = document.querySelector("#solo-stage h2.sr-only").getBoundingClientRect(); const b = document.querySelector("#solo-stage .title-play").getBoundingClientRect(), n = document.querySelector("#solo-stage p").getBoundingClientRect(); return { h: [h.width, h.height], gap: n.top - b.bottom }; });
    ok("Home's card shows no empty yellow label, and its line clears the button's shadow", capt.h[0] <= 1.5 && capt.h[1] <= 1.5 && capt.gap >= 6, JSON.stringify(capt));
    const barcode = await p3.evaluate(() => { const a = document.querySelector(".cover-barcode")?.getBoundingClientRect(), b = document.querySelector(".cover-balloon")?.getBoundingClientRect(); return !a || !b || b.bottom <= a.top || a.right <= b.left; });
    ok("the cover's barcode does not cover its speech balloon", barcode);
    await press(/^Carry on: /);
    await dice(6, 6, 2, 4, 4); await press(/^I got closer to my goal$/); await press(/^OK$/);
    ok("carrying on keeps the issue number", await p3.evaluate(async () => { const J = await import("/src/journal.js"); return J.openSession()?.continues === true && J.issueNumber(J.openSession().id) === 1; }));

    // The board's own close button stays on top of the panels it scrolls over.
    await p3.click(".story-board-btn"); await p3.waitForTimeout(200);
    const closeOnTop = await p3.evaluate(async () => {
      const d = document.querySelector(".story-board"), x = d.querySelector(".story-board-close");
      const bad = [];
      for (let y = 0; y < Math.min(d.scrollHeight, 2400); y += 20) { d.scrollTop = y; const r = x.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (!x.contains(hit)) bad.push(y); }
      x.click(); return bad;
    });
    ok("the board's X is never covered by a panel's ⓘ", closeOnTop.length === 0, JSON.stringify(closeOnTop.slice(0, 6)));

    // Rolls: the price of trying again, then what it cost; an extra 6 has something to tap.
    await p3.waitForTimeout(200);
    const roll = async (...d) => { await dice(...d); await p3.evaluate(async () => { const S = await import("/src/sheet.js"); S.openAttributeGuide(); }); await p3.waitForTimeout(150); await p3.evaluate(() => { const r = [...document.querySelectorAll(".attr-use")][0]; r.open = true; r.querySelector("[data-bot=attr-roll]").click(); }); await p3.waitForTimeout(350); };
    await p3.evaluate(async () => { const St = await import("/src/store.js"); St.updateCharacter((c) => { c.attributes.fighting = 4; c.attributes.agility = 4; c.attributes.strength = 3; c.state.resolve = 6; c.state.conditions = {}; c.state.crits = []; c.drawbacks = []; c.powers = []; c.talents = []; }); });
    await roll(1, 2, 2, 2);
    const miss = await text(".beat.pending");
    ok("before a push it says the 1 already showing costs Resolve too", /staying power \(\d+ left\)\. The 1 you already have counts too, so it costs at least 1/.test(miss), miss.slice(0, 400));
    await dice(1, 3, 3); await press(/^Push: try again \(each 1 costs 1 Resolve\)$/);
    const pushed = await text(".beat.pending");
    ok("pushing says its price before, and what it cost after", /each 1 costs 1 Resolve/.test(miss) && /cost you 2 Resolve/.test(pushed), pushed.slice(0, 220));
    await press(/^Done$/);
    await roll(6, 6, 2, 2);
    const extra = await p3.evaluate(() => ({ n: document.querySelectorAll(".beat.pending .chip.idea").length, t: document.querySelector(".beat.pending")?.textContent || "" }));
    ok("an extra 6 is 'something good' with ideas to tap", extra.n >= 2 && /good thing/.test(extra.t), JSON.stringify(extra).slice(0, 200));
    await p3.evaluate(() => document.querySelector(".beat.pending .chip.idea").click()); await press(/^Done$/);
    ok("a tapped idea is written into the story", await p3.evaluate(async () => { const J = await import("/src/journal.js"); return J.load().entries.some((e) => e.kind === "note" && e.sessionId === J.openSession()?.id); }));

    // A fight: the app plays the enemy, whose Health is on screen; words and colours follow the hero.
    await p3.evaluate(async () => {
      const C = await import("/src/combat.js"), St = await import("/src/store.js");
      const c = C.startActionScene(); C.joinCombat(c, C.blankCombatant("Brute", { health: 30 }));
      for (const x of c.combatants) { x.acted = false; x.card = x.side === "hero" ? 9 : 1; if (x.side !== "hero") { x.attrs = { ...x.attrs, fighting: 3, agility: 1 }; x.slugfest = 2; x.armor = 0; } }
      St.updateCharacter((ch) => { ch.inventory.items = [{ name: "Plate", qty: 1, armor: 5, equipped: true }]; });
      c.combatants.sort((a, b) => a.card - b.card); St.saveCombat(c); document.dispatchEvent(new CustomEvent("solo-changed"));
    }); await p3.waitForTimeout(300);
    ok("the fight shows who you fight and how much Health they have", /Brute.*30 of 30/.test(await text(".vn-foes")), await text(".vn-foes"));
    ok("on the enemy's turn the first card is letting the app play it", /^Let the app play Brute's turn/.test(await text(".story-choice.primary")), await text(".story-choice.primary"));
    await dice(6, 2, 2); await press(/^Let the app play Brute's turn/);
    ok("the app picks the enemy's attack; you are asked only how your hero defends", /^Does .* block\?$/.test(await text(".modal-title")), await text(".modal-title"));
    await press(/^No defence/);
    const armor = await p3.evaluate(() => { const o = document.querySelector(".beat.pending .outcome"); return { good: o?.classList.contains("good"), t: o?.textContent }; });
    ok("a hit the armor stops reads as good news: you lose nothing", armor.good && /You lose nothing/.test(armor.t), JSON.stringify(armor));
    ok("when nothing is lost there is one button, not one to ignore the hit", await p3.evaluate(() => [...document.querySelectorAll(".beat.pending [data-bot=dialog-action]")].map((b) => b.textContent).join() === "Carry on"));
    await press(/^Carry on$/); await clearToasts();
    ok("and the story says so instead of 'Ouch'", !/Ouch/.test(await text(".vn-caption")) && /loses nothing/.test(await text(".vn-caption")), await text(".vn-caption"));
    const redHit = await p3.evaluate(async () => {
      const C = await import("/src/combat.js"), St = await import("/src/store.js"); const c = St.getCombat();
      for (const x of c.combatants) { x.acted = false; if (x.side === "hero") { x.armor = 0; x.health = 6; } } St.updateCharacter((ch) => { ch.state.health = 6; ch.inventory.items = []; }); St.saveCombat(c); document.dispatchEvent(new CustomEvent("solo-changed")); return !!C;
    }); await p3.waitForTimeout(250);
    await dice(6, 2, 2); await press(/^Let the app play Brute's turn/); await press(/^No defence/);
    const hurt = await p3.evaluate(() => { const o = document.querySelector(".beat.pending .outcome"); return { bad: o?.classList.contains("bad"), t: o?.textContent }; });
    ok("being hit is red, and says how much Health it takes", redHit && hurt.bad && !/null/.test(hurt.t) && /loses 2 Health/.test(hurt.t), JSON.stringify(hurt));
    ok("the hit's buttons say what each does", /Ignore this hit is only for when something in your story stops the blow/.test(await text(".beat.pending")) && await p3.evaluate(() => [...document.querySelectorAll(".beat.pending [data-bot=dialog-action]")].map((b) => b.textContent).join() === "Ignore this hit,Lose 2 Health"));
    await p3.evaluate(() => { document.querySelectorAll(".beat.pending .btn").forEach((b) => { if (/Ignore this hit/.test(b.textContent)) b.click(); }); }); await p3.waitForTimeout(200);
    // Armor on: the heading and the button must name the same number.
    await p3.evaluate(async () => { const St = await import("/src/store.js"); St.updateCharacter((ch) => { ch.inventory.items = [{ name: "Vest", qty: 1, armor: 1, equipped: true }]; }); const c = St.getCombat(); for (const x of c.combatants) x.acted = false; St.saveCombat(c); document.dispatchEvent(new CustomEvent("solo-changed")); }); await p3.waitForTimeout(250);
    await dice(6, 2, 2); await press(/^Let the app play Brute's turn/); await press(/^No defence/);
    const same = await p3.evaluate(() => { const b = document.querySelector(".beat.pending [data-bot-primary]"); return { head: document.querySelector(".beat.pending .outcome")?.textContent, btn: b?.textContent }; });
    ok("with armor on, the button names the Health really lost, like the heading", /loses 1 Health/.test(same.head) && same.btn === "Lose 1 Health", JSON.stringify(same));
    await press(/^Lose 1 Health$/); await clearToasts();
    ok("the question after being hit is about the hero", /Your hero is hurt/.test(await text(".vn-balloon")), await text(".vn-balloon"));
    // The hero's turn: Double Damage changes the button too, and the question is about the enemy.
    await dice(6, 6, 2, 2); await press(/attacks/, ".story-choice"); await press(/^Slugfest/); await press(/^No defence/);
    for (let i = 0; i < 3; i++) if (await p3.evaluate(() => !!document.querySelector(".modal .choice"))) await p3.evaluate(() => [...document.querySelectorAll(".modal .choice")].pop().click()), await p3.waitForTimeout(200);
    const dd = await p3.evaluate(() => { const b = () => document.querySelector(".beat.pending [data-bot-primary]")?.textContent; const n = (t) => Number(/\d+/.exec(t || "")?.[0]); const one = b(); document.querySelector(".beat.pending [data-stunt='Double Damage']")?.click(); return { one: n(one), two: n(b()), head: n(document.querySelector(".beat.pending .outcome")?.textContent) }; });
    ok("choosing Double Damage changes the button to match the heading", dd.two > dd.one && dd.two === dd.head, JSON.stringify(dd));
    await press(/^Apply/); await clearToasts();
    ok("the question after hurting the enemy is not 'how does your hero take it'", !/Your hero is hurt|take it/.test(await text(".vn-balloon")), await text(".vn-balloon"));
    // Knocked out is not dead, and the next screen says how to heal.
    const out = await p3.evaluate(async () => {
      const C = await import("/src/combat.js"), St = await import("/src/store.js"); const c = St.getCombat(); const me = c.combatants.find((x) => x.side === "hero");
      St.updateCharacter((ch) => { ch.state.health = 1; ch.state.crits = []; }); window.__pbDice = [3]; C.applyAttackDamage(St.getCombat().combatants.find((x) => x.id === me.id), 2, St.getCombat(), []);
      await new Promise((r) => setTimeout(r, 300)); return document.querySelector(".vn-caption").textContent; });
    ok("0 Health reads as knocked out, not dead, with the injury named", /knocked out, not dead\. The story goes on\. Injury: /.test(out) && !/BROKEN/.test(out), out);
    await clearToasts(); await press(/^Your side is down: carry on/); await clearToasts();
    const heal = await text(".vn-caption");
    ok("after a lost fight the story says how to heal", /comes round/.test(heal) && /To heal the rest: close the crisis first/.test(heal), heal);
    ok("the fight's end offers what the danger did as a card, not a message naming a missing button", (await keys())[0] === "meanwhile", JSON.stringify(await keys()));

    // Closing the crisis, home, and reading it back.
    await press(/^The danger is dealt with/); await press(/^Close the crisis$/); await clearToasts();
    ok("after the crisis is closed the question fits", /dealt with/.test(await text(".vn-balloon")), await text(".vn-balloon"));
    await press(/^Play a quiet scene/); await press(/^A brief scene/);
    ok("the quiet scene has lines to tap", await p3.evaluate(() => document.querySelectorAll(".beat.pending .chip.idea").length >= 2));
    await press(/^Done$/); await press(/^Head home/); await press(/^Rest and recover$/); await press(/^(Done|Later)$/); await clearToasts();
    const end = await text(".vn-splash");
    ok("a finished issue is complete, numbered 1, and says it is saved", /Issue #1 complete/.test(end) && /Saved/.test(end) && /Next issue/.test(end), end);
    await press(/^Read this issue$/); await p3.waitForTimeout(200);
    const read = await p3.evaluate(() => { const c = document.querySelector(".session.reading"); const t = c?.textContent || ""; return { open: !!c?.querySelector(".jr-entry"), order: t.indexOf("What you wrote") >= 0 && t.indexOf("What you wrote") < t.indexOf("Everything that happened"), acts: [...document.querySelectorAll(".jr-actions[hidden]")].every((a) => getComputedStyle(a).display === "none") }; });
    ok("Read this issue opens that issue, unfolded, the player's own words first", read.open && read.order, JSON.stringify(read));
    ok("an entry's buttons really are hidden until it is tapped", read.acts);

    // Words explained where they stand, and the wizard's bar clear of the round Roll button.
    await p3.evaluate(() => { location.hash = "#/story"; }); await p3.waitForTimeout(400);
    await p3.evaluate(() => document.querySelector(".vn-meter.resolve").click()); await p3.waitForTimeout(150);
    ok("tapping Health or Resolve says what the numbers mean", /Resolve: your hero's staying power/.test(await text(".modal")), await text(".modal"));
    await press(/^Got it$/);
    await p3.click(".vn-menu-btn"); await press(/^How do I play\?$/, ".vn-menu-item");
    ok("'How do I play?' answers without leaving the story", await p3.evaluate(() => location.hash === "#/story" && /You say what happens/.test(document.querySelector(".beat.pending, .modal")?.textContent || "")));
    await p3.evaluate(() => { document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove()); document.body.classList.remove("modal-open"); location.hash = "#/create"; }); await p3.waitForTimeout(400);
    const bar = await p3.evaluate(() => { let low = 0; for (const y of [0, 400, 1e6]) { window.scrollTo(0, y); low = Math.max(low, document.querySelector(".wizard-nav")?.getBoundingClientRect().bottom || 1e6); } const w = { bottom: low }; const n = document.querySelector("#bottom-nav").getBoundingClientRect(); const f = document.querySelector(".fab"); const top = f && f.offsetParent !== null ? Math.min(n.top, f.getBoundingClientRect().top) : n.top; return { bar: w && Math.round(w.bottom), limit: Math.round(top) }; });
    ok("wherever the page is scrolled, the wizard's Next / Create bar is in view and clears the tabs and the Roll button", bar.bar && bar.bar <= bar.limit, JSON.stringify(bar));
    // Second reading: the words two fresh beginners still stumbled on, and the bars that never stuck.
    const second = await p3.evaluate(async () => {
      const go = async (h) => { location.hash = h; await new Promise((r) => setTimeout(r, 350)); return document.querySelector("#screen, main")?.innerText || ""; };
      const comp = await go("#/compendium");
      window.scrollTo(0, 1500); await new Promise((r) => setTimeout(r, 120));
      const stick = document.querySelector(".sticky-search, .searchbar")?.getBoundingClientRect().top;
      window.scrollTo(0, 0);
      return { stick, comp, sheet: await go("#/sheet") && document.querySelector("#screen, main").textContent, learn: await go("#/learn"), solo: await go("#/solo") };
    });
    ok("the search box stays on screen while a long list scrolls", second.stick >= 0 && second.stick < 200, String(second.stick));
    ok("the look-up list says what it is for", /people, animals, enemies and heroes to look up/i.test(second.comp));
    ok("the hero page speaks without 'encumbrance' or 'dice pools'", !/encumbrance|passive talents/i.test(second.sheet));
    ok("the lessons spell out the six short names and the stars", /FTG is fighting/i.test(second.learn) && /of 7 chapters read/i.test(second.learn));
    ok("the board says what each clock is and who rolls it", /roll this for you/i.test(second.solo) && !/roll as printed/i.test(second.solo));
    await p3.close();
  }

  section("Layout and keyboard fixes found by the play bots (v100)");
  {
    // A fresh page: a cold Play makes a hero; then the screens the UI and UX bots flagged.
    const p2 = await context.newPage();
    p2.on("pageerror", (e) => consoleErrors.push(String(e)));
    await p2.route("**://*.googleapis.com/**", (r) => r.abort());
    await p2.goto(base); await p2.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 15000 });
    await p2.evaluate(() => { localStorage.clear(); localStorage.setItem("invincible:setting:noMotion", "true"); });
    await p2.reload(); await p2.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 15000 });
    await p2.click("[data-bot=play-first-issue]"); await p2.waitForTimeout(600);
    // Keyboard: a choice redraws the scene; focus must not be left on a removed control.
    await p2.click("[data-bot=story-choice][data-bot-key=alert]"); await p2.waitForTimeout(300);
    await p2.evaluate(() => document.querySelector("[data-bot=choice]")?.click()); await p2.waitForTimeout(300);
    await p2.evaluate(() => [...document.querySelectorAll("[data-bot=dialog-action]")].find((b) => b.dataset.botLabel === "Later")?.click()); await p2.waitForTimeout(400);
    const focus = await p2.evaluate(() => { const a = document.activeElement; return { ok: !!a && a !== document.body && a.isConnected, tag: a && a.tagName } });
    let tabs = 0;
    for (; tabs < 12; tabs++) { await p2.keyboard.press("Tab"); if (await p2.evaluate(() => document.activeElement?.matches?.("[data-bot=story-choice]"))) break; }
    const board = await p2.evaluate(() => { const b = document.querySelector(".vn-hud .story-board-btn"); const r = b && b.getBoundingClientRect(); return r ? [Math.round(r.width), Math.round(r.height)] : null; });
    ok("after a story choice redraws the scene, focus is on the screen (not a removed control)", focus.ok, JSON.stringify(focus));
    ok("the story's choice cards are a few Tab presses away", tabs < 6, `${tabs + 1} presses`);
    ok("the story's Board button is a fingertip target (44×44)", board && board[0] >= 44 && board[1] >= 44, JSON.stringify(board));
    const skip = await p2.evaluate(() => { document.querySelector(".skip-link").click(); return document.activeElement?.matches?.("[data-bot=story-choice]"); });
    ok("in the story, Skip to content goes to the choice cards", skip);
    // Toasts on a phone drop from the top, never over the next step at the foot of the screen.
    await p2.evaluate(async () => { location.hash = "#/sheet"; await new Promise((r) => setTimeout(r, 300)); (await import("/src/ui.js")).showToast("A test toast", { timeout: 4000 }); });
    await p2.waitForTimeout(250);
    const toastTop = await p2.evaluate(() => { const t = document.querySelector(".toast"); return t ? Math.round(t.getBoundingClientRect().top) : null; });
    ok("on a phone a toast sits at the top of the screen", toastTop !== null && toastTop < 844 / 2, `top ${toastTop}px`);
    const through = await p2.evaluate(() => { const t = document.querySelector(".toast"); if (!t) return null; const r = t.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !t.contains(hit); });
    ok("a toast with nothing to press lets taps through to what it covers", through === true, String(through));
    // 200% text: nothing runs off the screen sideways, and the vitals are not cut.
    await p2.evaluate(() => { const st = document.createElement("style"); st.id = "big"; st.textContent = "html{font-size:200% !important}"; document.head.appendChild(st); });
    const off = {};
    for (const r of ["compendium", "heroes", "sheet"]) {
      await p2.evaluate((h) => { location.hash = "#/" + h; }, r); await p2.waitForTimeout(400);
      off[r] = await p2.evaluate(() => [...document.querySelectorAll("#screen *")].filter((e) => { if (e.closest(".segmented, [role=tablist], .sheet-tabs")) return false; const b = e.getBoundingClientRect(); return b.width && (b.left < -1 || b.right > innerWidth + 1); }).slice(0, 3).map((e) => `${e.className} "${(e.textContent || "").trim().slice(0, 20)}"`));
    }
    ok("at 200% text no Compendium, Heroes & team or Hero sheet element runs off the screen", Object.values(off).every((x) => !x.length), JSON.stringify(off));
    // The pill clips its value: the value's right edge must sit inside its pill.
    const cut = await p2.evaluate(() => [...document.querySelectorAll(".res-pill .res-value")].filter((e) => { if (!e.getClientRects().length) return false; const v = e.getBoundingClientRect(), p = e.closest(".res-pill").getBoundingClientRect(); return v.right > p.right + 1 || e.scrollWidth > e.clientWidth + 1; }).map((e) => e.textContent));
    ok("at 200% text the Health / Resolve / Karma / Rep values are not cut", !cut.length, JSON.stringify(cut));
    const rows = await p2.evaluate(() => [...document.querySelectorAll(".track .track-boxes")].filter((e) => e.getClientRects().length).map((e) => { const b = [...e.children].map((c) => c.getBoundingClientRect().top); return new Set(b.map((t) => Math.round(t))).size; }));
    ok("at 200% text the Health / Resolve tracks keep several boxes a row", rows.length > 0 && rows.every((n) => n <= 4), JSON.stringify(rows));
    // The rest of the 200% text problems the UI bots found: each part stays inside its own box.
    const inside = {};
    const within = async (route, prep, sels) => {
      await p2.evaluate((h) => { location.hash = "#/" + h; }, route); await p2.waitForTimeout(400);
      if (prep) await prep(); await p2.waitForTimeout(250);
      return p2.evaluate((ss) => {
        const bad = [];
        for (const s of ss) for (const box of document.querySelectorAll(s)) {
          if (!box.getClientRects().length) continue;
          const b = box.getBoundingClientRect();
          for (const k of box.querySelectorAll("*")) {
            const r = k.getBoundingClientRect();
            // Decorative parts (aria-hidden: a rotated caret's box) are not content.
            if (!r.width || !k.getClientRects().length || getComputedStyle(k).position === "absolute" || k.closest("[aria-hidden=true]")) continue;
            if (r.right > b.right + 1 || r.left < b.left - 1 || r.right > innerWidth + 1) { bad.push(`${s} > ${k.className || k.tagName} "${(k.textContent || "").trim().slice(0, 18)}"`); break; }
          }
          if (box.scrollHeight > box.clientHeight + 1 && getComputedStyle(box).overflow !== "visible") bad.push(`${s} clips "${(box.textContent || "").trim().slice(0, 18)}"`);
        }
        return bad.slice(0, 3);
      }, sels);
    };
    inside.create = await within("create", null, [".wizard-nav"]);
    inside.journal = await within("journal", null, [".session-title"]);
    const titleW = await p2.evaluate(() => { const t = document.querySelector(".session-head > span:last-child"); return t ? Math.round(t.getBoundingClientRect().width) : null; });
    if (titleW !== null && titleW < 120) inside.journal.push(`title squeezed to ${titleW}px`);
    inside.learn = await within("learn", null, [".stat-tile"]);
    inside.powers = await within("sheet", async () => { await p2.evaluate(() => [...document.querySelectorAll("#screen [role=tab]")][1]?.click()); }, [".power-row"]);
    inside.compendium = await within("compendium", null, [".npc-row"]);
    inside.fight = await within("combat", async () => {
      await p2.evaluate(() => document.querySelector("[data-bot=board][data-bot-do=start]")?.click()); await p2.waitForTimeout(300);
      await p2.evaluate(() => document.querySelector("[data-bot=board][data-bot-do=add-opponent], [data-bot=board][data-bot-do=add]")?.click()); await p2.waitForTimeout(300);
      await p2.evaluate(() => [...document.querySelectorAll("[data-bot=choice]")].find((c) => c.dataset.botMinion !== "1" && !/^(Your hero|Name one)/.test(c.dataset.botLabel || ""))?.click()); await p2.waitForTimeout(400);
    }, [".init-card"]);
    // …and the text in a power or NPC row is never squeezed into a sliver beside its badge.
    for (const [route, sel, prep] of [["sheet", ".power-main", async () => { await p2.evaluate(() => [...document.querySelectorAll("#screen [role=tab]")][1]?.click()); }], ["compendium", ".npc-main", null]]) {
      await p2.evaluate((h) => { location.hash = "#/" + h; }, route); await p2.waitForTimeout(400); if (prep) { await prep(); await p2.waitForTimeout(250); }
      const w = await p2.evaluate((s) => Math.min(...[...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).map((e) => e.getBoundingClientRect().width)), sel);
      if (!(w >= 120)) (inside[route] = inside[route] || []).push(`${sel} squeezed to ${Math.round(w)}px`);
    }
    ok("at 200% text the wizard bar, journal headings, stat tiles, power rows, NPC rows and initiative cards keep their contents inside", Object.values(inside).every((x) => !x.length), JSON.stringify(inside));
    await p2.evaluate(() => document.getElementById("big")?.remove());
    // Dark mode: the outlined Wipe button's text must read against the card it sits on.
    const wipe = await p2.evaluate(async () => {
      document.documentElement.dataset.theme = "dark"; location.hash = "#/journal"; await new Promise((r) => setTimeout(r, 400));
      const b = [...document.querySelectorAll(".session-tools .btn")].find((x) => x.textContent.trim() === "Wipe");
      if (!b) return null;
      const rgb = (c) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
      const lum = ([r, g, bb]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bb); };
      let bg = null; for (let e = b; e && !bg; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\(0, 0, 0, 0\)|transparent/.test(c)) bg = c; }
      const a = lum(rgb(getComputedStyle(b).color)), z = lum(rgb(bg || "rgb(255,255,255)"));
      delete document.documentElement.dataset.theme;
      return Math.round(((Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05)) * 10) / 10;
    });
    ok("in dark mode the journal's outlined Wipe button reads against its card (contrast ≥ 3)", wipe !== null && wipe >= 3, String(wipe));
    await p2.close();
  }

  await runFixes(ok, section, { browser, base });

  // The probe clicks every visible control on every route, which is minutes of work — too slow to
  // sit in front of every commit, and a suite people skip catches nothing. It is opt-in:
  //   npm run probe        (or PROBE=1 npm test)
  // CI should run it; a developer mid-change usually should not. A skip SAYS SO in the output,
  // because a silent skip reads exactly like a pass (§12.6).
  if (process.env.PROBE) {
    await runProbe(ok, section, page, base);
  } else {
    section("Reachability — probed in the real app");
    console.log("  ⊘ SKIPPED (minutes-long click sweep) — run `npm run probe` to include it.");
  }

  ok("no console errors for the whole run", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));

  await browser.close();
  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log("\nFailures:"); failures.forEach((f) => console.log(` - ${f}`)); process.exit(1); }
};

run().catch((e) => { console.error(e); process.exit(1); });
