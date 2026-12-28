// undo.js — the one-step undo as something you can find. The toast that offers it is gone after a
// few seconds, and after a reload, so the last undo also has a button (story menu, Home, Settings).

import { el } from "./core.js";
import { confirmModal, showToast } from "./ui.js";
import * as Store from "./store.js";

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Undo the last big step. Anything done since goes too, so once play has moved on it asks first. */
export async function undoLast() {
  const info = Store.undoInfo();
  if (!info) return false;
  if (Date.now() - info.at > 60000 && !(await confirmModal(
    `This puts everything back to how it was at ${clock(info.at)}, just before “${info.label}”. Anything you did or wrote since then is lost.`,
    { title: "Undo?", confirmLabel: "Undo it", cancelLabel: "Leave it", variant: "warn" }))) return false;
  Store.undo();
  showToast("Undone.");
  return true;
}

/** The button, or null when there is nothing to undo. */
export function undoButton(cls = "btn ghost") {
  const info = Store.undoInfo();
  return info ? el("button", { class: cls, "data-action": "undo-last", onclick: undoLast }, `Undo: ${info.label}`) : null;
}
