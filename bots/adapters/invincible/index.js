/* Invincible Player adapter for play-bots — solo Crisis Mode through the story screen.
   The play bots come from arti47/play-bots (engine changes go there, never here); only this folder
   lives in this repo. Port decisions (owner, 2026-12-01): solo Crisis Mode only; the referee checks
   the core dice and the Crisis Mode timers, everything else in the inventory is manual or a gap.

   Tags the app carries (invisible data-bot attributes; changing them breaks the bots):
     play-first-issue · play-issue                     Home: start / continue an issue
     story-choice[key,primary] · menu · menu-item[label] · balloon · story-text · write-it · next-issue
     hero-vitals[health,healthmax,resolve,resolvemax,karma,level,step,fighting,timers,<six attributes>]
     scene[kind, reading=damage: target,before,amount,armor,healthafter,minion,hero] · beat[kind]
     dialog-action[label,primary] · dialog-close · choice[label] · prompt-input
     attr-pick[attr,pool] · attr-roll[attr]
     roll-result[attr,base,mods,pool,dice,sixes,ones,pushes,stress,outcome,stunts,predice,passive,defending]
     event-check[value,levelbefore,levelafter,events,opportunity]
     timer-roll[from,to,dice,faces,sixes,pace,mode,fired,levelbefore,levelafter]
     objective-roll[from,to,dice,faces,sixes,ones,level]                                          */
const F = require("./flows");
const { PUSH_LABEL } = F;
const R = require("./referee");

const T = require("./table");
const RB = require("./rulebook");
const UI = require("./ui");
const UX = require("./ux");
const UN = require("./understand");
const WT = require("./walkthrough");
const { Driver: WTDriver } = require("./walkthrough-driver");

// New modes go at the end (seeds derive from the index). Table modes: one device passed round a
// table — a GM bot plus 1–4 heroes (owner, 2026-12-01: table play on one device; Firebase
// phone-each play is not driven, FIREBASE_ENABLED is off).
// "walkthrough" (owner, 2026-12-01): one scripted solo campaign that uses every solo-reachable
// function and rule at least once and records each step for the published walkthrough
// (walkthrough.js). Not in the quick gate — it is long; `npm run walkthrough` runs it on its own.
const MODES = ["solo", "table-1", "p2-gm", "p3-gm", "p4-gm", "walkthrough"];
const HEROES = { "table-1": 1, "p2-gm": 2, "p3-gm": 3, "p4-gm": 4 };
const isTable = (m) => m in HEROES;

module.exports = {
  name: "Invincible Player",
  appRoot: ".",
  entry: "/index.html",
  viewport: { width: 390, height: 844 },
  blockRoutes: ["**/firebasejs/**", "**/gstatic.com/**"],
  modes: MODES,
  quickModes: MODES.filter((m) => m !== "walkthrough"),
  quick: { sessions: 1, beats: 40 },
  full: { sessions: 3, beats: 60 },
  modeLabel: (m) => ({ solo: "Solo · Crisis Mode (story screen)", "table-1": "Table · one hero + GM, one device",
    "p2-gm": "Table · 2 heroes + GM, one device", "p3-gm": "Table · 3 heroes + GM, one device", "p4-gm": "Table · 4 heroes + GM, one device", walkthrough: "Solo walkthrough · every solo rule once" }[m] || m),
  seats: (m) => (isTable(m)
    ? [{ role: "gm", seat: 0 }, ...Array.from({ length: HEROES[m] }, (_, i) => ({ role: "player", seat: i + 1 }))]
    : [{ role: "player", seat: 1 }]),
  network: () => null,

  // A fresh device: no service worker cache surprises, motion off so captions don't type.
  initScript() {
    return `(() => { try { if (localStorage.getItem("bots.init")) return; localStorage.setItem("bots.init", "1");
      localStorage.setItem("invincible:setting:noMotion", "true"); } catch (_) {} })();`;
  },

  /* The rules inventory — every rule the rulebook defines that touches solo play, written from the
     book as recorded in CLAUDE.md §3 (cites are chapter + §). */
  rules: [
    // Ch.4 dice (§3.1)
    { id: "pool-size", rule: "Pool = the attribute score, ± dice modifiers; never below 1 die", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "d6-faces", rule: "Pools are D6; one die per pool point", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "success-one-six", rule: "One 6 is a success; no 6s is a failure", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "stunts", rule: "Each 6 beyond the first buys a stunt", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "push", rule: "Push re-rolls dice showing neither 6 nor 1; all dice count; each 1 showing costs 1 stress", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "push-legal", rule: "No push at 0 Resolve, on a passive roll, or as the defender", cite: "Ch.4 · §3.1", status: "checked" },
    { id: "double-push", rule: "A roll is pushed once; Compelling/Coordinated/Cunning/Formidable/Insightful/Mighty allow a second push on their attribute", cite: "Ch.4 · Ch.3 · §3.1", status: "checked" },
    { id: "help", rule: "Up to 3 helpers, +1 die each (Supportive +2)", cite: "Ch.4 · §3.1", status: "gap", why: "Solo play rarely has a helper; not driven yet" },
    { id: "opposed", rule: "Opposed: each defender 6 cancels an attacker 6; ties fail; a block with more 6s counterattacks", cite: "Ch.4 · §3.2", status: "checked" },
    // Ch.4 harm (§3.5, §3.10, §3.11)
    { id: "damage-armor", rule: "Armor subtracts from each damage instance; Health stops at 0", cite: "Ch.4 · §3.10", status: "checked" },
    { id: "vitals-bounds", rule: "Health and Resolve stay between 0 and their maxima", cite: "Ch.2 · §3.5", status: "checked" },
    { id: "derived-maxima", rule: "Health = ceil((FTG+AGL+STR)/2) (+2 per Durable); Resolve likewise from the mental three", cite: "Ch.2 · §3.5", status: "checked" },
    { id: "attr-range", rule: "Attributes run 1 to the rank's starting maximum (Teen 6 · Street 8 · Global 10 · Cosmic 12)", cite: "Ch.2 · §3.4", status: "checked" },
    { id: "creation-budget", rule: "Attribute points are spent exactly: rank points (20/26/32/38), +2 solo, ±2 per power slot traded, +1 per drawback, −1 per extra talent or power source", cite: "Ch.2 · Ch.9 · §3.4, §3.20", status: "checked" },
    { id: "creation-limits", rule: "At creation: at least 1 power, at most 2 drawbacks, no Monstrous power, Massive only at Cosmic Champion", cite: "Ch.2 · Ch.3 · §3.7", status: "checked" },
    { id: "slugfest-damage", rule: "Slugfest damage = ceil(STR/2); STRIKE / EMANATION / SIZE ALTERATION never combine", cite: "Ch.2 · §3.5", status: "gap", why: "Attack damage source not tagged yet" },
    { id: "crit-roll", rule: "Broken: D6 + excess damage on the crit table; +1 per existing crit", cite: "Ch.4 · §3.9–3.10", status: "gap", why: "Crit roll readings not tagged yet" },
    { id: "rally", rule: "Rally (crit ≤ 8): PRESENCE roll, 1 Health per 6", cite: "Ch.4 · §3.10", status: "gap", why: "Not driven by the bots yet" },
    { id: "recovery", rule: "After an action scene recover Health = STRENGTH; a social scene recovers Resolve = PRESENCE (capped)", cite: "Ch.4 · §3.11", status: "checked" },
    { id: "stressed-out", rule: "At 0 Resolve you act normally but cannot push", cite: "§3.3", status: "checked" },
    // Combat (§3.17)
    { id: "initiative", rule: "Initiative cards 1–10 each round, one each; lowest unacted acts first", cite: "Ch.4 · §3.17", status: "checked" },
    { id: "actions", rule: "One full + one quick action, or two quick", cite: "Ch.4 · §3.17", status: "manual", why: "Narrative pacing — the story offers one move per turn" },
    { id: "minions", rule: "Minion group Health = number of minions; 1 damage = 1 down; no crits", cite: "Ch.4 · §3.17", status: "checked" },
    { id: "huge", rule: "Huge creatures are immune to some stunts and cannot be grappled", cite: "Ch.4 · §3.17", status: "gap", why: "Not driven" },
    // Ch.9 Crisis Mode (§3.20)
    { id: "event-check", rule: "Event check 2D6: 2 → two events, +2 · 3–4 → one event, +1 · 5–10 nothing · 11–12 opportunity", cite: "Ch.9 · §3.20", status: "checked" },
    { id: "crisis-timer", rule: "Crisis timer: threat dice by proximity (± movement mode, +1 lengthy); each 6 a step closer; Now fires it and raises the crisis level by 1", cite: "Ch.9 · §3.20", status: "checked" },
    { id: "objective-timer", rule: "Objective: progress dice by status (−1 medium, −2 high); 1s cancel 6s; net positive advances, net negative pushes one step back", cite: "Ch.9 · §3.20", status: "checked" },
    { id: "crisis-level-range", rule: "The crisis level runs 0–10 (low 0–3, medium 4–7, high 8–10)", cite: "Ch.9 · §3.20", status: "checked" },
    { id: "ally-timer", rule: "Ally timer: each 6 a success (2 damage in a fight); each 1 drops a step", cite: "Ch.9 · §3.20", status: "gap", why: "Ally readings not tagged yet" },
    { id: "encounter-timer", rule: "Encounter timer and reveal: highest die → behaviour, 6s → threat", cite: "Ch.9 · §3.20", status: "gap", why: "Encounter readings not tagged yet" },
    { id: "crisis-event-band", rule: "Crisis event detail band: 2D6 + crisis level (2–10 / 11–15 / 16+)", cite: "Ch.9 · §3.3", status: "gap", why: "Band roll not tagged yet" },
    { id: "binary-engine", rule: "Binary Response Engine D6: 1 strong no … 6 strong yes", cite: "Ch.9 · §3.20", status: "gap", why: "Oracle answer not tagged yet" },
    { id: "objective-karma", rule: "Reached objectives pay their karma (6/4/2/1 by starting distance)", cite: "Ch.9 · §3.20", status: "gap", why: "Karma before/after Head home not compared yet" },
    { id: "karma-floor", rule: "Karma never goes below 0", cite: "Ch.2 · §3.3", status: "checked" },
    { id: "karma-net", rule: "End of session: +1 per karma question answered yes (overcoming the flaw 2), −1 per bad-karma yes; floor 0", cite: "Ch.2 · §3.3", status: "checked" },
    { id: "solo-recovery", rule: "A broken solo hero acts at −1 die and may rally on a memory", cite: "Ch.9 · §3.20", status: "gap", why: "Not driven" },
    { id: "fiction", rule: "Narrate what the dice mean", cite: "Ch.1", status: "manual", why: "Story judgement — the AI player reads it, not the referee" },
  ],

  // Planted bugs: each must be caught by its rule's check (npx play-bots mutate).
  mutants: [
    { id: "pool-plus-one", rule: "pool-size", file: "src/roller.js", find: "return { pool: Math.max(1, total), base, mods, clamped: total < 1 };", replace: "return { pool: Math.max(1, total + 1), base, mods, clamped: total < 1 };" },
    { id: "push-rerolls-ones", rule: "push", file: "src/roller.js", find: "const kept = roll.dice.filter((v) => v === SUCCESS || v === BANE);", replace: "const kept = roll.dice.filter((v) => v === SUCCESS);" },
    { id: "event-one-no-rise", rule: "event-check", file: "src/solo.js", find: "state.crisisLevel = clamp(state.crisisLevel + 1, 0, 10);\n    const one = rollCrisisEvent(state);", replace: "const one = rollCrisisEvent(state);" },
    { id: "timer-extra-step", rule: "crisis-timer", file: "src/solo.js", find: "const next = Math.min(ladder.length - 1, idx + sixes);", replace: "const next = Math.min(ladder.length - 1, idx + sixes + 1);" },
    { id: "timer-ignores-mode", rule: "crisis-timer", file: "src/solo.js", find: "const dice = Math.max(1, rung.dice + mode.crisis + pace);", replace: "const dice = Math.max(1, rung.dice + pace);" },
    { id: "objective-ones-ignored", rule: "objective-timer", file: "src/solo.js", find: "const net = sixes - ones;", replace: "const net = sixes;" },
    { id: "initiative-highest-first", rule: "initiative", file: "src/combat.js", find: "return combat.combatants.find((c) => !c.acted && c.health > 0", replace: "return [...combat.combatants].reverse().find((c) => !c.acted && c.health > 0" },
    { id: "initiative-card-reused", rule: "initiative", file: "src/combat.js", find: "const draw = () => (deck.length ? deck.pop() :", replace: "const draw = () => (deck.length ? deck[deck.length - 1] :" },
    { id: "block-no-cancel", rule: "opposed", file: "src/roller.js", find: "remainingSixes: Math.max(0, attackRoll.sixes - blockRoll.sixes),", replace: "remainingSixes: attackRoll.sixes," },
    { id: "rest-heals-extra", rule: "recovery", file: "src/combat.js", find: "ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + heal);", replace: "ch.state.health = Math.min(Derived.maxHealth(ch), ch.state.health + heal + 1);" },
    { id: "karma-ignores-bad", rule: "karma-net", file: "src/combat.js", find: "ch.state.karma = Math.max(D.KARMA.floor, ch.state.karma + gained - lost);", replace: "ch.state.karma = Math.max(D.KARMA.floor, ch.state.karma + gained);" },
    { id: "armor-ignored", rule: "damage-armor", file: "src/combat.js", find: "const after = Math.max(0, amount - (target.armor || 0));", replace: "const after = Math.max(0, amount);" },
  ],

  screenMap: { "dialog-close": { css: "[data-bot=dialog-close]" }, "rank-card": { css: ".rank-card" }, "sheet-tab": { css: "#screen [role=tab]" } },
  styleHints: { fighter: {}, caster: {}, cautious: {}, chaos: {} },

  // Cold start: the title screen's one Play button rolls a legal hero and opens Issue #1.
  async setup(ctx) {
    if (isTable(ctx.mode)) return T.setup(ctx);
    if (ctx.mode === "walkthrough") return;
    const p = ctx.bots[0];
    await ctx.act(p, "opens the app and presses Play", async (c) => {
      await c.screen.waitFor("play-first-issue", null, 4000);
      if (!(await c.need(p, "play-first-issue", null, "Title screen:"))) return;
      await F.wait(c, 400);
      if (!(await c.screen.waitFor("story-choice", null, 3000))) await c.find("stall", "Play did not open the story with a choice to make", "", p);
      const h = await c.screen.read("hero-vitals");
      ctx.mem.stats.hero = h ? h.hero : "?";
    });
  },

  async playSession(ctx, si) {
    if (isTable(ctx.mode)) return T.playSession(ctx, si);
    if (ctx.mode === "walkthrough") {
      // The whole scripted campaign once (it plays two issues itself); later sessions add nothing.
      if (si > 0) return;
      const p = ctx.bots[0];
      await ctx.act(p, "plays the solo walkthrough", async (c) => {
        const d = new WTDriver(c.page, { log: (t) => c.log(p, t) });
        await c.page.addInitScript(require("./walkthrough-driver").PAGE_HELPERS);
        await c.page.evaluate(require("./walkthrough-driver").PAGE_HELPERS);
        await WT.play(d);
        c.log(p, `walkthrough: ${d.steps.length} steps, ${d.covered.size} rules`);
      });
      return;
    }
    const p = ctx.bots[0];
    const style = ctx.style(p) || {};
    // Back into the story from Home (the second session onwards comes in this way).
    if (!(await ctx.screen.has("story-choice")) && !(await ctx.screen.has("next-issue"))) {
      await ctx.act(p, "continues the issue from Home", async (c) => {
        await c.page.evaluate(() => { location.hash = "#/home"; });
        await F.wait(c, 300);
        await c.need(p, "play-issue", null, "Home:");
        await F.wait(c, 300);
      });
    }
    if (await ctx.screen.has("next-issue")) await ctx.act(p, "turns to the next issue", (c) => c.need(p, "next-issue", null, "Splash:"));
    let fightActs = 0, fights = 0;
    // A small seeded agenda per session, so every checked rule is played every run; the rest of
    // each beat is the style's own choice.
    p.mem.pushedThisSession = false;
    const agenda = ["mode", ...ctx.rng.shuffle(["risky", "brawl", "objective", "scene", "scene", "risky", "brawl", "objective", "scene", "objective", "risky", "objective"])];
    for (let b = 0; b < ctx.opts.beats; b++) {
      await ctx.act(p, `beat ${b + 1}`, async (c) => {
        await F.resolve(c, p, { pushChance: style.pushChance ?? 0.35 });
        if (await c.screen.has("next-issue")) { await c.need(p, "next-issue", null, "Splash:"); return; }
        await F.wait(c, 250);   // the story redraws a tick after a result is answered
        const h = await c.screen.read("hero-vitals");
        // In a fight when the cards on offer are the fight's (the HUD can be a redraw behind).
        const keys = (await c.screen.all("story-choice")).map((x) => x.key);
        const decided = keys.length === 1 && keys[0] === "end-fight";
        if (keys.some((k) => ["attack", "next-round", "pass", "power"].includes(k)) || decided) {
          // A fight: take turns until it is decided (or has run long), then end the scene.
          if (fightActs === 0) fights++;
          fightActs++;
          const avoid = fightActs < 6 && !decided ? ["end-fight"] : [];
          const k = fightActs >= 8 ? await c.screen.tap("story-choice", { where: { key: "end-fight" } }) : await F.chooseStory(c, p, { avoid });
          if (!k) await c.find("stall", "A fight offered no move", "", p);
        } else {
          fightActs = 0;
          // Now and then: write a line, or say the objective moved (the "Something else…" moves).
          if (c.rng.next() < 0.15) await F.write(c, p);
          const todo = keys.includes("zone") && agenda.length && c.rng.next() < 0.85 ? agenda.shift() : null;
          if (todo === "mode") await F.moveMode(c, p);
          if (todo === "risky" || todo === "brawl") {
            if (!(await c.screen.has("story-choice", { key: todo }))) agenda.push(todo);
            else { c.log(p, `story: ${todo} (agenda)`); await c.screen.tap("story-choice", { where: { key: todo } }); }
          } else if ((todo === "objective" || todo === "scene" || (h && h.step === "4" && c.rng.next() < 0.15)) && (await F.menu(c, p, "Something else…", { optional: true }))) {
            await F.wait(c, 100);
            const want = todo === "scene" || (!todo && c.rng.next() < 0.4) ? "Time jumped, or the scene changed" : "I got closer to my goal, or lost ground";
            if (await c.screen.has("choice", { label: want })) await c.screen.tap("choice", { where: { label: want } });
          } else if (!(await F.chooseStory(c, p, { avoid: ["stop", "end-fight", ...(fights >= 2 ? ["brawl"] : [])] }))) {
            await c.find("stall", "The story offered no move", "", p);
          }
        }
        await F.wait(c, 150);
        await F.resolve(c, p, { pushChance: style.pushChance ?? 0.35 });
      });
    }
    // End the sitting: Head home if offered, else stop for tonight.
    await ctx.act(p, "ends the session", async (c) => {
      // Play on until the story offers an ending: a fight is ended, a social scene owed is played
      // (the menu has no "Stop for tonight" in a fight or while a social scene is due).
      let ended = false;
      for (let t = 0; t < 12 && !ended; t++) {
        await F.resolve(c, p);
        // The board drawer (opened for a timer or a movement mode) covers the story's cards.
        if (await c.screen.has("board-close")) { await c.screen.tap("board-close"); await F.wait(c, 150); }
        if (await c.screen.has("story-choice", { key: "end-fight" })) {
          await c.screen.tap("story-choice", { where: { key: "end-fight" } });
          await F.wait(c, 300);
          continue;
        }
        if (await c.screen.has("story-choice", { key: "home" })) { await c.need(p, "story-choice", { where: { key: "home" } }, "End:"); ended = true; }
        else if (await c.screen.has("story-choice", { key: "stop" })) { await c.need(p, "story-choice", { where: { key: "stop" } }, "End:"); ended = true; }
        else if (await F.menu(c, p, "Stop for tonight", { optional: true })) ended = true;
        // Wrapping up: no new fight, and not the encounter (it opens the board, not an ending).
        else if (!(await F.chooseStory(c, p, { avoid: ["encounter", "brawl"] }))) await F.wait(c, 300);   // a result beat still waiting: answer it next time round
        await F.wait(c, 200);
      }
      if (!ended) {
        const cards = (await c.screen.all("story-choice")).map((x) => x.key).join(", ");
        const step = await c.page.evaluate(() => { try { const s = JSON.parse(localStorage.getItem("invincible:solo") || "{}"); return JSON.stringify({ closed: s.closed, alert: !!s.alert, awaitingSocial: s.awaitingSocial, resolved: s.resolved, timers: (s.timers || []).length, crises: (s.crises || []).length, level: s.crisisLevel }); } catch (_) { return ""; } });
        const tags = await c.page.evaluate(() => location.hash + " " + [...new Set([...document.querySelectorAll("[data-bot]")].filter((e) => e.getClientRects().length).map((e) => e.dataset.bot))].join(",")
          + " · actions: " + [...document.querySelectorAll("[data-bot=dialog-action]")].map((e) => `${e.dataset.botLabel}${e.disabled ? "(disabled)" : ""}${e.getClientRects().length ? "" : "(hidden)"}`).join("|"));
        await c.find("stall", "No way to end the session after 12 moves", `cards: ${cards} · board: ${step} · on screen: ${tags}`, p); return;
      }
      await F.wait(c, 200);
      await F.resolve(c, p);
      await F.wait(c, 300);
      if (!(await c.screen.has("next-issue"))) await c.find("note", "Ending the session did not show the issue-end splash", "", p);
    });
  },

  async finish(ctx) {},

  // The story the bots wrote: the journal's beats (read from the page, shown or folded away).
  async story(ctx) {
    const beats = await ctx.page.$$eval("[data-bot=beat]", (els) => els.map((e) => ({ kind: e.dataset.botKind, text: (e.textContent || "").replace(/\s+/g, " ").trim() }))).catch(() => []);
    if (beats.length) return beats;
    return ctx.page.evaluate(() => {
      try { const j = JSON.parse(localStorage.getItem("invincible:journal") || "{}"); return (j.entries || []).slice(-80).map((e) => ({ kind: e.kind, text: e.text })); } catch (_) { return []; }
    });
  },

  async invariants(ctx) {
    const out = [];
    if (isTable(ctx.mode)) {
      const wide2 = await ctx.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth).catch(() => 0);
      if (wide2 > 2) out.push({ message: `The page scrolls sideways (${wide2}px)` });
      return out.concat(await T.invariants(ctx));
    }
    const wide = await ctx.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth).catch(() => 0);
    if (wide > 2) out.push({ message: `The page scrolls sideways (${wide}px)` });
    const h = await ctx.screen.read("hero-vitals");
    if (h) {
      const v = R.vitals(h);
      await ctx.verify(null, "vitals-bounds", v.filter((x) => /Health|Resolve/.test(x.message)));
      await ctx.verify(null, "crisis-level-range", v.filter((x) => /Crisis/.test(x.message)));
      await ctx.verify(null, "karma-floor", v.filter((x) => /Karma/.test(x.message)));
      if (R.num(h.resolve) === 0) await ctx.verify(null, "stressed-out", (await ctx.screen.has("dialog-action", { label: PUSH_LABEL })) ? [{ type: "rules", message: "Stressed out (0 Resolve) but a push is offered" }] : []);
    }
    const sc = await ctx.screen.read("scene", { reading: "damage" });
    if (sc && sc.minion === "1") await ctx.verify(null, "minions", R.damage(sc));
    return out;
  },

  // The AI player's driver (npx play-bots drive …).
  rulebook: RB.rulebook,
  ui: UI.ui,
  ux: UX.ux,
  understand: UN.understand,

  drive: {
    goRoute: "(r) => { location.hash = '#/' + r; }",
    route: "() => location.hash.replace(/^#\\/?/, '').split('/')[0] || 'home'",
    stateLines: `() => { const h = document.querySelector('[data-bot=hero-vitals]'); if (!h) return []; const d = h.dataset;
      return ['Hero: ' + d.botHero + ' · Health ' + d.botHealth + '/' + d.botHealthmax + ' · Resolve ' + d.botResolve + '/' + d.botResolvemax,
        'Crisis level ' + d.botLevel + ' · step ' + d.botStep + '/6 · timers ' + d.botTimers + (d.botFighting ? ' · FIGHTING' : ''),
        'Scene: ' + ((document.querySelector('[data-bot=scene]') || {}).textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160)]; }`,
    verbs: {
      journal: { help: "the story so far", run: async ({ page }) => page.evaluate(() => [...document.querySelectorAll("[data-bot=beat]")].map((e) => "· " + e.textContent.replace(/\s+/g, " ").trim()).join("\n") || "(empty)") },
    },
  },
};
