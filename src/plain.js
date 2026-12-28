// plain.js — the story's plain words: one question and a few ready-made lines per kind of moment.
//
// Every beat the app records can carry a `tag` saying what kind of moment it was. The story reads
// the tag to ask a question that fits, and offers short ideas to tap for anyone with no line of
// their own. App copy only — nothing here is a rule, and nothing here rolls anything.

import { el } from "./core.js";
import * as Journal from "./journal.js";

/** tag → { q: the balloon's question, ideas: lines to tap, kicker: the caption's small heading }. */
const MOMENTS = {
  start: { q: "Who is your hero, and where are they when this begins?",
    ideas: ["On a rooftop, watching the city.", "Fast asleep, until the phone buzzes.", "Halfway through an ordinary day at work."] },
  carryOn: { q: "Where is your hero right now, and what are they doing?",
    ideas: ["Right where we left them, catching their breath.", "Racing back toward the danger.", "Watching from a hiding place."] },
  alert: { kicker: "Trouble", q: "Where is your hero when the call comes in?",
    ideas: ["Close enough to hear the sirens.", "Across town, already running.", "At dinner, making an excuse to leave."] },
  quiet: { kicker: "All quiet", q: "Nothing new happens. What does your hero use the time for?",
    ideas: ["Taking a good look around.", "Getting people out of the way.", "Making a quick plan."] },
  worse: { kicker: "It gets worse", q: "What does your hero see happen?",
    ideas: ["A scream from the wrong direction.", "Smoke where there was none a minute ago.", "Everyone starts running at once."] },
  lucky: { kicker: "Good news", q: "What opening does your hero spot?",
    ideas: ["Someone here is willing to help.", "There is a way in that nobody is guarding.", "They left something behind."] },
  engaged: { kicker: "You step in", q: "What does your hero do first?",
    ideas: ["Heads straight for the danger.", "Gets the people out first.", "Looks for whoever started this."] },
  goal: { kicker: "Your goal", q: "How will your hero start on this goal?",
    ideas: ["By asking the people who saw it.", "By getting a closer look.", "By following the trail while it is fresh."] },
  closer: { kicker: "Progress", q: "What did your hero find out, reach or win?",
    ideas: ["A clue nobody else noticed.", "The right door, and it is open.", "Someone finally tells the truth."] },
  setback: { kicker: "Setback", q: "What got in the way?",
    ideas: ["The trail goes cold.", "Someone got there first.", "The way forward is blocked."] },
  stuck: { kicker: "No change", q: "The goal did not move. What does your hero try next?",
    ideas: ["Another way in.", "Asking someone new.", "Going back over what they know."] },
  reached: { kicker: "Goal reached!", q: "Your hero did it. What does that look like?",
    ideas: ["Everyone is safe, and they know who to thank.", "The truth is out.", "It is over, just in time."] },
  clockStill: { kicker: "Still time", q: "The danger is no closer. What does your hero notice?",
    ideas: ["It is quiet here. Too quiet.", "Footprints, leading further in.", "A frightened face at a window."] },
  clockCloser: { kicker: "It is getting closer", q: "The danger is closer now. What does your hero notice?",
    ideas: ["The ground starts to shake.", "The lights flicker and go out.", "People are pointing at the sky."] },
  strikes: { kicker: "The danger strikes!", q: "The danger strikes. What does it do?",
    ideas: ["Part of a building comes down.", "Someone your hero knows is trapped.", "The whole street is cut off."] },
  worked: { kicker: "It worked", q: "It worked. What does that look like?",
    ideas: ["Quick and clean.", "Only just, but it counts.", "Nobody saw how it was done."] },
  great: { kicker: "It worked, and more", q: "It went better than planned. What good thing happens as well?",
    ideas: ["It also buys some time.", "Someone watching is impressed.", "There is a useful clue in it too."] },
  failed: { kicker: "It did not work", q: "It didn't work. What goes wrong?",
    ideas: ["A loud noise gives your hero away.", "It breaks at the worst moment.", "It takes far too long."] },
  fight: { kicker: "A fight", q: "How does the fight start?",
    ideas: ["They swing first.", "Your hero steps out and says stop.", "Nobody talks. Everybody moves."] },
  foeHurt: { kicker: "A hit!", q: "Your hero's side lands a hit. What does it look like?",
    ideas: ["Straight through a parked car.", "They did not see it coming.", "They get up slower this time."] },
  foeDown: { kicker: "They are down!", q: "They are out of the fight. What does your hero say?",
    ideas: ["“Stay down.”", "Nothing. There is no time.", "“Who sent you?”"] },
  heroHurt: { kicker: "Ouch", q: "Your hero is hurt. How do they take it?",
    ideas: ["Gets straight back up.", "That one really hurt.", "Smiles, and wipes the blood away."] },
  heroSafe: { kicker: "No harm done", q: "Your hero is unhurt. What do they do next?",
    ideas: ["Shakes it off and steps closer.", "“Is that all?”", "Looks for an opening."] },
  heroDown: { kicker: "Knocked out", q: "Your hero is out cold. What is the last thing they see?",
    ideas: ["A boot, then nothing.", "The sky, very bright.", "Someone running to help."] },
  foeMiss: { kicker: "No harm done", q: "They did not hurt your hero. What happens next?",
    ideas: ["Ducks and keeps moving.", "Lets them tire themselves out.", "Grins."] },
  heroMiss: { kicker: "A miss", q: "Your hero's attack did not land. What happens?",
    ideas: ["It smashes a wall instead.", "They were ready for it.", "Too slow, this time."] },
  hold: { kicker: "Waiting", q: "What is everyone waiting for?",
    ideas: ["The right moment.", "A sign of weakness.", "Somebody to blink."] },
  free: { kicker: "Free!", q: "Out of it at last. What does that look like?",
    ideas: ["One big heave, and it gives.", "Slips out when nobody is looking.", "Shouts, and pushes with everything left."] },
  held: { kicker: "Still stuck", q: "It did not work. What does your hero see?",
    ideas: ["No room to move.", "They are laughing.", "Help is on the way, but slowly."] },
  burning: { kicker: "Fire", q: "There is fire. Where does it spread?",
    ideas: ["Up the curtains.", "Along the spilled fuel.", "Not far. The ground is wet."] },
  wrecked: { kicker: "Crash!", q: "Something big just broke. What was it?",
    ideas: ["A wall, and half of the next one.", "A row of parked cars.", "The floor under everyone's feet."] },
  foeRoll: { kicker: "Their move", q: "They are attacking. What does your hero see coming?",
    ideas: ["A fist the size of a door.", "The glint of something sharp.", "Too much, too fast."] },
  saved: { kicker: "Alive", q: "Your hero lives. Who saved them, and how?",
    ideas: ["A stranger with steady hands.", "A friend who would not give up.", "Pure stubbornness."] },
  died: { kicker: "The end", q: "How will people remember them?",
    ideas: ["A mural on the corner, always with fresh flowers.", "The people they saved tell the story.", "Someone else picks up the mask."] },
  fightWon: { kicker: "The fight is over", q: "The fight is over. What does your hero do now?",
    ideas: ["Checks that everyone is safe.", "Asks them one question.", "Listens. It is not finished yet."] },
  fightLost: { kicker: "Back on your feet", q: "Your hero wakes up. Where are they, and who is there?",
    ideas: ["In the back of an ambulance.", "Alone, where they fell.", "In a stranger's kitchen."] },
  closedCrisis: { kicker: "It is over", q: "The danger is dealt with. How does the city look now?",
    ideas: ["Quiet at last, and a mess.", "People are cheering in the street.", "Nobody knows how close it was."] },
  social: { kicker: "A quiet moment", q: "Who is your hero with, and what do they talk about?",
    ideas: ["Coffee with an old friend. Nobody mentions it.", "Phoning home. It goes to voicemail.", "Sharing chips with someone they saved."] },
  help: { q: "How are the people with you holding up?",
    ideas: ["Scared, but still standing.", "Better than anyone expected.", "They need your hero, now."] },
  hidden: { q: "Who, or what, is out there?",
    ideas: ["Someone is breathing in the dark.", "A shadow that should not move.", "Nothing. Probably nothing."] },
  oracle: { kicker: "The answer", q: "What does that answer mean for your hero?",
    ideas: ["That changes the plan.", "Just as they feared.", "Then there is still a chance."] },
  any: { q: "What does your hero do or notice?",
    ideas: ["Looks for another way in.", "Helps someone who is stuck.", "Something here does not add up."] },
};

export const momentFor = (tag) => MOMENTS[tag] || MOMENTS.any;

/** Short lines to tap. `onPick(text)` gets the line; with none, it is written into the story. */
export function ideaChips(tag, { onPick = null, lead = "Need an idea? Tap one and it goes into your story:" } = {}) {
  const m = momentFor(tag);
  const row = el("div", { class: "idea-chips" });
  for (const text of m.ideas) {
    row.append(el("button", { class: "chip idea", type: "button", onclick: (e) => {
      if (onPick) { onPick(text); return; }
      Journal.addNote(text);
      for (const b of row.children) b.disabled = true;
      e.currentTarget.classList.add("selected");
      note.textContent = "Written into your story.";
    } }, text));
  }
  const note = el("p", { class: "muted small", text: lead });
  return el("div", { class: "ideas" }, note, row);
}
