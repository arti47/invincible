/* UI checks for `play-bots ui` (adapter.ui): every main screen, each opened through the screen the
   way a person would — the title screen, Home, the story, the Hero sheet and its four sections, the
   Roll button before and after a result (dice set first), a fight on the Action board, the solo
   board, the reference screens and Settings. The setup makes one hero (Play on the title screen)
   and sounds the first alert, so the story and the board have something on them.           */

const go = async (u, route) => { await u.eval((h) => { location.hash = "#/" + h; }, route); await u.wait(350); };

async function closeAll(u) {
  for (let i = 0; i < 4; i++) {
    if (await u.has("dialog-action", { label: "Done" })) await u.tap("dialog-action", { where: { label: "Done" } });
    else if (await u.has("dialog-close")) await u.tap("dialog-close");
    else break;
    await u.wait(120);
  }
}

const sheetTab = (i) => async (u) => { await go(u, "sheet"); await u.tap("sheet-tab", { index: i }); await u.wait(250); };

const ui = {
  mode: "solo",
  format: "jpeg",          // the newsprint halftone is a texture: JPEG keeps the pictures small
  // Things that change from run to run: the time a journal line was written, and the session dates.
  mask: ["time", ".jr-time", ".issue-date"],
  // Looked at in every picture (2026-12-14): the text is all there.
  accept: [
    { kind: "cut", screen: "more", why: "A More tile clips its halftone corner (overflow hidden), not its words: every tile's title and description show in full at every size." },
    { kind: "overlap", screen: "roll-guide", why: "The attribute list scrolls inside the sheet's body, which ends where the Close bar starts: a row below that edge is clipped by its scroller, not covered by the button (Close receives the tap)." },
    { kind: "cut", screen: "home", why: "\"Issue #1 — in play\" is the cover's screen-reader-only heading (.sr-only): clipped to nothing on purpose, read aloud, never shown." },
    { kind: "short", why: "Longer-text notes: the tab-bar and resource-bar labels end in … by design when a translation is longer." },
  ],

  async setup(u) {
    await u.tap("play-first-issue");
    await u.waitFor("story-choice", null, 4000);
    await u.tap("story-choice", { where: { key: "alert" } });
    await u.wait(250);
    if (await u.has("choice", { label: "Pick for me" })) await u.tap("choice", { where: { label: "Pick for me" } });
    await u.wait(300);
    if (await u.has("dialog-action", { label: "Later" })) await u.tap("dialog-action", { where: { label: "Later" } });
    await u.wait(200);
  },

  screens: [
    { name: "first-run", storage: false, open: async (u) => { await u.wait(300); } },
    { name: "home", open: (u) => go(u, "home") },
    { name: "story", open: (u) => go(u, "story") },
    { name: "sheet-overview", open: sheetTab(0) },
    { name: "sheet-powers", open: sheetTab(1) },
    { name: "sheet-talents-gear", open: sheetTab(2) },
    { name: "sheet-notes", open: sheetTab(3) },
    { name: "roll-guide", open: async (u) => { await go(u, "sheet"); await u.tap("roll-fab"); await u.waitFor("attr-pick", null, 3000); } },
    { name: "roll-result", open: async (u) => {
      await go(u, "sheet"); await u.tap("roll-fab"); await u.waitFor("attr-pick", { attr: "fighting" }, 3000);
      await u.tap("attr-pick", { where: { attr: "fighting" } });
      await u.dice([6, 6, 3, 1, 4, 5, 2, 3, 4, 5, 2, 3].map((v) => [6, v]));
      await u.tap("attr-roll", { where: { attr: "fighting" } });
      await u.waitFor("roll-result", null, 3000);
    } },
    { name: "fight", open: async (u) => {
      await go(u, "combat");
      await u.tap("board", { where: { do: "start" } }); await u.wait(300);
      await closeAll(u);
      const btn = (await u.has("board", { do: "add-opponent" })) ? "add-opponent" : "add";
      await u.tap("board", { where: { do: btn } }); await u.wait(200);
      const one = (await u.all("choice")).find((x) => x.minion !== "1" && !/^(Your hero|Name one myself)/.test(x.label || ""));
      await u.tap("choice", { index: one._i }); await u.wait(300);
      await closeAll(u);
      await go(u, "combat");
    } },
    { name: "solo-board", open: (u) => go(u, "solo") },
    { name: "journal", open: (u) => go(u, "journal") },
    { name: "more", open: (u) => go(u, "more") },
    { name: "heroes", open: (u) => go(u, "heroes") },
    { name: "rules", open: (u) => go(u, "rules") },
    { name: "compendium", open: (u) => go(u, "compendium") },
    { name: "learn", open: (u) => go(u, "learn") },
    { name: "settings", open: (u) => go(u, "settings") },
    { name: "create", open: (u) => go(u, "create") },
  ],
};

module.exports = { ui };
