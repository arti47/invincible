# Test report — app v103, 28 December 2026

## 1. What was tested, and how

The app at v103, following `docs/game-app-testing-guide.md`: the 84-test checklist (part A), a newcomer
sweep pressing buttons by their visible words (C), two fresh first-time AI readers on 44 screens in the
order a new player meets them (D), and a check of every rule the app applies against the rules text it
carries (E). Devices: Chromium pretending to be a phone (390 and 320 wide), a tablet both ways and a
desktop, in the light, dark and Golden Age themes. **Not done:** the game played together (B), and any real
phone. **Nothing in the app was changed.**

"Seen" means it was made to happen in the running app. "Code" means it was read, not run.

## 2. What failed, ranked

"Test type" is the kind from the guide's Part 2 that would catch it; no failure below has a check today.

### Lost work

| # | Test | What a player sees | Where | Smallest fix | Test type |
|---|---|---|---|---|---|
| 1 | B2 | **A blow disappears if the phone reloads the app.** You are hit for "Lose 4 Health"; the page reloads before you press it; Health stays 12 and the enemy's turn is used up. The same happens to your own hit on an enemy. Seen. | `story.js` (`pending`), `combat.js:305` | Save the waiting result; show it again on opening | Flow: reload |
| 2 | B7 | **The backup file leaves out the solo game.** Loading it on a new phone gives the hero and journal, but no crisis, danger clock, goal or settings. Seen. | `store.js:277` | Put the solo board and settings in the backup | Flow: backup on a clean device |
| 3 | B2 | **A half-built hero is lost** if you reload, or leave and come back: step 9 returns to step 1 empty. Phone Back does this too. Seen. | `wizard.js:20` | Save the unfinished hero | Flow: reload |
| 4 | B2 | **A half-written story line is lost** on reload. Seen. | `story.js:37` | Save the text as it is typed | Flow: reload |
| 5 | A5, F3 | **When the phone's storage is full**, a move shows only a small technical message and is not saved. The journal and the dice log fail with no message at all. Seen. | `store.js`, `journal.js` | One plain message: not saved, make a backup | Flow |
| 6 | B7 | **Deleting a hero or loading a backup with Replace can't be undone**, and Merge silently brings only the heroes. Delete does say so first. Seen / code. | `store.js:93` | Offer Undo; say what Merge brings | Flow |

### Stops play or goes wrong between heroes

| # | Test | What a player sees | Where | Smallest fix | Test type |
|---|---|---|---|---|---|
| 7 | A7, E5 | **A dead hero wakes up.** On "You're dead", *Your side is down: carry on* gives back 4 Health and says the injury "heals by itself". A dying hero wakes too, still "You die unless stabilised", with no button for that in the story. Seen. | `combat.js:1239`, `:1252` | Needs rules question Q1 first | Player; referee |
| 8 | B1 | **Switching hero in a fight shows the other hero's fight and turn**; the two buttons to take over or start fresh are missing. A deleted hero goes on fighting. Seen. | `story.js`, `store.js:93` | Tie the fight to its hero | Flow: switch player |
| 9 | B1 | **The wrong hero gets paid.** Target-Lock reached the goal and closed the crisis; after switching, Bee pressed *Head home* and got the 2 karma. Moves made by one hero can also land in the other's journal. Seen. | `solo.js:326`, `:888` | Pay and record for the hero who started it | Flow: switch player |
| 10 | A3, A4 | **Advancing time after an encounter has its own copy of the danger clock.** When the danger strikes there, the story drops back to step 3 and shows old technical wording. Seen. | `solo.js:2738` | Use the one shared clock | Flow |
| 11 | A6 | **The next issue starts with the last one's leftovers**: old place, old answer, old allies. Seen. | `solo.js:326` | Clear them on going home (allies: ask) | Flow |

### Rules applied wrongly (against the rules text in the app)

| # | Test | What a player sees | Where | Smallest fix | Test type |
|---|---|---|---|---|---|
| 12 | E3 | **STUN and AFFLICTION hurt the target.** The text says they do no damage; the app takes 3 Health. They also work when armour stops them, STUN gives no PRESENCE roll to resist, and five extra effects are offered where only one is allowed. Seen. | `combat.js:395`, `:540` | Follow the power's own text | Referee |
| 13 | E2 | **Your injuries don't count when you block or dodge.** FIGHTING 7 with −2 still rolls 7 dice. Seen. | `combat.js:376` | Use the injured number | Referee |
| 14 | E2 | **Afflicted (−3 dice) set on a fighter in a fight does nothing.** Seen. | `combat.js:422` | Apply it | Referee |
| 15 | E2 | **Fire never hurts the hero.** "Takes 6 fire damage", Health unchanged. Seen. | `combat.js:1000` | Use the normal damage path | Referee |
| 16 | E5 | **Five extra effects do nothing or only part**: Bang Heads, Deadly Hit and Disarm do nothing; Suppressed only sets a mark nothing reads (code); Knockback moves but never hurts. Trick Shot looks the same (code). Stun gives no PRESENCE roll (code). | `combat.js:617`–`664` | Do it, or say "you tell this part" | Referee |
| 17 | E3 | **Powers that cost Resolve are free at 0 Resolve.** Seen with QUICKNESS. | `power-automation.js:183` | Refuse, and say why | Referee |
| 18 | E5 | **BARRIER says "Armor 3 active"** but armour stays as it was. Seen. | `power-automation.js:126`, `derived.js:108` | Count it | Referee |
| 19 | E5 | **Wrecking a zone promises extra dice** that the next attack doesn't get. Seen. | `roller.js:206` | Pass the bonus on | Referee |
| 20 | E3 | **Indomitable is not offered when pushing an attack**, only on powers. Code. | `power-automation.js:257` | Offer it there too | Referee |

### Confusing

| # | Test | What a player sees | Where | Smallest fix | Test type |
|---|---|---|---|---|---|
| 21 | G7 | **Cancel doesn't cancel.** Closing "Weapon?" still attacks. Closing the "Could enemies be around?" or "Who is your hero up against?" question carries on: the clock rolls, or a fight starts with nobody in it. Seen. | `combat.js`, `solo.js` | Cancel goes back, nothing used | Flow |
| 22 | J2 | **"Not sure? Pick this" can choose Rognarr**, who won all 960 simulated fights against 48 random heroes, in about 2 rounds (a simple punch-only model). Nothing says which enemies are hard. Both readers asked. | `solo.js:2646` | Mark enemies easy / hard; pick a fair one | Player |
| 23 | E6 | **Shooting is offered with nothing to shoot with.** Nine 6s, then "Rokk's armor stops it all"; Rokk has no armour. Seen. | `combat.js` | Hide it, or say "you have nothing to shoot with" | Player |
| 24 | C9 | **A quick double tap answers the next question.** On *The danger is dealt with*, the second tap closes the crisis; a fast triple press opens three copies. Seen. | `ui.js` | Ignore taps for a moment after a dialog opens | Player |
| 25 | F3 | After a reload, **an enemy's good roll reads "It worked, and more… What good thing happens as well?"** Seen. | `story.js`, `plain.js` | Use the enemy wording | Text |
| 26 | B4 | **Damage typed on the fight board isn't written in the journal.** Seen. | `combat.js` | Write a line | Flow |
| 27 | G2, C9 | **Phone Back changes the screen but leaves the question open on top.** Seen. | `ui.js` | Back closes the question | Flow |
| 28 | E5 | **Injuries say "heals by itself in a few weeks"** but stay until you press *Healed* on the hero page. Code. | `combat.js:1252` | Say so, or Q2 | Text |
| 29 | F10 | Readers' shared complaints, below. | several | Reword | Readers |
| 30 | J4 | **Chases are explained but can't be played**; only the obstacle table exists. Code. | — | Say "not built", or build later | Coverage |

**What the two readers said.** 44 screens each. Nobody was stuck or asked for help, and the lowest sureness
was 72% (below 70% counts as unsure). Marks: 0 stuck, 0 guessed, 39 rough, 5 clear (choosing the alert, how far the
goal is, the clock moving closer, what the danger did, being hit). What one or both of them raised:

- *I got closer to my goal*: when may I press it, and does it roll dice?
- On the push screen after a failure, "Say what goes wrong", but there is no box there.
- Bang Heads, Knockback, Trap, Deadly Hit: no word on what they do.
- Which attack suits my hero? No dice numbers are shown.
- *End the fight*: do I win, lose or run?
- "Unconscious for a few days", yet my hero is on their feet.
- "You can spend them now" (karma), with no button and no total.
- Karma list: what is my rank's maximum, and what can I afford?
- Code-like lines: "Focus D66 34 · detail 2D6 + crisis level = 8 (2-10)"; loose words like "Escape Device".
- "Quick action", "Rep 2", "Global Guardian", "stress" and the little dial have no explanation there.
- *Looming* and *Imminent* feel the same.
- *Stop* (timers): does it stop the danger, or only the clock?

### Polish

| # | Test | What a player sees | Where |
|---|---|---|---|
| 31 | G4 | Dark theme: "Complication" on the newspaper clipping is orange on cream (contrast 1.6). Seen. | `styles.css` |
| 32 | F4 | "Thugs (1 minions)". Seen. | `combat.js` |
| 33 | G3 | Two bright buttons on the solo board, the fight board and the first hero-making screen; five on Learn. Seen. | several |
| 34 | F8 | 90 words before the first button when closing a crisis; 62 when ending a fight. Seen. | `solo.js`, `combat.js` |
| 35 | C7, B2 | *Undo* is gone after a reload. Seen. | `store.js` |
| 36 | H1 | Online play is switched off, so nobody meets this: joining by code would be refused by the server rules, and fights are not sent to other phones. Code. | `database.rules.json`, `sync.js` |

## 3. Can't tell from here

| What | What would settle it |
|---|---|
| A long real session: is it fun, clunky, clear? (K1, D1, D2) | Playing it together (part B) |
| Status bar, autofill, keyboard timing, pinch, saving the backup file (G2, K8) | A real phone |
| Two phones at once (B8, H1–H6) | A live Firebase project |
| Numbers against the printed page (E7, E8) | The book; you have said page numbers aren't needed |
| An old installed version meeting a new one on a real phone (G11) | A real phone at the next release |

## 4. All 84 tests

✔ pass · ✘ fail (finding number) · ? can't tell

| Section | Result |
|---|---|
| **A** Can it be played | ✔ A1 a whole issue plays with on-screen buttons · ✔ A2 story and fight board show the same fight · ✘ A3 (10) · ✘ A4 (10) · ✘ A5 (5, 7) · ✘ A6 (11) · ✘ A7 (7) |
| **B** What it remembers | ✘ B1 (8, 9) · ✘ B2 (1, 3, 4) · ✔ B3 · ✘ B4 (26) · ✔ B5 "stop asking" lasts one crisis · ✔ B6 karma shows on Head home and the hero page · ✘ B7 (2, 6, 8) · ? B8 |
| **C** Order and timing | ✔ C1 · ✔ C2 newest result is the scene · ✔ C3 · ✔ C4 names whose turn it is · ✔ C5 · ✔ C6 fight conditions clear at the end · ✘ C7 (35) · ✔ C8 · ✘ C9 (24, 27) |
| **D** Guiding a newcomer | ? D1 · ? D2 · ✔ D3 · ✔ D4 · ✔ D5 · ✔ D6 the player decides when it is over · ✘ D7 (30) · ✔ D8 ideas to tap · ✘ D9 (7) |
| **E** Rules | ✔ E1 · ✘ E2 (13–15) · ✘ E3 (12, 17, 20) · ✘ E4 (12, 7) · ✘ E5 (16, 18, 19, 28) · ✘ E6 (23) · ? E7 · ? E8 · ✔ E9 · ✔ E10 but it does not cover the fight rules above |
| **F** Words | ✔ F1 · ✔ F2 on the story screens · ✘ F3 (25) · ✘ F4 (32) · ✔ F5 · ✔ F6 no leaked code words on any screen · ✔ F7 · ✘ F8 (34) · ✔ F9 · ✘ F10 rough, not stuck (29) |
| **G** Layout and device | ✔ G1 nothing spills at any size · ✔ G2 text boxes 16px or larger; rest ? · ✘ G3 (33) · ✘ G4 (31) · ✔ G5 · ✔ G6 · ✘ G7 (21) · ✔ G8 · ✔ G9 · ✔ G10 · ✔ G11 page and code are both fetched fresh · ✔ G12 but slow: 25 seconds on a very slow line, 1.2 MB; works offline afterwards |
| **H** Several devices | ? H1 (36) · ? H2 · ? H3 · ? H4 · ? H5 · ? H6 online play is off |
| **J** Content | ✔ J1 the first suggested goal is the crisis itself · ✘ J2 (22) · ✔ J3 · ✘ J4 (30) · ✘ J5 (28) |
| **K** How we test | ? K1 · ✘ K2 many checks call functions, which is how the fight rules slipped by · ✔ K3 · ✔ K4 · ✔ K5 · ✔ K6 · ✔ K7 below · ? K8 no list yet |

Passes in B3, C1, C3, C5, C8, E1, F5, F7, F9, G5, G6, G8–G10 and J3 rest on reading the code, the existing test
suite and what was seen in passing. No new test was written for them.

**My own mistakes while testing (K7):** I first counted the Golden Age theme as unreadable; the pictures showed it is
fine. My first fight simulation read armour wrongly and was redone. Three check scripts got stuck or pressed the
wrong button and were rerun.

### This game's words for the guide's examples

| Guide | Here |
|---|---|
| Hero, roster | Hero; Heroes & team |
| Endurance, Hope, Shadow | Health, Resolve, critical injuries; karma |
| Attribute TN, Parry | Dice pool, highest Health and Resolve, Slugfest damage, Armor |
| Journey → place → Fellowship | The six Crisis steps: alert, event check, take it on, play, quiet scene, head home |
| Council, Endeavour, Battle | Fight, challenge, encounter, quiet scene, chase |
| Oracle, tables, foe suggester | Yes/no and complex answers, places, crisis events, *Pick for me* |
| Foe, Fell ability | Enemies, powers, minions, huge creatures |
| Rune, Eye, ✦ | 6s (success and extra effects) and 1s (cost Resolve after a push) |
| Wounded, Dying, Miserable | Broken, dying, stressed out, stunned, afflicted, immobilised, on fire |
| Chronicle | Journal |
| Loremaster, table play | GM screen; one device passed round |
| Strider Mode, Moria Mode | Crisis Mode; family-friendly injuries |

## 5. Rules

**Checked by the bots' referee and matching (24):** dice pool and its minimum, D6 faces, one 6 succeeds, extra
effects per extra 6, push, when you may push, second push, opposed rolls, armour, Health and Resolve limits,
how both are worked out, attribute limits, hero-building budget and limits, recovery, no push at 0 Resolve,
initiative, minions, event check, crisis clock, goal clock, crisis level, karma floor, session karma. The bots
have not played all of these beside the conditions in findings 12–20.

**Gap, the referee doesn't check it yet (11, plus the fight rules):** help, Slugfest damage, critical injury roll, rally, huge creatures,
ally clock, encounter clock, crisis event band, yes/no answers, goal karma, solo recovery — these have ordinary
tests — and conditions, extra effects and powers in a fight, where findings 12–20 are.

**Can't tell (2):** one full and one quick action a turn is left to the player; and the story itself.

### Questions for you

- **Q1.** *What the app does:* a solo hero whose injury says "You're dead", or "You die unless stabilised", wakes up after the
  fight. *What I think the book says:* 12 or more is death; 10 and 11 kill unless someone stabilises you, one try only.
  *Screen:* the story after a lost fight. *Question:* in solo play, should the hero really die, or should the story carry on?
- **Q2.** *What the app does:* an injury stays until you press *Healed*. *What I think the book says:* it heals after the printed
  time. *Screen:* Hero. *Question:* does time passing between issues heal injuries, or do you decide?
- **Q3.** *What the app does:* its hint says armour does not stop fire. *What the rules text in the app says:* "armor applies
  normally" to a fire in a zone. *Screen:* fight board, new round. *Question:* does armour count when a hero is alight?
- **Q4.** *What the app does:* a power that isn't an attack doesn't use up the turn in a fight. *What I think the book says:* most need
  a full or a quick action. *Screen:* fight, *Use a power*. *Question:* should the app use up the turn?

## 6. Fixes made

All 36, in version v104. Your two answers were followed: a hero's death goes **by the book**, and the
rules page **says plainly** that the app does not run chases.

Every fix that can be played is played by `tests/fixes.js`, on a phone-sized screen, by tapping the
visible words. Each of those checks was also run against v103, to show that it fails without the fix.

| # | What happens now |
|---|---|
| 1 | A result you have not answered comes back after the app closes: hits, misses and ordinary rolls, with the second try still on offer. |
| 2, 6 | A backup holds the whole game: crisis, goal, danger clock and settings. Merge says what it brings. Deleting a hero and loading a backup can be undone. |
| 3, 4 | A half-made hero and a half-written line are saved as you go. The line stays with the hero it was written for. |
| 5 | A full phone says so in plain words and offers a backup. |
| 7 | A dying hero gets the book's one try, as a card in the story. If it fails, or the injury says dead, the story ends there and another hero steps up. |
| 8, 9 | A fight or a crisis belongs to the hero who started it. Another hero is offered the choice to go back to it or to start fresh, and cannot collect the first one's karma. Each hero writes in their own journal session. |
| 10, 11 | One danger clock everywhere. Going home clears the old place and the old answer, and asks if your allies stay. |
| 12–20 | The fight follows the rules text in the app: STUN and AFFLICTION do no damage and can be stopped by armor or shaken off; injuries, afflictions, fire, shields, wrecked zones and Resolve costs all count; every extra effect does what it says; a trapped fighter can break free. |
| 21, 24, 27 | Cancel and Back change nothing. A quick double tap no longer answers the next question. |
| 22, 23 | Each enemy says how hard it looks for your hero, and "Pick for me" picks a fair one. Shooting is offered only with something to shoot. |
| 25, 26, 32 | An enemy's roll reads as the enemy's. Damage given on the fight board is in the journal. One minion is "1 minion". |
| 28, 29, 34 | Reworded: injuries, karma, the clocks, the extra effects, closing a crisis, ending a fight. |
| 30 | The chase rule says the app does not run chases, and how to play one by hand. |
| 31, 33 | The clipping's label can be read in the dark. One bright button at a time. |
| 35 | Undo is still there after closing the app: in the story's menu and on Home. |
| 36 | The server rules now let a player join with a code. The app and README say that fights and dice stay on each phone. This was **not tested** against a real server: online play is off. |

Found on the way and fixed: a link to a rule opened the rules page at the top, not at the rule; and
a stuck hero could still punch or shoot by using a power, which the rules text does not allow.

Two new beginners read the 42 changed screens; four more read the ones reworded after that. In the
last reading of each screen nobody needed help, and the lowest sureness was 72% (the lessons page).

Three questions were settled from words the app already had: an injury stays until you press
*Healed*; armor counts against fire; a power used in a fight costs the action printed on it.
