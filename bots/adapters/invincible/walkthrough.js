/* The solo walkthrough — a scripted bot plays a whole Crisis Mode campaign through the real app,
   aiming to use every solo-reachable function and rule at least once, and records each step
   (screenshot, dice, rule) for the published walkthrough. The app rolls every die; the plan only
   chooses what to press. Rules ids are the adapter's inventory ids plus walkthrough-only ids
   (WT_RULES below), each cited to CLAUDE.md §3.

   Run: npm run walkthrough [-- --seed N]   (bots/reports/walkthrough/walkthrough.json + shots/)
   Seed search: npm run walkthrough -- --search 1-40 (keeps the seed that covers the most). */

const { PUSH_LABEL } = require("./flows");
const WT_RULES = {
  // creation (§3.4–3.7)
  "rank": ["Rank sets points, maximum score, power slots and Reputation", "Ch.2 · §3.4"],
  "solo-build": ["Solo heroes get +2 attribute points and +1 free talent", "Ch.9 · §3.20"],
  "archetype": ["An archetype publishes a suggested array, powers, talents and identity lists", "Ch.2 · §3.7"],
  "attributes": ["Spend the points exactly; nothing above the rank maximum", "Ch.2 · §3.4"],
  "powers-levels": ["Each level above basic and each boost costs a slot; a limit is free", "Ch.3 · §3.14"],
  "power-source": ["Every power has a source; extra sources cost 1 point", "Ch.3 · §3.7"],
  "talents": ["One hero talent + one occupation talent free; extras 1 point", "Ch.3 · §3.6"],
  "drawbacks": ["Each drawback gives 1 attribute point, at most two", "Ch.3 · §3.4"],
  "trade-talent": ["−1 attribute point → +1 extra talent", "Ch.2 · §3.4"],
  "occupation": ["Occupation sets Resources, a talent and a key relationship", "Ch.2 · §3.7"],
  "identity": ["Personality ×2, drive and flaw feed karma", "Ch.2 · §3.15"],
  "reputation": ["Reputation roll: any 6 = recognised; cannot be pushed", "Ch.2 · §3.3"],
  "purchase-auto": ["Resources above the Cost: the purchase succeeds automatically", "Ch.4 · §3.16"],
  "purchase-restricted": ["Restricted (R) items need Streetwise", "Ch.4 · §3.16"],
  "purchase-roll": ["Resources equal to the Cost: roll Resources dice, need a 6, no push", "Ch.4 · §3.16"],
  "purchase-pool": ["Others may pool their Resources dice into a purchase", "Ch.4 · §3.16"],
  "purchase-loan": ["Resources below the Cost: a loan (+1 Cost, −1 Resources for weeks); Resources 2–3 need Streetwise", "Ch.4 · §3.16"],
  "purchase-barter": ["A failed purchase roll allows one PRESENCE barter; failing both, the item is unavailable for days", "Ch.4 · §3.16"],
  "crisis-alert": ["A crisis alert is generated from the Ch.7 threat tables for the hero's rank", "Ch.9 · §3.20"],
  "location-engine": ["Location engines: City, Region, Space, Atmosphere, Facility", "Ch.9 · §3.20"],
  "objective-start": ["An objective is named and given a starting distance; further pays more karma", "Ch.9 · §3.20"],
  "ally-start": ["An ally group is one entity with a starting status", "Ch.9 · §3.20"],
  "encounter-start": ["The encounter timer starts at an enemy presence", "Ch.9 · §3.20"],
  "spotting": ["Spotting: INTUITION for both sides, modified by movement mode", "Ch.9 · §3.20"],
  "crisis-start": ["A new crisis timer's proximity: choose it, or roll 2D6 on the phase column", "Ch.9 · §3.20"],
  "journal-write": ["The player writes what it meant; the journal is the record", "app"],
  "attack-slugfest": ["Slugfest: FIGHTING, same zone, full action; blockable", "Ch.4 · §3.17"],
  "attack-shooting": ["Shooting: AGILITY at range; dodgeable", "Ch.4 · §3.17"],
  "counterattack": ["A block with more 6s than the attack counterattacks automatically, unblockable", "Ch.4 · §3.2"],
  "dodge": ["Dodge: quick action, AGILITY, declared before the roll; each 6 cancels one", "Ch.4 · §3.2"],
  "power-attack": ["An attack power is rolled like an attack; on a hit its damage and condition apply", "Ch.3 · §3.14"],
  "condition-immobilised": ["Immobilised: no action requiring physical movement until a STRENGTH break-free", "Ch.3 · §3.9"],
  "draw-initiative": ["Drawing initiative starts the action scene; one card 1–10 each, lowest acts first", "Ch.4 · §3.17"],
  "huge": ["Huge creatures: immune to Knockback/Stun/Slam/Suppressed/Deadly Hit, cannot be grappled", "Ch.4 · §3.17"],
  "add-combatant": ["A latecomer joins with one card; nobody else's card or turn moves", "Ch.4 · §3.17"],
  "attack-charge": ["Charge: STRENGTH, full + quick action; cannot be blocked, can be dodged; Double Damage and Slam only", "Ch.4 · §3.17"],
  "crit-penalty": ["A critical injury's dice penalty is applied to the attributes it names", "Ch.4 · §3.9"],
  "complex": ["Complex Response Engine: D66 directive + D66 subject", "Ch.9 · §3.20"],
  "opportunity": ["Opportunity event (D66): the rare positive counterpart", "Ch.9 · §3.3"],
  "social-scene": ["Social scene: recover Resolve = PRESENCE (all, with hours of rest)", "Ch.4 · §3.11"],
  "resolve-crisis": ["Resolving a crisis calls for a social scene", "Ch.9 · §3.20"],
  "head-home": ["Head home: rest, recover, objective karma paid, spending unlocked", "Ch.9 · §3.20"],
  "karma-spend": ["Karma is spent between sessions in a safe place: attribute step 10, talent 10 …", "Ch.2 · §3.3"],
  "movement-mode": ["Movement mode: alert / cautious / rushed shifts encounter, INTUITION and crisis dice", "Ch.9 · §3.20"],
  "escape": ["Escape: AGILITY with the published modifiers", "Ch.9 · §3.20"],
  "encounter-reset": ["After an encounter, reset the timer to one of the published states", "Ch.9 · §3.20"],
  "stop-tonight": ["Stopping mid-crisis keeps timers, level and alert for next time", "app · §3.20"],
  "team": ["A team: name, base, starting upgrades by rank (Global 2), team vehicle", "Ch.7 · §3.8"],
  "training-discount": ["Training Facilities cut personal-improvement karma costs by 1/10", "Ch.7 · §3.3"],
  "crisis-fires": ["A crisis timer reaching Now fires its event and raises the crisis level by 1", "Ch.9 · §3.20"],
  "objective-distance": ["A more distant objective rolls fewer dice but pays more karma", "Ch.9 · §3.20"],
  "journal": ["The journal: every roll, oracle and scene, with the player's own writing", "app"],
  "attribute-guide": ["Which attribute? The six attributes and where each is rolled", "Ch.4 · §3.4"],
};

const CH = {
  setup: "1 · Sitting down",
  create: "2 · Making the hero",
  sheet: "3 · The hero sheet, before play",
  alert: "4 · Issue #1: the alert",
  engage: "5 · Taking on the crisis",
  encounter: "6 · The encounter sequence",
  fight: "7 · The fight",
  after: "8 · After the fight",
  going: "9 · Keeping the crisis going",
  finish: "10 · Finishing the issue",
  karma: "11 · Between issues: karma",
  issue2: "12 · Issue #2",
};

async function chapterSetup(d) {
  await d.rec(CH.setup, "The title screen", { note: "A cold start: no hero yet. Play would roll one; this walkthrough builds one by hand." });
  await d.press("More", { exact: true });
  await d.press("Settings");
  await d.tag("setting", { key: "soloMode" }, "Solo play (Crisis Mode)");
  await d.closeDialogs();
  await d.tag("setting", { key: "advancedAutomation" }, "Advanced automation");
  await d.closeDialogs();
  await d.press("light", { exact: true });
  await d.rec(CH.setup, "Settings: Crisis Mode on", { note: "Crisis Mode turns the app into the Game Master (Ch.9). Advanced automation applies fire and ongoing conditions in fights." });
}

async function chapterCreate(d) {
  await d.press("More", { exact: true });
  await d.press("Create");
  await d.press("Global Guardian");
  await d.rec(CH.create, "Step 1 — Rank", { rules: ["rank", "solo-build"] });
  await d.press("Next");
  await d.select("The Vigilante");
  await d.rec(CH.create, "Step 2 — Archetype: The Vigilante", { rules: ["archetype"] });
  await d.press("Next");
  await d.press("Decrease FIGHTING");
  await d.press("Increase STRENGTH");
  await d.rec(CH.create, "Step 3 — Attributes", { rules: ["attributes", "derived-maxima"], note: "One point moved from FIGHTING to STRENGTH. The line under the steppers recomputes Health = ceil((FTG+AGL+STR)/2) and Resolve = ceil((RSN+ITN+PRS)/2) as you go." });
  await d.press("Next");
  await d.press("Limit", { nth: 1 });                 // SNARE
  await d.press("Immobilize Only");
  await d.press("Level", { nth: 1 });                 // SNARE → Major, paid by the limit
  await d.rec(CH.create, "Step 4 — Powers: a limit pays for Major SNARE", { rules: ["powers-levels"], note: "A limit is free and pays for one level: SNARE goes basic → Major (break free at −3 dice) without a fifth slot." });
  await d.press("Next");
  await d.press("Utility Belt");
  await d.rec(CH.create, "Step 5 — Power source", { rules: ["power-source"] });
  await d.press("Next");
  await d.press("Hard Hitter", { exact: true });
  await d.press("Durable");
  await d.press("Streetwise", { exact: true });
  await d.press("Insightful");
  await d.press("Obsessed");
  if (await d.dialogOpen()) { await d.type("The man who framed my father"); await d.press("OK"); }
  await d.rec(CH.create, "Step 6 — Talents and a drawback", { rules: ["talents", "drawbacks", "trade-talent"], note: "Hard Hitter (hero talent), Streetwise (the Investigator's occupation talent, picked here because talents come before occupation in the wizard), Durable (the solo free talent, +2 Health) and Insightful — an extra talent that costs 1 attribute point, paid by the drawback: Obsessed (the man who framed my father) gives 1 point back." });
  await d.press("Next");
  await d.select("Investigator");
  await d.press("Pick for me", { nth: 1 });               // key relationship
  await d.rec(CH.create, "Step 7 — Occupation: Investigator", { rules: ["occupation"] });
  await d.press("Next");
  await d.press("Roll both");
  await d.press("Pick for me", { nth: 0 });
  await d.press("Pick for me", { nth: 1 });
  await d.rec(CH.create, "Step 8 — Personality, drive and flaw", { rules: ["identity"] });
  await d.press("Next");
  await d.type("Dana Reyes", 0);
  await d.select("Upholder");
  await d.type("A long grey coat over a reinforced bodysuit; a belt of pouches and wire spools.", 2);
  await d.rec(CH.create, "Step 9 — Names: Upholder", { note: "No warnings left: the build is legal." });
  await d.press("Create hero");
  await d.rec(CH.create, "Hero created");
}

/* A purchase that needs a roll: roll, then barter once if it failed (the book's ladder). */
async function purchaseRoll(d, title, { pool = null } = {}) {
  await d.press(pool ? "Someone else chips in" : "Just me");
  if (pool) { await d.type(String(pool)); await d.press("OK"); }
  await finishRoll(d, { push: false });
  await d.rec(CH.sheet, title, { rules: ["purchase-roll", ...(pool ? ["purchase-pool"] : [])] });
  if (await d.has("Barter", { exact: true })) {
    await d.press("Barter", { exact: true });
    await finishRoll(d, { push: false });
    await d.rec(CH.sheet, "The purchase failed — one PRESENCE barter", { rules: ["purchase-barter"] });
  }
  await d.closeDialogs();
}

/* Answer a roll result: push once if it failed and the plan wants a push, then close it. */
async function finishRoll(d, { push = true } = {}) {
  for (let i = 0; i < 4 && (await d.dialogOpen()); i++) {
    const st = await d.state();
    const who = st.buttons.find((b) => /^(Just me|Nobody|No one|No help)/i.test(b));
    if (who) { await d.press(who); continue; }
    if (push && st.buttons.includes(PUSH_LABEL)) return "pushable";
    break;
  }
  return "done";
}

async function chapterSheet(d) {
  await d.closeDialogs();
  await d.go("#/sheet");
  const h = (await d.state()).readings.find((r) => r.name === "hero-hud") || {};
  const n = (k) => Number(h[k] || 0), up = (x) => Math.ceil(x / 2);
  await d.rec(CH.sheet, "The hero sheet", { rules: ["derived-maxima", "slugfest-damage", "vitals-bounds"],
    note: `Health ${h.healthmax} = ceil((${n("fighting")}+${n("agility")}+${n("strength")})/2) = ${up(n("fighting") + n("agility") + n("strength"))}, +2 for Durable. Resolve ${h.resolvemax} = ceil((${n("reason")}+${n("intuition")}+${n("presence")})/2). Slugfest Damage = ceil(STR ${n("strength")}/2) = ${up(n("strength"))}, +1 for STRIKE.` });
  await d.press("Roll — which attribute");
  await d.rec(CH.sheet, "Which attribute do I roll?", { rules: ["attribute-guide"] });
  await d.tag("attr-roll", { attr: "intuition" }, "Roll INTUITION");
  await finishRoll(d);
  await d.rec(CH.sheet, "An INTUITION roll: six dice", { rules: ["pool-size", "d6-faces", "success-one-six"] });
  if (await d.has(PUSH_LABEL, { exact: true })) {
    await d.press(PUSH_LABEL, { exact: true });
    await d.rec(CH.sheet, "Pushing the roll", { rules: ["push"], note: "Dice showing 6 or 1 stay; the rest are re-rolled. Every 1 showing afterwards costs 1 stress." });
    if (await d.has(PUSH_LABEL, { exact: true })) {
      await d.press(PUSH_LABEL, { exact: true });
      await d.rec(CH.sheet, "A second push (Insightful)", { rules: ["double-push", "push"], note: "Insightful lets INTUITION be pushed twice; after the second re-roll each 1 costs 1 stress." });
    }
  }
  await d.closeDialogs();
  await d.press("Reputation roll");
  await finishRoll(d, { push: false });
  await d.rec(CH.sheet, "Reputation roll", { rules: ["reputation"], note: "Global Guardian starts at Reputation 2: two dice, any 6 means recognised. Not an attribute roll, so no push is offered." });
  await d.closeDialogs();

  await d.press("Talents & Gear");
  await d.press("Buy / add gear");
  await d.rec(CH.sheet, "The gear catalogue", { note: "Every row says what this hero can do about it at Resources 3." });
  await d.press("Taser");
  await d.rec(CH.sheet, "Buying a taser (Cost 2)", { rules: ["purchase-auto"] });
  await d.press("Take it");
  await d.press("Buy / add gear");
  await d.press("Hand grenade");
  await d.rec(CH.sheet, "A hand grenade (Restricted, Cost 2)", { rules: ["purchase-restricted"], note: "Restricted: only a hero with Streetwise can find one." });
  await d.press("Take it");
  await d.press("Buy / add gear");
  await d.press("First aid kit");
  await d.press("Take it");
  await d.press("Buy / add gear");
  await d.press("Computer");
  await d.rec(CH.sheet, "A computer (Cost 3 = Resources 3)", { rules: ["purchase-roll"] });
  await d.press("Roll Resources");
  await purchaseRoll(d, "A contact chips in: six dice", { pool: 3 });
  await d.press("Buy / add gear");
  await d.press("Motorcycle");
  await d.press("Roll Resources");
  await purchaseRoll(d, "A motorcycle, three dice");
  await d.press("Buy / add gear");
  await d.press("Car");
  await d.rec(CH.sheet, "A car (Cost 4) — needs a loan", { rules: ["purchase-loan"] });
  await d.press("Borrow (+1");
  await purchaseRoll(d, "Borrowing for the car");
  await d.rec(CH.sheet, "Gear carried", { note: "No encumbrance: the book says heroes don't track carried weight." });
  await d.press("Powers", { exact: true });
  await d.rec(CH.sheet, "Powers", { rules: ["powers-levels"] });
}

/* Questions a move may ask before rolling (timers not running, pace): answer like a player who
   keeps the timers already running and takes the plain option. */
async function answerPrompts(d) {
  for (let i = 0; i < 5 && (await d.dialogOpen()); i++) {
    const st = await d.state();
    const pick = st.buttons.find((b) => /^(No$|No —|Neither|Normal|A normal|Just me|Got it|OK$)/i.test(b)) || st.buttons.find((b) => !/^(Close|Cancel)$/.test(b));
    if (!pick) break;
    await d.press(pick, { exact: true });
  }
}

/* Answer whatever is waiting on the story stage (result beats, info dialogs) until the story's
   choice cards are back. */
async function settleStory(d) {
  for (let i = 0; i < 8; i++) {
    await d.closeDialogs();
    if ((await fightState(d)).cards.length) return true;
    let pressed = false;
    for (const l of ["Claim", "OK", "Done", "Continue", "Got it", "Later"]) if (await d.tryPress(l, { exact: true })) { pressed = true; break; }
    if (!pressed) break;
  }
  return (await fightState(d)).cards.length > 0;
}

/* Close the "Objective set" style info dialogs and any reporting beat. */
async function ok(d) {
  for (let i = 0; i < 4; i++) {
    if (await d.has("Got it", { exact: true })) { await d.press("Got it", { exact: true }); continue; }
    if (await d.dialogOpen()) { await d.closeDialogs(1); continue; }
    break;
  }
}

async function chapterIssue1(d) {
  await d.press("Play", { exact: true });
  await d.rec(CH.alert, "Issue #1 — the cover", { note: "Game mode: the tab bar and header give way to a thin HUD (Health, Resolve, crisis dial, step)." });
  await d.press("Sound the crisis alert");
  await d.rec(CH.alert, "Where does the alert come from?", { rules: ["crisis-alert"], note: "A Global Guardian gets the city-incident and global-danger tables (Ch.7)." });
  await d.press("City incidents");
  await d.rec(CH.alert, "The crisis alert", { rules: ["crisis-alert"] });
  await d.press("City", { exact: true });
  await d.rec(CH.alert, "City Engine: where in the city", { rules: ["location-engine"] });
  await d.press("OK", { exact: true });
  await d.press("Facility", { exact: true });
  await d.rec(CH.alert, "Facility Engine: the building itself", { rules: ["location-engine"] });
  await d.press("OK", { exact: true });
  await d.press("Make the event check");
  await d.rec(CH.alert, "The first event check", { rules: ["event-check"] });

  await d.press("Take on a crisis");
  if (/Which crisis/.test(((await d.state()).dialog || {}).title || "")) {
    await d.rec(CH.engage, "Which crisis do you take on?", { note: "The event check added a second crisis; the alert's is engaged first." });
    await d.press(((await d.state()).buttons.find((b) => !/^(Close|Cancel)$/.test(b))));
  }
  await d.rec(CH.engage, "How close is it?", { rules: ["crisis-start"] });
  await d.press("Pick for me");
  await d.rec(CH.engage, "The crisis timer starts", { rules: ["crisis-start"] });
  await d.type("Find out who is behind this");
  await d.press("OK");
  await d.press("Near");
  await d.rec(CH.engage, "An objective: Near, 1 karma", { rules: ["objective-start"] });
  // Allies join when the hero asks for them: from the board.
  await d.press("Board", { exact: true });
  await d.press("Add an ally group");
  await d.type("Downtown police officers");
  await d.press("OK");
  await d.press("Strained");
  await d.rec(CH.engage, "The police: an ally group, Strained", { rules: ["ally-start"] });
  await ok(d);
  await d.tryPress("Close the board");
  await d.tag("balloon", {}, "the speech balloon").catch(() => {});
  if (await d.has("Write it", { exact: true })) {
    await d.type("The call comes in while I'm still in my coat. Whatever this is, somebody wanted it to happen tonight.");
    await d.press("Write it", { exact: true });
    await d.rec(CH.engage, "Writing the beat", { rules: ["journal-write"] });
  }
  await d.press("Move somewhere new");
  await d.rec(CH.encounter, "Could enemies be around here?", { rules: ["encounter-start"] });
  await d.press("Yes — enemies could be hiding here");
  await d.press("Closing");
  await ok(d);
  await d.rec(CH.encounter, "Moving: the encounter check", { rules: ["encounter-timer", "crisis-timer"] });
  await d.tryPress("OK", { exact: true });
  // Keep moving and searching until the encounter timer reaches Encountered.
  const encPhase = () => d.page.evaluate(() => { try { return (JSON.parse(localStorage.getItem("invincible:solo")) || {}).encounter?.phase || null; } catch (_) { return null; } });
  for (let i = 0; i < 8 && (await encPhase()) === "moving" && (await d.has("Move somewhere new")); i++) {
    const search = i % 2 === 0;
    await d.press(search ? "Search or work at it" : "Move somewhere new");
    await answerPrompts(d);
    await d.rec(CH.encounter, search ? "Searching: time passes" : "Moving on", { rules: ["encounter-timer", "crisis-timer"] });
    await d.tryPress("OK", { exact: true });
    await settleStory(d);
  }
  if (!(await d.has("Close the board"))) await d.press("Board", { exact: true });
  await d.rec(CH.encounter, "The board: the encounter step", { note: "The encounter sequence is driven, not printed: the panel offers only the controls this step allows." });
}

/* The open fight's state, read off the story's choice cards and the board's tags. */
async function fightState(d) {
  return d.page.evaluate(() => {
    const cards = [...document.querySelectorAll("[data-bot=story-choice]")].filter((e) => window.__wt.vis(e)).map((e) => ({ key: e.dataset.botKey, label: window.__wt.label(e) }));
    const cbs = [...document.querySelectorAll("[data-bot=combatant]")].map((e) => ({ ...Object.fromEntries(Object.entries(e.dataset).filter(([k]) => k.startsWith("bot") && k !== "bot").map(([k, v]) => [k[3].toLowerCase() + k.slice(4), v])) }));
    return { cards, cbs };
  });
}

async function chapterFightStart(d) {
  if (await d.has("Spotting check")) {
    await d.press("Spotting check");
    await d.rec(CH.encounter, "Spotting check", { rules: ["spotting"] });
    await d.tryPress("OK", { exact: true });
    const amb = await d.has("Ambush", { exact: true });
    await d.press(amb ? "Ambush" : "Draw initiative");
  } else {
    // The dice never brought the enemy close: the hero starts the fight.
    await d.tryPress("Close the board");
    await settleStory(d);
    await d.press("Menu", { exact: true });
    await d.press("Something else");
    await d.press("A fight broke out");
  }
  // What are you facing: a minion group when the threat table offers one, else what it offers.
  if (!(await answerPrompts2(d, ["Gangsters", "Thugs"]))) {
    const st = await d.state();
    const opt = st.buttons.find((b) => !/^(Close|Cancel|Pick for me|Name it myself|Nothing yet)/.test(b));
    if (opt) await d.press(opt);
  }
  const field = await d.page.evaluate(() => !!window.__wt.scope().querySelector("input"));
  if (field) { await d.type("6"); await d.press("OK"); }
  const foe = (await fightState(d)).cbs.find((c) => c.side === "adversary");
  await d.rec(CH.fight, "Initiative: the fight begins", { rules: ["draw-initiative", "initiative", ...(foe && foe.minion ? ["minions"] : [])] });
  return foe ? foe.name : null;
}

/* Pick the first listed option that matches one of the wanted labels. */
async function answerPrompts2(d, wanted) {
  for (const w of wanted) if (await d.dialogOpen() && (await d.has(w))) { await d.press(w); return true; }
  return false;
}

/* Answer the attack flow's questions, then deal with the result beat. `plan` says what to pick:
   kind label, target name, defence ("block"/"dodge"/"oracle"/"none"), whether to push a miss,
   and the stunt to take. Returns the attack reading. */
async function attackFlow(d, title, plan) {
  for (let i = 0; i < 8; i++) {
    const st = await d.state();
    const t = (st.dialog && st.dialog.title) || "";
    if (!st.dialog) break;
    if (/attacks — how\?/.test(t)) { await d.press(st.buttons.some((b) => b.startsWith(plan.kind)) ? plan.kind : "Slugfest"); continue; }   // no gun, no Shooting
    if (/whom\?/.test(t)) { await d.press(plan.target); continue; }
    if (/^Does .* (block|dodge)\?/.test(t)) {
      const want = { oracle: "Let the app choose", block: "block it", dodge: "dodge it", none: "No defence" }[plan.defence || "none"];
      await d.press((await d.has(want)) ? want : "No defence"); continue;
    }
    if (/^Shoot with what/.test(t)) { await d.press(st.buttons.find((b) => !/^(Skip|Close|Cancel)/.test(b) && /damage|power/i.test(b)) || st.buttons.find((b) => !/^(Skip|Close|Cancel)/.test(b))); continue; }
    if (/^Weapon\?/.test(t)) { await d.press(plan.weapon || "Unarmed"); continue; }
    if (/Anything modifying/.test(t)) { await d.press((await d.has("unaware")) ? "unaware" : "Neither"); continue; }
    break;
  }
  await d.settle(200);
  const read = async () => (await d.state()).readings.find((r) => r.name === "attack-roll") || null;
  let r = await read();
  const extra = r ? [...(r.counter === "1" ? ["counterattack", "opposed"] : []), ...(r.defence ? ["opposed"] : [])] : [];
  // The plan names a target; with one foe left standing the app picks it, so title what happened.
  if (r && plan.target && r.target && r.target !== plan.target) title = `${r.attacker} turns on ${r.target}`;
  await d.rec(CH.fight, r && r.counter === "1" ? `${title} — and a counterattack` : title, { rules: [...new Set([...(plan.rules || []), ...extra])] });
  // A hero's miss: push it (once).
  if (r && Number(r.effective) === 0 && plan.push !== false && (await d.has(PUSH_LABEL, { exact: true }))) {
    await d.press(PUSH_LABEL, { exact: true });
    r = await read();
    await d.rec(CH.fight, "Pushing the attack", { rules: ["push", "opposed"], note: "The attacker may push; the declared defence stands and is re-resolved against the pushed dice." });
  }
  if (r && Number(r.effective) > 1 && plan.stunt && (await d.has(plan.stunt, { exact: true }))) {
    await d.press(plan.stunt, { exact: true });
    await d.rec(CH.fight, `Stunt: ${plan.stunt}`, { rules: ["stunts"] });
  }
  // Spelled out in full: a loose "Lose " also matches "Close the board".
  const lose = (await d.state()).buttons.find((b) => /^(Lose|.+ loses) \d+ Health/.test(b));
  if (lose) await d.press(lose);
  else if (await d.has("Apply", {})) await d.press("Apply");
  else if (await d.has("Counterattack for")) { await d.press("Counterattack for"); }
  else if (!(await d.tryPress("Done", { exact: true }))) await d.tryPress("Carry on", { exact: true });
  await d.settle(200);
  if (await d.dialogOpen()) await answerPrompts(d);
  return r;
}

async function chapterFight(d, foe = "Gangsters") {
  const heroPlan = [
    { power: "Major SNARE", target: foe, defence: "oracle", title: "Upholder fires a SNARE line", rules: ["power-attack", "condition-immobilised", "dodge", "actions"] },
    { kind: "Grapple", target: "Rognarr", title: "Grapple Rognarr?", rules: ["huge"] },
    { kind: "Slugfest", target: "Rognarr", defence: "block", stunt: "Double Damage", title: "Upholder slugs Rognarr", rules: ["attack-slugfest", "opposed", "damage-armor"] },
    { kind: "Charge", target: "Rognarr", defence: "none", stunt: "Double Damage", title: "Upholder charges", rules: ["attack-charge"] },
    { kind: "Slugfest", target: foe, defence: "none", stunt: "Double Damage", title: `Upholder goes after the ${foe}`, rules: ["attack-slugfest"] },
  ];
  let hp = 0, added = false;
  for (let step = 0; step < 30; step++) {
    const { cards } = await fightState(d);
    const keys = cards.map((c) => c.key);
    if (!cards.length) { await d.closeDialogs(); continue; }
    if (keys.includes("end-fight") && cards.length === 1) break;            // one side is down
    if (keys.includes("next-round")) {
      if (!added) {
        // The police wade in: an ally check in a fight, each 6 = 2 damage to the gang.
        if (!(await d.has("Close the board"))) await d.press("Board", { exact: true });
        if (await d.has("Fight", { exact: true })) {
          await d.press("Fight", { exact: true });
          await answer(d, ["Suited to their role", "In a fight", "Apply", foe]);
          await d.rec(CH.fight, "The police join the fight", { rules: ["ally-timer", "minions"] });
          await d.tryPress("Apply"); await d.tryPress("OK", { exact: true });
        }
        await d.press("Add combatant");
        await d.press("Rognarr");
        await d.press("Close the board");
        await d.rec(CH.fight, "Rognarr crashes in", { rules: ["add-combatant", "huge"] });
        added = true;
        continue;                                   // the latecomer may act before the round ends
      }
      await d.press("Next round");
      await d.rec(CH.fight, "Next round: new cards", { rules: ["initiative"] });
      continue;
    }
    const attack = cards.find((c) => c.key === "attack");
    if (!attack) { await d.press(cards[0].label); continue; }
    const who = attack.label.replace(/^Let the app play |'s turn.*$| attacks.*$/g, "");
    if (who === "Upholder") {
      const plan = heroPlan[Math.min(hp++, heroPlan.length - 1)];
      if (plan.power) {
        await d.press("Use a power");
        await d.press(plan.power);
        await attackFlow(d, plan.title, plan);
      } else if (plan.kind === "Grapple") {
        await d.press("Upholder attacks");
        await d.press("Grapple");
        if (await d.dialogOpen() && (await d.has("Rognarr"))) await d.press("Rognarr");
        await d.rec(CH.fight, plan.title, { rules: plan.rules, note: "Huge creatures cannot be grappled — the app refuses before any dice." });
        await d.closeDialogs();
        if ((await fightState(d)).cards.some((c) => c.key === "attack" && /^Upholder/.test(c.label))) {
          await d.press("Upholder attacks");
          await attackFlow(d, "Upholder slugs Rognarr instead", { kind: "Slugfest", target: "Rognarr", defence: "block", stunt: "Double Damage", rules: ["attack-slugfest", "huge"] });
        }
      } else {
        await d.press("Upholder attacks");
        await attackFlow(d, plan.title, plan);
      }
    } else {
      if (!keys.includes("attack-mine")) {                          // held or snared: it can only try to get free
        await d.press(attack.label);
        await d.rec(CH.fight, `${who} tries to get free`, { rules: ["condition-immobilised"] });
        if (await d.dialogOpen()) await attackFlow(d, `${who} attacks Upholder`, { kind: "Slugfest", target: "Upholder", defence: "none", rules: ["attack-slugfest"] });
        continue;
      }
      await d.press(`I choose what ${who} does`);
      const rog = /Rognarr/.test(who);
      await attackFlow(d, `${who} attacks Upholder`, rog
        ? { kind: "Slugfest", target: "Upholder", defence: hp % 2 ? "block" : "none", stunt: "Double Damage", rules: ["attack-slugfest", "damage-armor"] }
        : { kind: "Shooting", target: "Upholder", defence: "dodge", stunt: "Double Damage", rules: ["attack-shooting", "dodge"] });
    }
    const v = (await d.state()).readings.find((r) => r.name === "hero-vitals");
    if (v && Number(v.health) === 0) { await d.rec(CH.fight, "Upholder is broken", { rules: ["crit-roll"] }); break; }
  }
}

/* Answer whatever dialogs are open: the first button matching a preference, else the first real
   option; empty text fields are filled with `fill`. Every dialog title answered is kept. */
async function answer(d, prefs = [], fill = "Upholder keeps going.") {
  const seen = [];
  for (let i = 0; i < 10 && (await d.dialogOpen()); i++) {
    const st = await d.state();
    seen.push((st.dialog && st.dialog.title) || "?");
    const hasEmpty = await d.page.evaluate(() => [...window.__wt.scope().querySelectorAll("input:not([type=checkbox]):not([type=radio]), textarea")].some((e) => window.__wt.vis(e) && !e.value));
    if (hasEmpty) await d.type(fill);
    const btns = st.buttons.filter((b) => !/^(Close|Cancel)$/.test(b));
    const pick = prefs.map((p) => btns.find((b) => (p instanceof RegExp ? p.test(b) : b.startsWith(p)))).find(Boolean) || btns.find((b) => /^(OK|Done|Apply|Got it|Carry on)$/.test(b)) || btns[0];
    if (!pick) { await d.closeDialogs(1); continue; }
    await d.press(pick, { exact: pick.length < 70 });
  }
  return seen;
}

/* Run one of the "What did your hero just do?" moves from the story menu. */
async function move(d, label, title, rules, prefs = []) {
  await settleStory(d);
  await d.tryPress("Close the board");
  await d.press("Menu", { exact: true });
  await d.press("Something else");
  await d.press(label);
  await answer(d, prefs);
  await d.rec(CH.going, title, { rules });
  await d.tryPress("OK", { exact: true });
}

/* After an encounter is dealt with, Ch.9 resets the encounter timer to one of its start states. */
async function encounterReset(d, chapter) {
  if (!(await d.has("Close the board"))) await d.tryPress("Board", { exact: true });
  let did = false;
  if (await d.has("Encounter resolved", { exact: true })) await d.press("Encounter resolved", { exact: true });
  if (await d.has("Reset the encounter timer", { exact: true })) {
    await d.press("Reset the encounter timer", { exact: true });
    await d.rec(chapter, "Resetting the encounter timer", { rules: ["encounter-reset"] });
    await answer(d, ["Uncertain", "All clear"]);
    did = true;
  }
  if (await d.has("Advance time")) {
    await d.press("Advance time");
    await answer(d, ["No", "Nothing"]);
    await d.rec(chapter, "Advancing time: every crisis timer checks", { rules: ["crisis-timer", "movement-mode"] });
    await d.tryPress("OK", { exact: true });
  }
  await d.closeDialogs();
  await d.tryPress("Close the board");
  return did;
}

async function chapterAfterFight(d) {
  const broken = Number(((await d.state()).readings.find((r) => r.name === "hero-vitals") || {}).health || 1) === 0;
  if (broken) await brokenAndRally(d);
  await d.go("#/story");
  await settleStory(d);
  const end = (await fightState(d)).cards.find((c) => c.key === "end-fight");
  await d.press(end ? end.label : "End the fight");
  await d.rec(CH.after, "End action scene", { rules: ["recovery"] });
  await d.tryPress("End the fight", { exact: true });
  await d.tryPress("Apply", { exact: true });
  await d.rec(CH.after, "Health recovered: + STRENGTH", { rules: ["recovery"] });
  await settleStory(d);
  await encounterReset(d, CH.after);
  await move(d, "A fight or a long scene ended", "A fight ended: timers at +1 and an event check", ["crisis-timer", "event-check"]);
}

async function brokenAndRally(d) {
  await d.go("#/sheet");
  await d.press("Overview", { exact: true });
  await d.rec(CH.after, "Broken: the critical injury", { rules: ["crit-roll", "crit-penalty"], note: "The crit's dice penalty already shows on the attribute tiles." });
  const hud = async () => (await d.state()).readings.find((r) => r.name === "hero-hud") || {};
  const stressed = Number((await hud()).resolve) === 0;
  await d.press("Rally", { exact: true });
  await d.rec(CH.after, stressed ? "Rally (PRESENCE) — stressed out, so no push" : "Rally (PRESENCE)", { rules: stressed ? ["rally", "stressed-out", "push-legal"] : ["rally"] });
  if (await d.has(PUSH_LABEL, { exact: true })) { await d.press(PUSH_LABEL, { exact: true }); await d.rec(CH.after, "Pushing the rally", { rules: ["push"] }); }
  await d.closeDialogs();
  if (await d.has("Rally on a memory")) {
    await d.press("Rally on a memory");
    await d.press("Rally on a memory (PRESENCE)");
    await d.type("Dad teaching me a bowline on the pier: slow is smooth, smooth is fast.");
    await d.press("OK");
    await d.rec(CH.after, "Rally on a memory", { rules: ["solo-recovery", "help"] });
    await d.closeDialogs();
    await d.go("#/sheet");
    await d.press("Overview", { exact: true });
  }
  if (Number((await hud()).health) === 0 && (await d.has("Rally", { exact: true }))) {
    await d.press("Rally", { exact: true });
    await d.rec(CH.after, "Rally again", { rules: ["rally"] });
    if (await d.has(PUSH_LABEL, { exact: true })) { await d.press(PUSH_LABEL, { exact: true }); await d.rec(CH.after, "Pushing the rally", { rules: ["push"] }); }
    await d.closeDialogs();
  }
}

async function chapterGoing(d) {
  await move(d, "I got closer to my goal, or lost ground", "A milestone: the objective check", ["objective-timer", "event-check"]);
  await move(d, "My allies faced danger", "The police hold the line", ["ally-timer"], ["Suited to their role", "Not a fight"]);
  // Something risky: the attribute guide opens on the stage; the police lend a hand (+1 die).
  await d.closeDialogs();
  await d.press("Menu", { exact: true });
  await d.press("Something else");
  await d.press("I tried something risky");
  await d.rec(CH.going, "Something risky: which attribute?", { rules: ["attribute-guide"] });
  await d.press("Roll INTUITION");
  if (await d.has("One ally helping")) await d.press("One ally helping");
  await d.rec(CH.going, "INTUITION with the police helping", { rules: ["help", "success-one-six", "stunts"] });
  await d.tryPress("Done", { exact: true });
  await d.tryPress("Close", { exact: true });
  await move(d, "Time jumped", "Time jumps: timers and an event check", ["crisis-timer", "event-check"]);
  // The oracles live in the board drawer.
  await d.press("Board", { exact: true });
  await d.press("Cautious", {});
  await d.rec(CH.going, "Movement mode: cautious", { rules: ["movement-mode"] });
  await d.press("Ask yes / no");
  await d.type("Is someone steering this from behind the scenes?");
  await d.press("OK");
  await d.press("Yes is likely");
  await d.rec(CH.going, "Ask the oracle: yes or no", { rules: ["binary-engine"] });
  await d.tryPress("OK", { exact: true });
  await d.press("Complex answer");
  await d.type("Who benefits from tonight?");
  await d.press("OK");
  await d.rec(CH.going, "Ask the oracle: a complex answer", { rules: ["complex"] });
  await d.tryPress("OK", { exact: true });
  for (const eng of ["Region", "Space", "Atmosphere"]) {
    if (await d.has(eng, { exact: true })) { await d.press(eng, { exact: true }); await d.rec(CH.going, `${eng} Engine`, { rules: ["location-engine"] }); await d.tryPress("OK", { exact: true }); }
  }
  await d.press("Crisis event");
  await d.rec(CH.going, "A crisis event: the jolt", { rules: ["crisis-event-band", "crisis-level-range"] });
  await d.tryPress("OK", { exact: true });
  await d.press("Opportunity");
  await d.rec(CH.going, "An opportunity", { rules: ["opportunity"] });
  await d.tryPress("OK", { exact: true });
  await d.tryPress("Close the board");
}

async function chapterFinish(d) {
  // Work the objective: a milestone is anything that genuinely moved it. The first two advances and
  // setbacks are recorded; the rest of the random walk is summarised in the walkthrough.
  const shown = {};
  for (let i = 0; i < 30; i++) {
    await settleStory(d);
    await d.tryPress("Close the board");
    await d.press("Menu", { exact: true });
    await d.press("Something else");
    await d.press("I got closer to my goal, or lost ground");
    await answer(d, []);
    const j = await d.page.evaluate(() => window.__wt.journal().slice(-3).map((e) => e.text).join(" "));
    const kind = /reached the goal/.test(j) ? "reached" : /closer to the goal/.test(j) ? "adv" : /Setback/.test(j) ? "back" : "none";
    shown[kind] = (shown[kind] || 0) + 1;
    const moved = kind === "reached" || (kind !== "none" && shown[kind] <= 2);
    if (moved) await d.rec(CH.finish, /reached the goal/.test(j) ? "The objective is reached" : /closer to the goal/.test(j) ? "A milestone: the objective advances" : "A setback: pushed back", { rules: ["objective-timer", "event-check"] });
    else d.trail.splice(0);
    await d.tryPress("OK", { exact: true });
    if (/reached the goal/.test(j)) break;
  }
  await settleStory(d);
  await d.press("The danger is dealt with");
  await d.rec(CH.finish, "Resolving the crisis", { rules: ["resolve-crisis"] });
  await answer(d, ["Close the crisis", "Apply", "Yes"]);
  await d.rec(CH.finish, "Crisis resolved: a social scene next", { rules: ["resolve-crisis"] });
  await d.closeDialogs();
  await d.press("Play a quiet scene");
  await d.press("A brief scene");
  await d.rec(CH.finish, "A social scene", { rules: ["social-scene"] });
  await d.press("Give me an idea");
  await d.rec(CH.finish, "A social hook", { rules: ["social-scene"] });
  await d.tryPress("Done", { exact: true });
  await d.tag("balloon", {}, "the speech balloon").catch(() => {});
  if (await d.has("Write it", { exact: true })) {
    await d.type("Coffee at 2 a.m. with my editor. She asks if I'm sleeping. I lie, and she knows.");
    await d.press("Write it", { exact: true });
  }
  await d.press("Head home");
  await d.rec(CH.finish, "Head home", { rules: ["head-home"] });
  await d.press("Rest and recover");
  const k = Number(((await d.state()).readings.find((r) => r.name === "hero-vitals") || {}).karma || 0);
  await d.rec(CH.finish, "Session closed", { rules: ["head-home", "recovery", ...(k > 0 ? ["objective-karma", "karma-floor"] : [])] });
  await d.tryPress("Done", { exact: true });
  await d.rec(CH.finish, "The issue-end splash");
}

async function chapterKarma(d) {
  await d.press("Next issue").catch(() => {});
  await d.go("#/sheet");
  await d.press("Overview", { exact: true });
  await d.press("Create a team");
  await d.press("Crisis Coalition");
  await d.press("City skyscraper");
  await d.press("Training Facilities");
  await d.press("Team Vehicle");
  if (await d.has("Space shuttle")) await d.press("Space shuttle");
  await d.rec(CH.karma, "Founding the team", { rules: ["team"], note: "Global Guardian: two starting upgrades. Training Facilities and a Team Vehicle." });
  await d.press("Save team");
  await d.press("Notes", { exact: true });
  await d.press("Karma & advancement");
  await d.rec(CH.karma, "Karma & advancement", { rules: ["karma-spend", "training-discount", "karma-floor"], note: "Spending is unlocked because Head home closed the session in a safe place. Training Facilities take 1/10 off every personal improvement." });
  await d.press("A new talent");
  if (await d.dialogOpen() && /improving/i.test(((await d.state()).dialog || {}).text || "")) { await d.type("Determined"); await d.press("OK"); }
  await d.rec(CH.karma, "Trying to buy a talent with 1 karma", { rules: ["karma-spend", "karma-floor"], note: "Refused before anything is spent: 9 needed. Karma never goes below 0." });
  await d.closeDialogs();
  await d.go("#/journal");
  await d.rec(CH.karma, "The journal: Issue #1 as a record", { rules: ["journal"] });
}

async function chapterIssue2(d) {
  await d.press("Play", { exact: true });
  await d.rec(CH.issue2, "Issue #2 — Previously…");
  await d.press("Sound the crisis alert");
  await d.press("Global dangers");
  await d.rec(CH.issue2, "A global danger", { rules: ["crisis-alert"] });
  await d.press("Make the event check");
  await d.rec(CH.issue2, "Event check", { rules: ["event-check"] });
  await d.press("Take on a crisis");
  await answer(d, ["Imminent"]);
  await d.rec(CH.issue2, "Engaged: the danger is Imminent", { rules: ["crisis-start"] });
  await ok(d);
  // A second objective, far away: one die, but six karma.
  await d.press("Board", { exact: true });
  await d.press("Set an objective");
  await d.type("Find out who is paying for this");
  await d.press("OK");
  await d.press("Out of reach");
  await d.rec(CH.issue2, "A distant objective: Out of reach", { rules: ["objective-distance", "objective-start"] });
  await ok(d);
  // Rushed this time: +1 enemy die, −1 INTUITION, −1 crisis die.
  await d.press("Rushed");
  await d.tryPress("Close the board");
  await d.press("Move somewhere new");
  await answer(d, ["Yes — enemies could be hiding here", "Near"]);
  const firedNow = async () => !!(await d.state()).readings.find((r) => r.name === "timer-roll" && r.fired === "1");
  const encPhase = () => d.page.evaluate(() => { try { return (JSON.parse(localStorage.getItem("invincible:solo")) || {}).encounter?.phase || null; } catch (_) { return null; } });
  let fired = await firedNow();
  await d.rec(CH.issue2, "Rushing in: the encounter timer starts Near", { rules: ["encounter-start", "encounter-timer", "movement-mode", ...(fired ? ["crisis-fires"] : [])] });
  await d.tryPress("OK", { exact: true });
  await settleStory(d);
  for (let i = 0; i < 6 && (await encPhase()) === "moving" && (await d.has("Move somewhere new")); i++) {
    await d.press("Move somewhere new");
    await answer(d, ["No"]);
    const f = await firedNow();
    fired = fired || f;
    await d.rec(CH.issue2, f ? "Rushing on — and the danger goes off" : "Rushing on", { rules: ["encounter-timer", "movement-mode", ...(f ? ["crisis-fires"] : [])] });
    await d.tryPress("OK", { exact: true });
    await settleStory(d);
  }
  // The encounter steps live on the board's Encounter panel, whatever step the loop is on.
  if (!(await d.has("Close the board"))) await d.press("Board", { exact: true });
  if (await d.has("Spotting check")) {
    await d.press("Spotting check");
    await d.rec(CH.issue2, "Spotting, rushed", { rules: ["spotting", "movement-mode"] });
    await d.tryPress("OK", { exact: true });
    if (await d.has("Escape (AGILITY)")) {
      await d.press("Escape (AGILITY)");
      await answer(d, []);
      await d.rec(CH.issue2, "Escape", { rules: ["escape"] });
    } else for (const opt of ["Sneak past", "Hide", "Back out"]) if (await d.has(opt, { exact: true })) {
      await d.press(opt, { exact: true });
      await answer(d, []);
      await d.rec(CH.issue2, opt, { rules: ["escape"] });
      break;
    }
    await d.tryPress("OK", { exact: true });
    await d.closeDialogs();
    await encounterReset(d, CH.issue2);
  }
  await d.tryPress("Close the board");
  // Wait it out: searching costs time (+1 crisis die) until the Imminent danger goes off.
  const alreadyFired = fired || d.steps.some((st) => st.rules.includes("crisis-fires"));
  for (let i = 0; i < 10 && !alreadyFired; i++) {
    const before = (await d.state()).readings.find((r) => r.name === "hero-vitals");
    await settleStory(d);
    await d.press("Menu", { exact: true });
    await d.press("Something else");
    await d.press("I searched, waited or worked on something");
    await answer(d, ["No —", "No"]);
    const fired = (await d.state()).readings.find((r) => r.name === "timer-roll" && r.fired === "1");
    if (fired) { await d.rec(CH.issue2, "The danger goes off", { rules: ["crisis-fires", "crisis-timer"] }); await d.tryPress("OK", { exact: true }); break; }
    d.trail.splice(0);
    await d.tryPress("OK", { exact: true });
  }
  await settleStory(d);
  await d.press("Menu", { exact: true });
  await d.press("Something else");
  await d.press("A danger went off");
  await answer(d, ["Pick for me"], "A second threat nobody saw coming");
  await d.rec(CH.issue2, "A new danger: another crisis timer", { rules: ["crisis-start"] });
  await d.tryPress("OK", { exact: true });
  await settleStory(d);
  await d.press("Menu", { exact: true });
  await d.press("Stop for tonight");
  await d.rec(CH.issue2, "Stop for tonight (mid-crisis)", { rules: ["stop-tonight"] });
  if (await d.has("Roll for them")) {
    await d.press("Roll for them");
    await d.rec(CH.issue2, "Allies left behind: the off-screen check", { rules: ["ally-timer"] });
  }
  await d.tryPress("Continue", { exact: true });
  await d.rec(CH.issue2, "Stop for tonight: what stays", { rules: ["stop-tonight"] });
  await answer(d, ["Stop here"]);
  await d.rec(CH.issue2, "The board is kept for next time", { rules: ["stop-tonight"] });
  if (await d.has("Leave to the title screen")) await d.press("Leave to the title screen"); else await d.go("#/");
  await d.rec(CH.issue2, "Home, next week: the crisis is still waiting", { rules: ["stop-tonight"] });
  await d.press((await d.has("Carry on: ")) ? "Carry on: " : "Start issue");
  await d.rec(CH.issue2, "Picking up where we left off", { rules: ["stop-tonight"] });
  await d.press("Menu", { exact: true });
  await d.press("Story so far");
  await d.rec(CH.issue2, "The story so far", { rules: ["journal"] });
  await d.closeDialogs();
}

async function play(d, opts = {}) {
  await chapterSetup(d);
  await chapterCreate(d);
  await chapterSheet(d);
  await chapterIssue1(d);
  const foe = await chapterFightStart(d);
  await chapterFight(d, foe || "Gangsters");
  await chapterAfterFight(d);
  await chapterGoing(d);
  await chapterFinish(d);
  await chapterKarma(d);
  await chapterIssue2(d);
}

module.exports = { play, WT_RULES, CH, _attackFlow: attackFlow, _fightState: fightState };
