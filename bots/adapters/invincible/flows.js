/* Invincible flows — how a bot plays Crisis Mode through the story screen, by taps and reads on
   the app's data-bot tags only (never the app's own code). index.js strings these together. */
const R = require("./referee");
const PUSH_LABEL = "Push: try again (each 1 costs 1 Resolve)";

const wait = (ctx, ms = 120) => ctx.page.waitForTimeout(ms);

// What each style leans to on the story's choice cards (keys are data-bot-key values).
const LEANS = {
  fighter: ["brawl", "attack", "zone", "engage", "event"],
  caster: ["risky", "oracle", "power", "search", "event"],
  cautious: ["search", "oracle", "social", "pass", "zone"],
  chaos: [],
};
// Attribute order per style, for "Try something risky".
const ATTR_ORDER = {
  fighter: ["fighting", "strength", "agility"],
  caster: ["reason", "presence", "intuition"],
  cautious: ["intuition", "agility", "reason"],
  chaos: [],
};
const LINES = [
  "Sirens wail somewhere below.", "The hero takes a breath and moves.", "Something doesn't add up.",
  "Glass crunches underfoot.", "A voice on the comm crackles.", "No time to think — only act.",
  "The city holds its breath.", "A plan, of sorts.",
];

const key = (o) => JSON.stringify(Object.entries(o).filter(([k]) => k !== "_i" && k !== "text").sort());

/** Read every visible reading once and put it through the referee. */
async function referee(ctx, bot) {
  const seen = (bot.mem.seen = bot.mem.seen || new Set());
  // Solo reads the story HUD; table play the app header's HUD (the active hero).
  const hero = (await ctx.screen.read("hero-vitals")) || (await ctx.screen.read("hero-hud"));
  const once = (name, o) => { const k = name + key(o); if (seen.has(k)) return false; seen.add(k); return true; };

  for (const r of await ctx.screen.all("roll-result")) {
    if (!once("roll", r)) continue;
    bot.mem.rolls = (bot.mem.rolls || 0) + 1;
    await ctx.verify(bot, "pool-size", R.poolSize(r, hero));
    await ctx.verify(bot, "d6-faces", R.diceFaces(r));
    await ctx.verify(bot, "success-one-six", R.success(r));
    await ctx.verify(bot, "stunts", R.stunts(r));
    if (r.predice) await ctx.verify(bot, "push", R.push(r));
    const offered = await ctx.screen.has("dialog-action", { label: PUSH_LABEL });
    await ctx.verify(bot, "push-legal", R.pushLegal(r, hero, offered));
  }
  for (const e of await ctx.screen.all("event-check")) if (once("ev", e)) await ctx.verify(bot, "event-check", R.eventCheck(e));
  for (const t of await ctx.screen.all("timer-roll")) if (once("tm", t)) await ctx.verify(bot, "crisis-timer", R.crisisTimer(t));
  for (const o of await ctx.screen.all("objective-roll")) if (once("ob", o)) await ctx.verify(bot, "objective-timer", R.objectiveTimer(o));
  const sc = await ctx.screen.read("scene", { reading: "damage" });
  if (sc && once("dmg", sc)) await ctx.verify(bot, "damage-armor", R.damage(sc));
}

/** Answer whatever the screen is asking — prompts, choosers, the attribute guide, result beats —
 *  until it asks nothing more. Each step goes through the referee first. */
async function resolve(ctx, bot, { pushChance = 0.3, limit = 40, choose = null, onDialog = null, attr = null } = {}) {
  // The app chains dialogs on purpose (alert → event check → engage → objective …), so the bound
  // is generous; a real dead loop is the same screen offered again and again.
  let last = "", same = 0;
  for (let n = 0; n < limit; n++) {
    await referee(ctx, bot);
    if (onDialog) await onDialog(ctx, bot);
    const sig = JSON.stringify([await ctx.screen.all("choice"), await ctx.screen.all("dialog-action"), await ctx.screen.has("prompt-input")].map((x) => (Array.isArray(x) ? x.map((y) => y.label) : x)));
    same = sig === last ? same + 1 : 0; last = sig;
    if (same >= 4) { await ctx.find("stall", "The same dialog came back 5 times in a row", sig.slice(0, 200), bot); await ctx.screen.closeDialogs(4); return; }
    if (await ctx.screen.has("prompt-input")) {
      await ctx.screen.type("prompt-input", LINES[Math.floor(ctx.rng.next() * LINES.length)]);
      if (!(await ctx.need(bot, "dialog-action", { where: { label: "OK" } }, "Prompt:"))) return;
      await wait(ctx); continue;
    }
    const all = await ctx.screen.all("choice");
    if (all.length) {
      // Enemies from the book carry real numbers (Armor, Health); a home-made one has none.
      const choices = all.filter((c) => !/^(Name it myself|Nothing yet)/.test(c.label)).length ? all.filter((c) => !/^(Name it myself|Nothing yet)/.test(c.label)) : all;
      // Enemies carry their Armor as a reading: most of the time take an armoured one, so the
      // damage-vs-Armor rule is tested with Armor above 0.
      const armoured = choices.filter((c) => Number(c.armor) > 0);
      const pool = armoured.length && ctx.rng.next() < 0.75 ? armoured : choices;
      const pick = (choose && choose(ctx, all)) || pool[Math.floor(ctx.rng.next() * pool.length)];
      ctx.log(bot, `chooses "${pick.label}"`);
      await ctx.screen.tap("choice", { index: pick._i });
      await wait(ctx); continue;
    }
    if (await ctx.screen.has("attr-roll")) {
      const rolls = await ctx.screen.all("attr-roll");
      await ctx.screen.tap("attr-roll", { index: Math.floor(ctx.rng.next() * rolls.length) });
      await wait(ctx); continue;
    }
    const picks = await ctx.screen.all("attr-pick");
    if (picks.length) {
      const order = ATTR_ORDER[bot.style] || [];
      // "lowest": the weakest pool — a likelier failure, so pushes get played.
      const pick = attr === "lowest" ? picks.slice().sort((x, y) => Number(x.pool) - Number(y.pool))[0]
        : picks.find((p) => p.attr === order[0]) || picks[Math.floor(ctx.rng.next() * picks.length)];
      ctx.log(bot, `rolls ${pick.attr}`);
      await ctx.screen.tap("attr-pick", { where: { attr: pick.attr } });
      await wait(ctx, 60);
      await ctx.need(bot, "attr-roll", { where: { attr: pick.attr } }, "Roll:");
      await wait(ctx); continue;
    }
    const acts = await ctx.screen.all("dialog-action");
    if (!acts.length) return;
    const pushBtn = acts.find((a) => a.label === PUSH_LABEL && !a.disabled);
    const result = await ctx.screen.read("roll-result");
    // The first failed roll of a session is always pushed, so the push rule is played every run.
    if (pushBtn && result && result.outcome === "failure" && (!bot.mem.pushedThisSession || ctx.rng.next() < Math.max(pushChance, 0.7))) {
      bot.mem.pushedThisSession = true;
      ctx.log(bot, "pushes the roll");
      await ctx.screen.tap("dialog-action", { where: { label: PUSH_LABEL } });
      await wait(ctx, 200); continue;
    }
    const usable = acts.filter((a) => !a.disabled && !/^(Cancel|Ignore this hit)$/.test(a.label));
    const primary = usable.find((a) => a.primary === "1") || usable.find((a) => !/^Later$/.test(a.label)) || usable[0] || acts[0];
    await ctx.screen.tap("dialog-action", { index: primary._i });
    await wait(ctx); continue;
  }
  await ctx.find("stall", `A dialog kept asking after ${limit} answers`, "", bot);
  await ctx.screen.closeDialogs(4);
}

/** The story's choice cards: pick one by play style (the core's intent weights) and lean. */
async function chooseStory(ctx, bot, { avoid = [] } = {}) {
  const cards = (await ctx.screen.all("story-choice")).filter((c) => !avoid.includes(c.key));
  if (!cards.length) return null;
  const primary = cards.find((c) => c.primary === "1") || cards[0];
  const lean = (LEANS[bot.style] || []).find((k) => cards.some((c) => c.key === k));
  const r = ctx.rng.next();
  const pick = bot.style === "chaos" ? cards[Math.floor(r * cards.length)]
    : lean && r < 0.45 ? cards.find((c) => c.key === lean)
      : r < 0.8 ? primary : cards[Math.floor(r * cards.length)];
  ctx.log(bot, `story: ${pick.text}`);
  await ctx.screen.tap("story-choice", { where: { key: pick.key } });
  await wait(ctx, 150);
  return pick.key;
}

/** A menu item by its label (the story's ⋯ menu). */
async function menu(ctx, bot, label, { optional = false } = {}) {
  if (!(await ctx.need(bot, "menu", null, "Menu:"))) return false;
  await wait(ctx, 80);
  if (optional && !(await ctx.screen.has("menu-item", { label }))) {
    // The screen moved on (a fight began, a result arrived): close the menu and decide again.
    ctx.log(bot, `menu has no "${label}" now`);
    await ctx.screen.tap("menu");
    await wait(ctx, 80);
    return false;
  }
  const ok = await ctx.need(bot, "menu-item", { where: { label } }, "Menu:");
  await wait(ctx, 150);
  return ok;
}

/** Change how the hero is moving (the board's movement mode): it changes the crisis dice. */
async function moveMode(ctx, bot) {
  if (!(await menu(ctx, bot, "Timers & crises", { optional: true }))) return false;
  await wait(ctx, 150);
  const modes = await ctx.screen.all("movement-mode");
  if (!modes.length) { await ctx.find("stall", "The board shows no movement mode to choose", "", bot); return false; }
  // Leave the default: Cautious or Rushed change the crisis dice (Alert is as printed).
  const off = modes.filter((m) => m.mode !== "alert");
  const pick = (off.length ? off : modes)[Math.floor(ctx.rng.next() * (off.length || modes.length))];
  ctx.log(bot, `moves ${pick.mode}`);
  await ctx.screen.tap("movement-mode", { where: { mode: pick.mode } });
  await wait(ctx, 150);
  if (await ctx.screen.has("board-close")) await ctx.screen.tap("board-close");
  await wait(ctx, 100);
  return true;
}

/** Write a line in the balloon now and then — the journal is part of play. */
async function write(ctx, bot) {
  if (!(await ctx.screen.has("balloon"))) return;
  await ctx.screen.tap("balloon");
  await ctx.screen.type("story-text", LINES[Math.floor(ctx.rng.next() * LINES.length)]);
  await ctx.need(bot, "write-it", null, "Write:");
  await wait(ctx, 150);
}

module.exports = { PUSH_LABEL, wait, referee, resolve, chooseStory, menu, moveMode, write, LINES };
