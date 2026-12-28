/* `play-bots understand` (adapter.understand): what a person who has never played makes of each
   screen and of each moment in a real game. Every screen is reached by pressing what a player would
   press, by its visible words; dice are set through the one dice hook so each kind of result turns
   up. `truth` is what a player should understand there — it is for marking only, and is never shown
   to the beginners. Written from CLAUDE.md §3 (the rules) and from playing the app (§12.12).      */

const go = async (u, route) => { await u.eval((h) => { location.hash = "#/" + h; }, route); await u.wait(350); };

/** Press the control whose words start with (or are) `label`, in the open dialog first. */
async function press(u, label, { optional = false } = {}) {
  for (let i = 0; i < 12; i++) {
    const ok = await u.eval((t) => {
      const shown = (e) => e.getClientRects().length && !e.disabled && !e.closest("[aria-hidden=true]");
      const words = (e) => (e.innerText || e.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().toLowerCase();
      const want = t.toLowerCase(), tops = [...document.querySelectorAll("[role=dialog][aria-modal=true]")].filter(shown);
      const all = [...(tops.pop() || document).querySelectorAll("button,a[href],summary")].filter(shown);
      const e = all.find((x) => words(x) === want) || all.find((x) => words(x).startsWith(want));
      if (e) { e.scrollIntoView({ block: "center" }); e.click(); }
      return !!e;
    }, label);
    if (ok) { await u.wait(300); return true; }
    if (optional) return false;
    await u.wait(100);
  }
  throw new Error(`Needed "${label}" — not on screen`);
}
const steps = async (u, ...labels) => { for (const l of labels) await press(u, l); };
const faces = (u, list) => u.eval((l) => { window.__pbDice = l; }, list);
const all = (n) => Array(40).fill(n);
const menu = (u, item) => steps(u, "Menu", item);

/* ---------------------------------------------------------------- how far into the game */
// setup() leaves a hero with the alert sounded (loop step 2).
const story = (u) => go(u, "story");
const event = async (u, two) => { await story(u); await faces(u, [...two, 3, 4, 3, 4, 3, 4, 3, 4]); await press(u, "Make an event check"); };
const quiet = async (u) => { await event(u, [3, 3]); await faces(u, []); };
const engage = async (u) => { await quiet(u); await press(u, "Take on a crisis"); };
const objective = async (u) => { await engage(u); await press(u, "Soon"); };
const named = async (u) => { await objective(u); await u.type("prompt-input", "Find out who is behind this"); await press(u, "OK"); };
const playing = async (u) => { await named(u); await press(u, "Near"); };   // loop step 4
const roll = async (u, list) => { await playing(u); await steps(u, "Try something risky", "INTUITION"); await faces(u, list); await press(u, "Roll INTUITION"); };
const closer = async (u, list) => { await faces(u, list); await press(u, "I got closer to my goal"); };
const milestone = async (u, list) => { await playing(u); await closer(u, list); };
const reached = async (u) => { await milestone(u, [6, 2, 4, 5, 3, 3, 3, 3]); for (let i = 0; i < 2; i++) { await press(u, "OK"); await closer(u, [6, ...all(3)]); } };
const foes = async (u) => { await playing(u); await steps(u, "Start a fight", "No Just me"); };
const heroTurn = async (u) => { await faces(u, []); await foes(u); await press(u, "Covert Operative"); await order(u, "hero"); };
/** Give the named side the first card, whatever was dealt: the fight's order is luck, the screen is not. */
async function order(u, side) {
  await u.eval((s) => {
    const k = "invincible:combat", c = JSON.parse(localStorage.getItem(k)); if (!c) throw new Error("no fight saved");
    const mine = c.combatants.find((x) => (s === "hero" ? x.side === "hero" : x.side === "adversary")), other = c.combatants.find((x) => x !== mine);
    mine.card = 2; other.card = 6; mine.acted = other.acted = false; c.combatants.sort((a, b) => a.card - b.card); if (c.initiative) c.initiative = c.combatants.map((x) => ({ ...(c.initiative.find((i) => i.id === x.id) || { id: x.id }), card: x.card })); localStorage.setItem(k, JSON.stringify(c));
  }, side);
  await go(u, "home"); await go(u, "story");
}
const foeTurn = async (u) => { await faces(u, []); await foes(u); await press(u, "Covert Operative"); await order(u, "foe"); };
const heroHits = async (u, list) => { await heroTurn(u); await press(u, "Parable attacks".replace("Parable", await heroName(u))); await press(u, "Slugfest"); await press(u, "Weapon", { optional: true }); await faces(u, list); await press(u, "No defence"); await press(u, "No, just", { optional: true }); };
const heroName = (u) => u.eval(() => document.querySelector("[data-bot=hero-vitals]").dataset.botHero);
const foeHits = async (u, list) => { await foeTurn(u); await press(u, "Let the app play"); await faces(u, list); await press(u, "No defence"); };
/** The foe hits until the hero is down (a Rognarr hits hard enough to get past any armour): the app's own damage, blow by blow. */
async function broken(u) {
  await faces(u, []); await foes(u); await press(u, "Rognarr"); await order(u, "foe");
  for (let i = 0; i < 12; i++) {
    const h = +(await u.read("hero-vitals")).health;
    if (h <= 0) return;
    if (await press(u, "Next round", { optional: true })) continue;
    if (await press(u, "Let the app play", { optional: true })) {
      await faces(u, [...all(6)].slice(0, 5).concat(1)); await press(u, "No defence");
      await press(u, "Lose ", { optional: true }) || await press(u, "Apply", { optional: true }) || await press(u, "Carry on"); continue;
    }
    if (await press(u, `${await heroName(u)} waits`, { optional: true }) || await press(u, "Wait this turn", { optional: true })) continue;
    break;
  }
}
/** One blow that leaves an injury the book calls dying (10 or 11) or dead (12+). */
async function deathBlow(u, die) {
  await foeTurn(u);
  await u.eval(() => { const k = "invincible:combat", c = JSON.parse(localStorage.getItem(k)); const h = c.combatants.find((x) => x.side === "hero"); c.combatants.find((x) => x.side !== "hero").slugfest = h.health + (h.armor || 0) + 4; localStorage.setItem(k, JSON.stringify(c)); });
  await go(u, "home"); await go(u, "story");
  await press(u, "Let the app play"); await faces(u, [6, ...Array(11).fill(3)]); await press(u, "No defence"); await faces(u, [die]); await press(u, "Lose ");
}
/** A second hero, picked on the Heroes page. */
async function second(u) {
  await u.eval(async () => { const S = await import("/src/store.js"), W = await import("/src/wizard.js"); const n = W.quickHero(); S.setActiveCharacter(n.id); });
  await go(u, "home"); await go(u, "story");
}
const resolveAsk = async (u) => { await playing(u); await press(u, "The danger is dealt with"); };
const resolved = async (u) => { await resolveAsk(u); await press(u, "Close the crisis"); };
const socialDone = async (u) => { await resolved(u); await steps(u, "Play a quiet scene", "A brief scene", "Done"); };
const homeAsk = async (u) => { await socialDone(u); await press(u, "Head home"); };
const closed = async (u) => { await homeAsk(u); await press(u, "Rest and recover"); };
const ended = async (u) => { await closed(u); await press(u, "Later", { optional: true }) || await press(u, "Done"); };
const stopped = async (u) => { await playing(u); await steps(u, "Menu", "Stop for tonight", "Stop here"); };
const another = async (u) => { await u.page.reload({ waitUntil: "load" }); await u.wait(500); await go(u, "home"); };   // the app opened again on another day
const sheetTab = (i) => async (u) => { await go(u, "sheet"); await u.tap("sheet-tab", { index: i }); await u.wait(250); };

// The script gets here in a second or two, so messages that fade on their own (5–8s) would still lie
// over the screen. Show the screen a person is left with once they have faded.
const faded = (u) => u.eval(() => document.querySelectorAll(".toast").forEach((t) => t.remove()));
const S = (name, open, truth, more = {}) => ({ name, truth, ...more, open: async (u) => { await open(u); await u.wait(250); await faded(u); } });

const understand = {
  hint: "It's a superhero story game you can play on your own.",
  // Every kind of result comes up while a beginner plays: spare 6s, a plain hit, misses and 1s mixed.
  dice: [6, 3, 1, 5, 2, 4, 6, 6, 2, 1, 3, 5, 4, 6, 1, 2, 5, 3, 3, 6, 4, 1, 5, 2].map((v) => [6, v]),
  screens: [
    /* ---- starting */
    S("First launch", async (u) => u.wait(300), "Press Play. It makes a hero for you and opens the story. The other three are optional.", { storage: false }),
    S("First launch: learn", (u) => go(u, "learn"), "Lessons to read; optional. Go back Home and press Play to start.", { storage: false }),
    S("Story opens", async (u) => { await press(u, "Play"); }, "A hero has been made for you. Press Sound the crisis alert to find out what tonight's trouble is. Writing in the balloon is optional.", { storage: false }),
    S("Choose the alert", async (u) => { await press(u, "Play"); await press(u, "Sound the crisis alert"); }, "Pick for me if unsure; the app then rolls what the trouble is.", { storage: false }),
    S("The alert", async (u) => { await steps(u, "Play", "Sound the crisis alert", "City incidents"); }, "This is tonight's trouble. Press Make the event check. The location buttons are optional.", { storage: false }),
    S("Alert put off", story, "The trouble is known. Next is Make an event check. Ask the oracle and writing are optional."),
    /* ---- event checks: every kind of result */
    S("Event check: quiet", quiet, "Nothing extra happened. Press Take on a crisis to start dealing with the trouble."),
    S("Event check: worse", (u) => event(u, [2, 2]), "One new bad thing happened and the crisis level went up by 1. Carry on with Take on a crisis."),
    S("Event check: much worse", (u) => event(u, [1, 1]), "Two new bad things happened and the crisis level went up by 2. Carry on with Take on a crisis."),
    S("Event check: lucky", (u) => event(u, [6, 6]), "Something good happened (an opportunity). Use it in the story, then Take on a crisis."),
    S("Before taking it on", async (u) => { await quiet(u); await press(u, "Later"); }, "Press Take on the crisis. The other two are optional extras."),
    /* ---- taking the crisis on */
    S("How close is it", engage, "Pick for me if unsure. Otherwise choose how long until the danger strikes: the lower ones are nearly here."),
    S("Name the objective", objective, "One goal for the whole crisis. A goal is already filled in: press OK to take it, or change it. Not now skips it."),
    S("How far is the goal", named, "Pick how hard the goal is: further away takes longer and pays more karma. Manageable is a good first choice."),
    /* ---- the core loop */
    S("The main story screen", playing, "Choose what the hero does: one of the four cards. All are valid. The goal line shows how far the goal is; the button under the cards closes the crisis once the story says the danger is dealt with. The balloon is for writing, optional.", { ask: "What does each of the four big buttons do, and how would you ever finish this crisis?" }),
    S("Writing a line", async (u) => { await playing(u); await u.tap("balloon"); }, "Tap a ready line or type your own, then Write it; or Not now to skip. It changes no rules."),
    S("The menu", async (u) => { await playing(u); await press(u, "Menu"); }, "Extras. Stop for tonight pauses and saves; the X closes.", { ask: "You have to go to bed now. Which button do you press?" }),
    S("The story so far", async (u) => { await playing(u); await menu(u, "Story so far"); }, "A record to read. Nothing to do; the X closes it."),
    S("The timers board", async (u) => { await playing(u); await menu(u, "Timers & crises"); }, "Shows what is running: how near the danger and the goal are. Nothing must be pressed; the X closes it."),
    S("Which attribute", async (u) => { await playing(u); await press(u, "Try something risky"); }, "Pick the attribute that fits what the hero is trying; open it and press Roll."),
    S("One attribute opened", async (u) => { await playing(u); await steps(u, "Try something risky", "INTUITION"); }, "Press Roll INTUITION if the examples fit what the hero is doing."),
    /* ---- rolls: every kind of result */
    S("Roll: it worked", (u) => roll(u, [6, 3, 2, 4, 5, 3, 2, 4, 5, 3, 2, 4]), "One 6, so it worked. Press Done and go on with the story."),
    S("Roll: it worked very well", (u) => roll(u, [6, 6, 6, 3, 2, 4, 5, 3, 2, 4, 5, 3]), "It worked, and better than needed: add an extra good effect to the story in your own words. Press Done."),
    S("Roll: it failed", (u) => roll(u, [3, 2, 4, 5, 1, 3, 2, 4, 5, 3, 2, 4]), "No 6, so it failed. Push: try again to try again at a risk (each 1 costs Resolve), or Done to accept and say what goes wrong."),
    S("Roll: pushed and failed again", async (u) => { await roll(u, [3, 2, 4, 5, 1, 3, 2, 4, 5, 3, 2, 4]); await faces(u, [2, 1, 3, 4, 5, 2, 3, 4, 5, 2, 3]); await press(u, "Push: try again"); }, "It failed for good and cost stress (Resolve) for each 1. Press Done; say what goes wrong; the story goes on."),
    S("After a failed roll", async (u) => { await roll(u, [3, 2, 4, 5, 1, 3, 2, 4, 5, 3, 2, 4]); await press(u, "Done"); }, "It failed and the story goes on: write what goes wrong if you like, then choose any of the four moves."),
    /* ---- moves and timers */
    S("Something else", async (u) => { await playing(u); await menu(u, "Something else"); }, "Pick the line that matches what just happened in the story.", { ask: "Your hero has just found an important clue about the goal. Which line do you press?" }),
    S("Are enemies near", async (u) => { await playing(u); await press(u, "Move somewhere new"); }, "Yes only if hidden enemies could be about; No is the simple answer."),
    S("The clock did not move", async (u) => { await playing(u); await press(u, "Move somewhere new"); await faces(u, all(3)); await press(u, "No", { exact: true }); }, "The danger did not get closer. Press OK and choose the next move."),
    S("The clock moved closer", async (u) => { await playing(u); await press(u, "Move somewhere new"); await faces(u, [6, 3, 2, 3, 4, 5]); await press(u, "No", { exact: true }); }, "The danger is one step closer. Press OK and hurry."),
    S("The danger strikes", async (u) => { await playing(u); await press(u, "Move somewhere new"); await faces(u, [6, 6, 6, 6, 6, 6, 3, 4, 3, 4, 3, 4]); await press(u, "No", { exact: true }); }, "The danger has happened and the crisis level rose. Say what it does in the story; press OK; the game is not over.", { ask: "Is the game over? What do you do now?" }),
    // Found by a beginner playing (2026-12-25): the one big button here did nothing when pressed.
    S("After the danger strikes", async (u) => { await playing(u); await press(u, "Move somewhere new"); await faces(u, [6, 6, 6, 6, 6, 6, 3, 4, 3, 4, 3, 4]); await press(u, "No", { exact: true }); await press(u, "OK"); }, "The first danger has struck; say what it did. Then See what happens next, or close the crisis if it is dealt with.", { ask: "What did the danger do, and what do you do now?" }),
    S("Goal: a 1 cancels the 6", (u) => milestone(u, [6, 1, 4, 5, 3, 3, 3, 3]), "The 1 cancelled the 6, so the goal did not move. Press OK and try again later.", { ask: "You rolled a 6. Why did nothing happen?" }),
    S("Goal: no progress", (u) => milestone(u, [3, 2, 4, 5, 3, 3, 3, 3]), "The goal did not move. Press OK and try something else."),
    S("Goal: closer", (u) => milestone(u, [6, 2, 4, 5, 3, 3, 3, 3]), "The goal is a step closer. Press OK and carry on."),
    S("Goal: pushed back", (u) => milestone(u, [1, 1, 4, 5, 3, 3, 3, 3, 3, 3]), "The goal moved a step further away and gives a new problem to deal with first. Press OK."),
    S("Goal: reached", async (u) => { await reached(u); }, "The goal is reached. Press OK, then Claim the karma."),
    S("Goal reached: back in the story", async (u) => { await reached(u); await press(u, "OK"); }, "Press Claim the karma to bank the reward."),
    S("Someone is hiding", async (u) => { await playing(u); await press(u, "Move somewhere new"); await press(u, "Yes"); }, "Choose how near the hidden enemies already are; All clear is the start for a place that seems safe."),
    /* ---- a fight */
    S("Fight: is anyone with you", async (u) => { await playing(u); await press(u, "Start a fight"); }, "No, just me, unless a group is fighting beside the hero."),
    S("Fight: choose the enemy", foes, "Pick who the hero is fighting, or Pick for me to let the app choose."),
    S("Fight: your turn", heroTurn, "It is the hero's turn: press the attack card (or a power). End the fight stops the fight."),
    S("Fight: how to attack", async (u) => { await heroTurn(u); await press(u, `${await heroName(u)} attacks`); }, "Slugfest is a punch up close; Shooting is from a distance. Pick one."),
    S("Fight: does the enemy block", async (u) => { await heroTurn(u); await press(u, `${await heroName(u)} attacks`); await press(u, "Slugfest"); }, "The player decides for the enemy; Let the app choose is the easy, fair choice."),
    S("Fight: you hit", (u) => heroHits(u, [6, 6, 3, 2, 4, 5, 3, 2, 4]), "The hit landed. Choose an extra effect if offered, then Apply the damage. Ignore this hit is only for when the story stops the blow: then the enemy loses nothing."),
    S("Fight: you miss", (u) => heroHits(u, all(3)), "The attack missed. Push to try again at a risk, or Done."),
    S("Fight: the enemy's turn", foeTurn, "It is the enemy's turn: press Let the app play their turn. You then choose how your hero defends."),
    S("Fight: do you block", async (u) => { await foeTurn(u); await faces(u, [2]); await press(u, "Let the app play"); }, "Blocking usually helps; it uses a quick action. No defence saves the action."),
    S("Fight: you are hit", (u) => foeHits(u, [6, 3, 2, 4, 5, 3, 2, 4]), "The hero was hit. The heading says what it costs (nothing, if armour stopped it). Press the button to go on."),
    S("Fight: everyone has acted", async (u) => { await heroTurn(u); await press(u, "Wait this turn"); await press(u, "Covert Operative waits"); }, "Press Next round."),
    S("Fight: you are down", broken, "The hero is out of the fight. Press Your side is down: carry on. The game is not over.", { ask: "Is your hero dead? Is the game over?" }),
    S("After you went down", async (u) => { await broken(u); await press(u, "Your side is down"); }, "The hero is back up with some Health and has an injury; the story goes on. A few hours' rest (a long social scene, or Head home) restores the rest.", { ask: "How does your hero get better?" }),
    S("Fight: ending it", async (u) => { await heroTurn(u); await press(u, "End the fight"); }, "End the fight stops it; Keep fighting goes back to it."),
    /* ---- ending */
    S("Closing the crisis", resolveAsk, "Press Close the crisis if the danger is dealt with. Not yet goes back."),
    S("The crisis is closed", resolved, "The crisis is over. Press Play a quiet scene to recover."),
    S("The social scene: how long", async (u) => { await resolved(u); await press(u, "Play a quiet scene"); }, "Either is right; a few hours' rest heals everything."),
    S("The social scene", async (u) => { await resolved(u); await steps(u, "Play a quiet scene", "A brief scene"); }, "Imagine or write a short quiet scene; the recovery is already done. Press Done."),
    S("After the social scene", socialDone, "The crisis is over. Press Head home to finish and rest."),
    S("Heading home", homeAsk, "Press Rest and recover to finish the session."),
    S("The session is closed", closed, "The session is finished and saved. Press the button to close; spending karma is optional."),
    S("The end of the issue", ended, "The story is finished and saved. Stop here, read it back, or start the next issue.", { ask: "Is the game saved? Can you close the app now?" }),
    S("Reading it back", async (u) => { await ended(u); await press(u, "Read this issue"); }, "The written record of the story. Open the session heading to read it; nothing must be done."),
    S("Stopping half way", async (u) => { await playing(u); await steps(u, "Menu", "Stop for tonight"); }, "Press Stop here: everything is kept for next time."),
    S("Stopped half way", stopped, "The game is saved in the middle of the crisis; close the app and carry on another day.", { ask: "Is the crisis finished? What happens when you open the app tomorrow?" }),
    /* ---- another day */
    S("Another day: crisis still open", async (u) => { await stopped(u); await another(u); }, "Press the big Carry on button: the same crisis goes on from where it stopped."),
    S("Another day: back in the story", async (u) => { await stopped(u); await another(u); await press(u, "Carry on"); }, "Same crisis as before. Pick any move to carry on.", { ask: "What was happening in the story when you stopped?" }),
    S("Another day: all finished", async (u) => { await ended(u); await another(u); }, "Last crisis is over. Press Start issue #2 for a new one."),
    S("Spending karma", async (u) => { await reached(u); await press(u, "OK"); await press(u, "Claim the karma"); if (await press(u, "Play a quiet scene", { optional: true })) await steps(u, "A brief scene", "Done"); await steps(u, "The danger is dealt with", "Close the crisis", "Play a quiet scene", "A brief scene", "Done", "Head home", "Rest and recover", "Spend karma"); }, "Karma buys improvements between sessions; one point is usually too little yet, so close it."),
    /* ---- new or reworked on the way (v102) */
    S("What the numbers mean", async (u) => { await playing(u); await u.eval(() => document.querySelector(".vn-meter").click()); }, "Explains Health, Resolve and the danger numbers. Press Got it to go back."),
    S("How do I play", async (u) => { await playing(u); await menu(u, "How do I play"); }, "The whole game in a few lines. Read it, then go back to the story."),
    S("Roll: pushed and it worked", async (u) => { await roll(u, [3, 2, 4, 5, 1, 3, 2, 4, 5, 3, 2, 4]); await faces(u, [6, 1, 3, 4, 5, 2, 3, 4, 5, 2, 3]); await press(u, "Push: try again"); }, "It worked after all, and it cost some Resolve (one for each 1). Press Done."),
    S("Fight: a hit gets through", async (u) => { await foeTurn(u); await u.eval(() => { const k = "invincible:combat", c = JSON.parse(localStorage.getItem(k)); c.combatants.find((x) => x.side !== "hero").slugfest = 9; localStorage.setItem(k, JSON.stringify(c)); }); await go(u, "home"); await go(u, "story"); await press(u, "Let the app play"); await faces(u, [6, 3, 2, 4, 5, 3, 2, 4]); await press(u, "No defence"); }, "The hero is hit and loses Health. Press the button to go on; the fight continues."),
    S("Fight: after being hit", async (u) => { await foeHits(u, [6, 3, 2, 4, 5, 3, 2, 4]); await press(u, "Lose ", { optional: true }) || await press(u, "Apply", { optional: true }) || await press(u, "Carry on"); }, "The enemy's turn is over. It is now the hero's turn, or the next round."),
    S("Fight: won", async (u) => { await heroTurn(u); await u.eval(() => { const k = "invincible:combat", c = JSON.parse(localStorage.getItem(k)); const f = c.combatants.find((x) => x.side !== "hero"); f.health = 1; f.armor = 0; localStorage.setItem(k, JSON.stringify(c)); }); await go(u, "home"); await go(u, "story"); await press(u, `${await heroName(u)} attacks`); await press(u, "Slugfest"); await press(u, "Weapon", { optional: true }); await faces(u, [6, 3, 2, 4, 5, 3, 2, 4]); await press(u, "No defence"); await press(u, "No, just", { optional: true }); await press(u, "Apply"); }, "The enemy is out of the fight: the hero won. Press The fight is won: carry on."),
    S("After the fight", async (u) => { await broken(u); await press(u, "Your side is down"); await faces(u, [3, 3, 3, 3, 3, 3, 4, 3, 4]); await press(u, "See what the danger did"); }, "Time passed during the fight; this says whether the danger came closer. Press OK."),
    /* ---- every other screen */
    S("Home with a hero", (u) => go(u, "home"), "Press the big Continue button to go back into the story."),
    S("Hero: overview", sheetTab(0), "The hero's numbers. Nothing has to be done."),
    S("Hero: powers", sheetTab(1), "What the hero can do. Use is for playing a power during the story."),
    S("Hero: talents and gear", sheetTab(2), "Special knacks and belongings. Nothing has to be done."),
    S("Hero: notes", sheetTab(3), "Free notes; optional."),
    S("Hero: roll button", async (u) => { await go(u, "sheet"); await u.tap("roll-fab"); await u.wait(300); }, "Pick the attribute that fits what the hero tries, then Roll."),
    S("Journal", (u) => go(u, "journal"), "The written record of the story. Nothing has to be done."),
    S("Solo board", (u) => go(u, "solo"), "The whole game on one page. The step card at the top says what is next."),
    S("Action board", (u) => go(u, "combat"), "Only for fights; none is running."),
    S("More", (u) => go(u, "more"), "Other parts of the app, all optional."),
    S("Heroes and team", (u) => go(u, "heroes"), "Choose or add a hero; optional. Delete removes a hero for good."),
    S("Rules", (u) => go(u, "rules"), "Look things up; optional."),
    S("Compendium", (u) => go(u, "compendium"), "A list of enemies and people to look up; optional."),
    S("Learn", (u) => go(u, "learn"), "Lessons; optional."),
    S("Settings", (u) => go(u, "settings"), "Switches; nothing has to change. The wipe buttons delete things."),
    S("Make a hero", (u) => go(u, "create"), "Press Build one for me to get a finished hero, or fill in nine steps."),
    S("Make a hero: last step", async (u) => { await go(u, "create"); await steps(u, "Build one for me", "Roll me a hero"); }, "Change the name if wanted, then press Create hero."),
    /* ---- what the 36 fixes added or reworded (v104) */
    S("Fight: badly hurt", (u) => deathBlow(u, 6), "The hero is dying. The only thing to do is press Try to save: one roll, one try, one 6 saves them.", { ask: "What happens if you press the big card? How many tries do you get?" }),
    S("Fight: badly hurt, saved", async (u) => { await deathBlow(u, 6); await faces(u, [6, 3, 2, 4, 5, 3, 2]); await press(u, "Try to save"); await press(u, "Done", { optional: true }); }, "The hero lives but is still out cold. The fight is lost; carry on with the story."),
    S("The hero dies", async (u) => { await deathBlow(u, 6); await faces(u, all(3)); await press(u, "Try to save"); await press(u, "Done", { optional: true }); }, "The hero died. Press Say goodbye to end this issue; everything written is kept.", { ask: "Can this hero still be played?" }),
    S("After the hero dies", async (u) => { await deathBlow(u, 6); await faces(u, all(3)); await press(u, "Try to save"); await press(u, "Done", { optional: true }); await press(u, "Say goodbye"); }, "This hero's story is over. Press Play another hero to choose or make the next one."),
    S("Another hero's fight", async (u) => { await heroTurn(u); await second(u); }, "Someone else's fight is still going. Go back to that hero to finish it, or start fresh with this one."),
    S("Another hero's crisis", async (u) => { await playing(u); await second(u); }, "The trouble belongs to another hero. Start fresh for new trouble, go back to that hero, or take it on."),
    S("Fight: stuck", async (u) => { await heroTurn(u); await u.eval(() => { const C = "invincible:combat", c = JSON.parse(localStorage.getItem(C)); const h = c.combatants.find((x) => x.side === "hero"); h.conditions = { immobilised: true }; h.trap = { quick: true, penalty: 0 }; localStorage.setItem(C, JSON.stringify(c)); const H = "invincible:characters", l = JSON.parse(localStorage.getItem(H)); l.find((x) => x.id === h.refId).state.conditions = { immobilised: true }; localStorage.setItem(H, JSON.stringify(l)); }); await go(u, "home"); await go(u, "story"); }, "The hero is stuck and cannot attack. Press the card to break free first."),
    S("Fight: which power", async (u) => { await heroTurn(u); await press(u, "Use a power"); }, "Pick a power. Each line says whether it uses the turn."),
    S("Rules: chases", (u) => go(u, "rules/chases"), "The app does not run chases. The list says how to play one by hand."),
  ],
};

module.exports = { understand };
