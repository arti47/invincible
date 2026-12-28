/* UX tasks for `play-bots ux` (adapter.ux): what a person does, by visible label. The newbie plays
   each task three times on the same device (the app reopened in between, its data kept), so every
   task works both from a cold start (one "Play" button) and with a hero (the title screen's
   "Start issue #N" / "Continue issue #N" / "Carry on: <the crisis>"); u.attempt and u.sees() pick the right way in.     */

/** Into the story from wherever the app opened. */
async function openStory(u) {
  if (await u.sees("Menu")) return;                                  // already in the story
  if (await u.sees("Carry on: ")) return u.tap("Carry on: ");
  if (await u.sees("Keep playing")) return u.tap("Keep playing");
  if (await u.sees("Continue issue")) return u.tap("Continue issue");
  if (await u.sees("Start issue")) return u.tap("Start issue");
  if (await u.sees("Next issue")) return u.tap("Next issue");
  return u.tap("Play");
}

/** Get the story past the alert so its everyday moves are on screen. */
async function pastAlert(u) {
  if (!(await u.sees("Sound the crisis alert"))) return;
  await u.tap("Sound the crisis alert");
  await u.tap("Pick for me");
  if (await u.sees("Later")) await u.tap("Later");
}

const ux = {
  tasks: [
    { id: "first-issue", goal: "Open the app for the first time and start playing", budget: { taps: 2, seconds: 25 },
      async run(u) { await openStory(u); await u.expect("[data-bot=story-choice]", "The story offers a first move"); } },

    { id: "alert-and-event", goal: "Sound the crisis alert and make the event check", budget: { taps: 6, seconds: 40 },
      async run(u) {
        await openStory(u);
        if (await u.sees("Sound the crisis alert")) {
          await u.tap("Sound the crisis alert");
          await u.tap("Pick for me");
          await u.tap("Make the event check", { result: true });
        } else if (await u.sees("Make an event check")) await u.tap("Make an event check", { result: true });
        else if (await u.sees("Another event check")) await u.tap("Another event check", { result: true });
        else { await u.tap("Menu"); await u.tap("Drop this crisis, start a new one"); if (await u.sees("Start fresh")) await u.tap("Start fresh"); await u.tap("Sound the crisis alert"); await u.tap("Pick for me"); await u.tap("Make the event check", { result: true }); }
        await u.expect("[data-bot=event-check]", "The event check says what happened");
      } },

    { id: "first-roll", goal: "Roll one of your hero's attributes and see what happened", budget: { taps: 7, seconds: 40 },
      async run(u) {
        if (await u.sees("Done")) await u.tap("Done");              // a roll left unanswered comes back: answer it first
        if (await u.sees("Play")) { await u.tap("Play"); }
        if (await u.sees("Menu")) { await u.tap("Menu"); await u.tap("My hero"); }
        await u.tap("Roll");
        await u.tap("FIGHTING");
        await u.tap("Roll FIGHTING", { result: true });
        await u.expect("[data-bot=roll-result]", "The roll shows its dice and outcome");
      } },

    { id: "write-a-line", goal: "Write what your hero does in the story", budget: { taps: 7, seconds: 40 },
      async run(u) {
        await openStory(u);
        await pastAlert(u);
        await u.tap({ tag: "balloon" });          // the speech balloon: its question changes with the scene
        await u.type(".story-text", "She checks the rooftops first.");
        await u.tap("Write it");
        await u.expect(".vn-text.written", "The line appears in the story (the hero's own writing)");
      } },

    { id: "stop-for-tonight", goal: "Play a move, then stop for tonight and keep the crisis for next time", budget: { taps: 9, seconds: 50 },
      async run(u) {
        await openStory(u);
        await pastAlert(u);
        // Something has to happen before there is a sitting to stop (a reopened, untouched issue has none).
        if (await u.sees("Make an event check")) await u.tap("Make an event check", { result: true });
        else if (await u.sees("Make the event check")) await u.tap("Make the event check", { result: true });
        else if (await u.sees("Another event check")) await u.tap("Another event check", { result: true });
        if (await u.sees("OK")) await u.tap("OK");
        await u.tap("Menu");
        await u.tap("Stop for tonight");
        if (await u.sees("End it here")) await u.tap("End it here"); else await u.tap("Stop here");
        await u.expect("[data-bot=next-issue]", "The issue closes and says so (the issue-end splash)");
      } },

    { id: "build-a-hero", goal: "Make a hero of your own", budget: { taps: 6, seconds: 60 },
      async run(u) {
        if (await u.sees("Build my own hero")) await u.tap("Build my own hero");
        else { if (await u.sees("Menu")) { await u.tap("Menu"); await u.tap("Leave"); } await u.tap("More"); await u.tap("Create"); }
        await u.tap("Build one for me");
        await u.tap("Roll me a hero");
        await u.tap("Create hero");
        await u.expect("[data-bot=hero-hud]", "The new hero's sheet opens");
      } },
  ],

  // Words a newcomer won't know; the app's glossary explains them (.gloss-term).
  jargon: [
    { word: "push", plain: "re-roll the dice that missed, at a cost in stress" },
    { word: "stunt", plain: "an extra effect bought with each 6 beyond the first" },
    { word: "Resolve", plain: "mental staying power" },
    { word: "karma", plain: "points to improve your hero between sessions" },
    { word: "crisis level", plain: "how bad things have got (0–10)" },
    { word: "minions", plain: "a group of weak enemies counted as one" },
  ],
  explained: ".gloss-term",
  // The rulebook's own words (CLAUDE.md §3): the game has talents, not skills; Health and Resolve,
  // not hit points or sanity; karma, not experience points.
  terms: [
    { use: "Health", not: ["hit points", "HP"] },
    { use: "karma", not: ["experience points", "XP"] },
    { use: "talent", not: ["skill", "skills", "feat"] },
    { use: "Resolve", not: ["sanity", "willpower"] },
    { use: "attribute", not: ["ability score"] },
  ],
  result: "[data-bot=roll-result], [data-bot=event-check]",
  dialog: "[role=dialog]",
  nav: "nav",
  help: ".help-i",
  update: { sw: "service-worker.js", prompt: ".toast" },   // "Update available · Reload"
  screens: ["home", "story", "sheet", "rules", "settings", "journal", "more"],
  accept: [
    { kind: "no-primary", screen: "home", why: "The title screen's Play is the one yellow, filled button; the three others are outlined on a 55% dark scrim, which the checker counts as a fill." },
    { kind: "attention", screen: "story", why: "The latest beat (the crisis alert) is the scene by design (visual-novel stage); the next step sits directly under it." },
    { kind: "choice-overload", screen: "story", why: "Only with the story menu open: a menu lists its items; the scene itself offers 2–4 cards." },
    { kind: "out-of-thumb", why: "\"Skip to content\" is the standard skip link: off-screen (left: -999px) until it has keyboard focus." },
    { kind: "blocked", screen: "story", why: "Only with the story menu or the board open: a sheet covers the scene until it is closed (its own close control is on top)." },
  ],
};

module.exports = { ux };
