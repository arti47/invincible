/* Invincible table play — one device passed round a table: a GM bot and 1–4 hero players.
   Taps and reads on the app's data-bot tags only (never the app's own code). The GM sets the app
   up, runs the board and the adversaries; each player makes a hero, takes their own turns, and
   runs their own hero's scene and session bundles (the app's bundles act on the active hero). */
const F = require("./flows");
const { PUSH_LABEL } = F;
const R = require("./referee");

const wait = F.wait;
const go = async (ctx, route) => { await ctx.page.evaluate((r) => { location.hash = r; }, route); await wait(ctx, 250); };
const gm = (ctx) => ctx.bots.find((b) => b.role === "gm");
const players = (ctx) => ctx.bots.filter((b) => b.role === "player");

/** Answer dialogs; choosers for an attack's target pick the other side (armoured, mostly). */
function attackChooser(attackerSide) {
  return (ctx, choices) => {
    if (choices.some((c) => c.side)) {
      const foes = choices.filter((c) => c.side && (attackerSide === "adversary" ? c.side !== "adversary" : c.side === "adversary"));
      const pool = foes.length ? foes : choices;
      const armoured = pool.filter((c) => Number(c.armor) > 0);
      const from = armoured.length && ctx.rng.next() < 0.7 ? armoured : pool;
      return from[Math.floor(ctx.rng.next() * from.length)];
    }
    // Attack kind: mostly slugfest and shooting (blockable / dodgeable), so the opposed rule is played.
    const kinds = choices.filter((c) => /^(Slugfest|Shooting)$/.test(c.label));
    if (kinds.length && ctx.rng.next() < 0.8) return kinds[Math.floor(ctx.rng.next() * kinds.length)];
    // A declared defence: usually yes.
    const def = choices.find((c) => /^They (block|dodge)$/.test(c.label));
    if (def && ctx.rng.next() < 0.75) return def;
    return null;
  };
}

/** Make the bot's own hero the active one (Heroes & team → their row). */
async function seat(ctx, p) {
  const hud = await ctx.screen.read("hero-hud");
  if (hud && hud.id === p.mem.heroId) return true;
  await go(ctx, "#/heroes");
  if (!(await ctx.need(p, "hero-pick", { where: { id: p.mem.heroId } }, "Heroes:"))) return false;
  await wait(ctx, 250);
  const now = await ctx.screen.read("hero-hud");
  if (!now || now.id !== p.mem.heroId) { await ctx.find("stall", `Picking ${p.mem.heroName} did not make them the active hero`, "", p); return false; }
  return true;
}

/** A lifecycle bundle for this player's hero, from Home's Scene & session card. */
async function bundle(ctx, p, kind) {
  if (!(await seat(ctx, p))) return null;
  await go(ctx, "#/home");
  const before = await ctx.screen.read("hero-hud");
  if (!(await ctx.need(p, "lifecycle", { where: { kind } }, "Home:"))) return null;
  await wait(ctx, 150);
  return before;
}

/** End action scene → Health + STRENGTH (capped); End social scene → Resolve + PRESENCE (capped). */
async function checkRecovery(ctx, p, kind, before) {
  await wait(ctx, 200);
  const after = await ctx.screen.read("hero-hud");
  if (!before || !after || after.id !== before.id) return;
  if (kind === "action") await ctx.verify(p, "recovery", R.recovery({ what: "Health", attr: "STRENGTH", rating: before.strength, before: before.health, max: before.healthmax, after: after.health, who: before.hero }));
  if (kind === "social") await ctx.verify(p, "recovery", R.recovery({ what: "Resolve", attr: "PRESENCE", rating: before.presence, before: before.resolve, max: before.resolvemax, after: after.resolve, who: before.hero }));
}

async function setup(ctx) {
  const g = gm(ctx);
  await ctx.act(g, "sets the app up for the table (Crisis Mode off, GM screen on)", async (c) => {
    await go(c, "#/settings");
    await c.screen.waitFor("setting", null, 3000);
    for (const [key, want] of [["soloMode", false], ["gmScreen", true]]) {
      const s = await c.screen.read("setting", { key });
      if (!s) { await c.find("stall", `Settings shows no ${key} switch`, "", g); continue; }
      if (!!s.checked !== want) { await c.need(g, "setting", { where: { key } }, "Settings:"); await wait(c, 150); await c.screen.closeDialogs(2); }
    }
  });
  ctx.mem.stats.heroes = [];
  for (const p of players(ctx)) {
    await ctx.act(p, "makes a hero (Build one for me)", async (c) => {
      await go(c, "#/create");
      if (!(await c.screen.waitFor("wizard-quick", null, 3000))) { await c.find("stall", "The creation wizard offers no quick build", "", p); return; }
      await c.need(p, "wizard-quick", null, "Wizard:");
      await wait(c, 150);
      await F.resolve(c, p);
      if (!(await c.need(p, "wizard-create", null, "Wizard:"))) return;
      await wait(c, 200);
      if (await c.screen.has("dialog-action", { label: "Save anyway" })) {
        await c.find("rules", "The quick build rolled an illegal hero (Create hero asked to save anyway)", "", p);
      }
      await F.resolve(c, p);
      await wait(c, 250);
      const h = await c.screen.read("hero-hud");
      if (!h) { await c.find("stall", "After Create hero there is no active hero", "", p); return; }
      p.mem.heroId = h.id; p.mem.heroName = h.hero; p.mem.madeBy = "quick build";
      ctx.mem.stats.heroes.push(h.hero);
    });
  }
}

async function playSession(ctx, si) {
  const g = gm(ctx), ps = players(ctx);
  ctx.mem.stats.sessions = (ctx.mem.stats.sessions || 0) + 1;

  // The GM rolls the evening's trouble on the GM screen.
  await ctx.act(g, "rolls tonight's threat on the GM screen", async (c) => {
    await go(c, "#/gm");
    const threats = await c.screen.all("gm-threat");
    if (!threats.length) { await c.find("stall", "The GM screen offers no threat generator", "", g); return; }
    await c.screen.tap("gm-threat", { index: Math.floor(c.rng.next() * threats.length) });
    await wait(c, 150);
    await F.resolve(c, g);
  });

  // Every player opens the session for their hero.
  for (const p of ps) {
    await ctx.act(p, "starts the session", async (c) => {
      if (!(await bundle(c, p, "start"))) return;
      await F.resolve(c, p);
    });
  }

  await fight(ctx, si);

  // A social scene: each hero's player ends it for their hero.
  for (const p of ps) {
    await ctx.act(p, "plays a social scene", async (c) => {
      // In the scene the hero tries something: the Roll button, an attribute from the guide.
      if (!(await seat(c, p))) return;
      await go(c, "#/home");
      if (await c.need(p, "roll-fab", null, "Roll button:")) {
        await wait(c, 150);
        await F.resolve(c, p, { pushChance: 0.8, attr: "lowest" });
      }
      const before = await bundle(c, p, "social");
      if (!before) return;
      await F.resolve(c, p);
      await checkRecovery(c, p, "social", before);
    });
  }

  // End of session: the karma questions, per hero.
  for (const p of ps) {
    await ctx.act(p, "ends the session and answers the karma questions", async (c) => {
      const before = await bundle(c, p, "session");
      if (!before) return;
      if (!(await c.screen.waitFor("karma-q", null, 2000))) { await c.find("stall", "End session showed no karma questions", "", p); await F.resolve(c, p); return; }
      for (const q of await c.screen.all("karma-q")) {
        const want = q.kind === "earn" ? c.rng.next() < 0.45 : q.kind === "bad" ? c.rng.next() < 0.12 : c.rng.next() < 0.1;
        if (!!q.checked !== want) await c.screen.tap("karma-q", { where: { key: q.key } });
      }
      const qs = await c.screen.all("karma-q");
      await c.need(p, "dialog-action", { where: { label: "Apply" } }, "End session:");
      await wait(c, 250);
      await F.resolve(c, p);
      const after = await c.screen.read("hero-hud");
      if (after && after.id === before.id) await c.verify(p, "karma-net", R.karmaNet(qs, Number(before.karma), Number(after.karma), before.hero));
    });
  }
}

/** The action scene: the GM starts it and sets the board, the heroes join, turns in card order. */
async function fight(ctx, si) {
  const g = gm(ctx), ps = players(ctx);
  const owner = (cb) => (cb.side === "hero" ? ps.find((p) => p.mem.heroId === cb.ref) || g : g);

  await ctx.act(g, "starts the action scene", async (c) => {
    if (!(await bundle(c, ps[0], "start-action"))) {
      // A scene left running from before: go to it.
      await go(c, "#/combat");
    }
    await wait(c, 200);
    if (!(await c.screen.has("combatant"))) await c.find("stall", "Start action scene opened a board with nobody on it", "", g);
  });
  for (const p of ps.slice(1)) {
    await ctx.act(p, "joins the fight", async (c) => {
      if (!(await seat(c, p))) return;
      await go(c, "#/combat");
      if (!(await c.need(p, "board", { where: { do: "add" } }, "Board:"))) return;
      await wait(c, 120);
      if (!(await c.need(p, "choice", { where: { label: "Your hero" } }, "Add a combatant:"))) { await c.screen.closeDialogs(2); return; }
      await wait(c, 200);
    });
  }
  const foes = 1 + Math.floor(ctx.rng.next() * Math.min(3, ps.length + 1));
  for (let i = 0; i < foes; i++) {
    await ctx.act(g, "puts an opponent on the board", async (c) => {
      await go(c, "#/combat");
      const btn = (await c.screen.has("board", { do: "add-opponent" })) ? "add-opponent" : "add";
      if (!(await c.need(g, "board", { where: { do: btn } }, "Board:"))) return;
      await wait(c, 120);
      const all = (await c.screen.all("choice")).filter((x) => !/^(Your hero|Name one myself)/.test(x.label));
      const armoured = all.filter((x) => Number(x.armor) > 0);
      const minions = all.filter((x) => x.minion === "1");
      const r = c.rng.next();
      // The first opponent of a scene is often a minion group, so the minion rule is played.
      const from = i === 0 && r < 0.5 && minions.length ? minions : r < 0.7 && armoured.length ? armoured : all;
      const pick = from[Math.floor(c.rng.next() * from.length)];
      c.log(g, `adds ${pick.label}`);
      await c.screen.tap("choice", { index: pick._i });
      await wait(c, 150);
      if (await c.screen.has("prompt-input")) {   // How many minions in the group?
        await c.screen.type("prompt-input", String(3 + Math.floor(c.rng.next() * 4)));
        await c.need(g, "dialog-action", { where: { label: "OK" } }, "Minions:");
        await wait(c, 150);
      }
      await F.resolve(c, g);
    });
  }

  // Turns. The GM draws each round; whoever owns the card that is up acts.
  let acts = 0;
  const maxActs = 10 + 4 * ps.length;
  for (let n = 0; n < maxActs + 8; n++) {
    await go(ctx, "#/combat");
    const cards = await ctx.screen.all("combatant");
    if (!cards.length) { await ctx.find("stall", "The board shows no combatants mid-fight", "", g); break; }
    await ctx.verify(null, "initiative", R.initiative(cards));
    const alive = (side) => cards.some((x) => (side === "hero" ? x.side !== "adversary" : x.side === "adversary") && Number(x.health) > 0);
    if (!alive("hero") || !alive("adversary") || acts >= maxActs) break;
    const up = cards.find((x) => x.up === "1");
    if (!up) {
      await ctx.act(g, `draws round ${Number(cards[0].round) + 1}`, async (c) => { await c.need(g, "board", { where: { do: "next-round" } }, "Board:"); await wait(c, 150); });
      continue;
    }
    const who = owner(up);
    acts++;
    await ctx.act(who, `${up.name} (card #${up.card}) takes a turn`, async (c) => {
      if (up.blocked === "1") {
        // Stunned, trapped …: the turn is spent; mark it so.
        c.log(who, `${up.name} cannot attack — marks the turn spent`);
        await c.need(who, "combatant-acted", { where: { id: up.id } }, "Board:");
        return;
      }
      if (!(await c.need(who, "combatant-attack", { where: { id: up.id } }, "Board:"))) return;
      await wait(c, 120);
      await F.resolve(c, who, { pushChance: 0.3, choose: attackChooser(up.side), onDialog: refereeAttack });
      await wait(c, 200);
      await refereeBoard(c, who);
    });
  }
  // The GM's hazard: an explosion catches a hero (Ch.4 hazards) — damage typed onto the card, so a
  // hero ends the scene hurt and recovery (Health + STRENGTH) is played below the cap.
  await ctx.act(g, "sets off a hazard — an explosion catches a hero", async (c) => {
    await go(c, "#/combat");
    const heroes = (await c.screen.all("combatant")).filter((x) => x.side === "hero" && Number(x.health) > 0);
    if (!heroes.length) return;
    const h = heroes[Math.floor(c.rng.next() * heroes.length)];
    const amount = Math.ceil(Number(h.max) / 2) + Number(h.armor || 0);
    c.log(g, `${amount} damage to ${h.name}`);
    if (!(await c.need(g, "combatant-damage", { where: { id: h.id } }, "Board:"))) return;
    await wait(c, 120);
    if (!(await c.screen.has("prompt-input"))) { await c.find("stall", "Damage did not ask how much", "", g); return; }
    await c.screen.type("prompt-input", String(amount));
    await c.need(g, "dialog-action", { where: { label: "OK" } }, "Damage:");
    await wait(c, 200);
    await F.resolve(c, g);
    const after = (await c.screen.all("combatant")).find((x) => x.id === h.id);
    if (after) await c.verify(g, "damage-armor", R.damage({ target: h.name, before: h.health, amount, armor: h.armor, healthafter: after.health }));
  });

  // End the scene: the bundle runs for the active hero; every other hero's player runs theirs.
  let first = null;
  await ctx.act(g, "ends the action scene", async (c) => {
    await go(c, "#/combat");
    const hud = await c.screen.read("hero-hud");
    if (!(await c.need(g, "board", { where: { do: "end" } }, "Board:"))) return;
    await wait(c, 150);
    if (!(await c.screen.has("dialog-action", { label: "Apply" }))) { await c.find("stall", "End scene did not offer the end-of-scene bundle", "", g); return; }
    await c.need(g, "dialog-action", { where: { label: "Apply" } }, "End scene:");
    await wait(c, 150);
    await F.resolve(c, g);
    first = hud && hud.id;
    const p = ps.find((x) => x.mem.heroId === first);
    await checkRecovery(c, p || g, "action", hud);
  });
  for (const p of ps.filter((x) => x.mem.heroId !== first)) {
    await ctx.act(p, "ends the action scene for their hero", async (c) => {
      const before = await bundle(c, p, "action");
      if (!before) return;
      await F.resolve(c, p);
      await checkRecovery(c, p, "action", before);
    });
  }
}

/** Opposed roll inside the attack result: each defender 6 cancels an attacker 6. */
async function refereeAttack(ctx, bot) {
  const seen = (bot.mem.atk = bot.mem.atk || new Set());
  for (const a of await ctx.screen.all("attack-roll")) {
    const k = JSON.stringify(a);
    if (seen.has(k)) continue;
    seen.add(k);
    await ctx.verify(bot, "d6-faces", R.diceFaces({ dice: a.dice, sixes: a.sixes }));
    if (a.defence) await ctx.verify(bot, "opposed", R.opposed(a));
  }
}

/** The last blow, read off the board: damage against Armor (and minions, one per point). */
async function refereeBoard(ctx, bot) {
  const d = await ctx.screen.read("board-damage");
  if (!d || ctx.mem.lastDamageSeq === d.seq) return;
  ctx.mem.lastDamageSeq = d.seq;
  await ctx.verify(bot, "damage-armor", R.damage(d));
  if (d.minion === "1") await ctx.verify(bot, "minions", R.damage(d));
}

async function invariants(ctx) {
  const h = await ctx.screen.read("hero-hud");
  if (!h) return [];
  const v = R.vitals(h);
  await ctx.verify(null, "vitals-bounds", v.filter((x) => /Health|Resolve/.test(x.message)));
  await ctx.verify(null, "karma-floor", v.filter((x) => /Karma/.test(x.message)));
  if (R.num(h.resolve) === 0) await ctx.verify(null, "stressed-out", (await ctx.screen.has("dialog-action", { label: PUSH_LABEL })) ? [{ type: "rules", message: "Stressed out (0 Resolve) but a push is offered" }] : []);
  return [];
}

module.exports = { setup, playSession, invariants };
