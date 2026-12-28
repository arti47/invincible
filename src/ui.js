// ui.js — themed modal / toast / confirm / prompt primitives. No native dialogs anywhere.

import { el, $, clear } from "./core.js";
import { icon } from "./icons.js";

let openModals = 0;
let lastFocus = null;

function trapFocus(container, e) {
  const focusables = container.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/**
 * Open a themed modal.
 * @returns {{close:(v?:any)=>void, body:HTMLElement, promise:Promise<any>}}
 */
/**
 * Inline beats. While the story screen is showing, a dialog that only REPORTS something (a roll, an
 * event check, an alert — no field to fill, no list to choose from) lands in the story as a beat
 * instead of covering it. Its buttons work exactly as they would in the dialog. Anything that asks
 * a question — a chooser, a prompt, a confirmation with a Cancel — stays a dialog.
 */
let beatHost = null;
export function setBeatHost(host) { beatHost = host; }

function asBeat({ title, bodyWrap, actions, beat, size }) {
  if (!beatHost || (beatHost.active && !beatHost.active()) || beat === false || size === "help-sheet") return false;
  if (beat === true) return true;
  if (bodyWrap.querySelector("input, select, textarea, .choice, .choice-list")) return false;
  return actions.length <= 1;
}

/**
 * A double tap must not answer the question that the first tap opened. A second tap in the same
 * place, before anyone could have read the new dialog or scene, is swallowed. Only a real finger or
 * a real double click counts; the keyboard and separate mouse clicks are left alone.
 */
let changedAt = 0;
let touch = false;
let lastTap = { t: 0, x: 0, y: 0 };
export function screenChanged() { changedAt = performance.now(); }
document.addEventListener("pointerdown", (e) => { touch = e.pointerType === "touch"; }, true);
document.addEventListener("click", (e) => {
  if (!e.isTrusted || (!e.clientX && !e.clientY)) return;
  const t = performance.now();
  const again = (touch || e.detail > 1) && t - lastTap.t < 400 && changedAt > lastTap.t && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;
  if (again) { e.stopPropagation(); e.preventDefault(); }
  lastTap = { t: again ? lastTap.t : t, x: e.clientX, y: e.clientY };
}, true);

export function modal({ title, body, actions = [], dismissible = true, size = "", beat }) {
  screenChanged();
  const openedOn = location.hash;
  lastFocus = document.activeElement;
  const backdrop = el("div", { class: "modal-backdrop" });
  const bodyWrap = el("div", { class: "modal-body" });
  if (typeof body === "string") bodyWrap.innerHTML = body;
  else if (body) bodyWrap.append(body);

  if (asBeat({ title, bodyWrap, actions, beat, size })) {
    let resolveBeat;
    const promise = new Promise((res) => { resolveBeat = res; });
    const footer = el("div", { class: "beat-actions" });
    const card = el("section", { class: "beat beat-result pending", role: "group", "aria-label": title || "Result" },
      el("h3", { class: "beat-title", text: title || "" }), bodyWrap, footer);
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      footer.remove();
      card.classList.remove("pending");
      beatHost?.resolved?.(card);
      resolveBeat(value);
    };
    for (const a of actions) {
      footer.append(el("button", { class: `btn ${a.variant || ""}`, "data-bot": "dialog-action", "data-bot-label": a.label, "data-bot-primary": a.variant === "primary" ? "1" : null,
        onclick: () => { const r = a.onClick ? a.onClick(close) : undefined; if (!a.keepOpen) close(r === undefined ? a.value : r); } }, a.label));
    }
    if (!actions.length) footer.append(el("button", { class: "btn ghost", "data-bot": "dialog-action", "data-bot-label": "Continue", onclick: () => close(null) }, "Continue"));
    beatHost.add(card, close);
    return { close, body: bodyWrap, promise, dialog: card };
  }

  const footer = el("div", { class: "modal-actions" });
  let resolveFn;
  const promise = new Promise((res) => { resolveFn = res; });

  const close = (value) => {
    if (!backdrop.isConnected) return;
    backdrop.remove();
    openModals = Math.max(0, openModals - 1);
    if (!openModals) document.body.classList.remove("modal-open");
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("hashchange", onLeave);
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    resolveFn(value);
  };

  const dialog = el("div", { class: `modal ${size}`, role: "dialog", "aria-modal": "true", "aria-label": title || "Dialog" },
    el("div", { class: "modal-head" },
      el("h2", { class: "modal-title", text: title || "" }),
      dismissible ? el("button", { class: "icon-btn", "aria-label": "Close", "data-bot": "dialog-close", onclick: () => close(null) }, icon("close", { size: 18 })) : null),
    bodyWrap, footer);

  for (const a of actions) {
    footer.append(el("button", { "data-bot": "dialog-action", "data-bot-label": a.label, "data-bot-primary": a.variant === "primary" ? "1" : null,
      class: `btn ${a.variant || ""}`,
      onclick: () => { const r = a.onClick ? a.onClick(close) : undefined; if (!a.keepOpen) close(r === undefined ? a.value : r); },
    }, a.label));
  }

  function onKey(e) {
    // A dialog taken out of the page without close() must not keep swallowing Escape for
    // everything else (the story's sheets, the oracle drawer): drop the stale listener instead.
    if (!backdrop.isConnected && !dialog.isConnected) { document.removeEventListener("keydown", onKey, true); return; }
    if (e.key === "Escape" && dismissible) { e.stopPropagation(); close(null); }
    else if (e.key === "Tab") trapFocus(dialog, e);
  }

  // The phone's Back button (or any change of screen) takes the dialog with it. `left` tells the
  // opener that nobody answered, so a result that still counts can be shown again.
  const api = { close, body: bodyWrap, promise, dialog, left: false };
  function onLeave() {
    if (!backdrop.isConnected) { window.removeEventListener("hashchange", onLeave); return; }
    if (location.hash === openedOn) return;
    api.left = true;
    close(null);
  }
  window.addEventListener("hashchange", onLeave);

  backdrop.addEventListener("click", (e) => { if (e.target === backdrop && dismissible) close(null); });
  // A link to another screen leaves the dialog behind it: the route changes, so the dialog goes too.
  dialog.addEventListener("click", (e) => { if (e.target.closest?.('a[href^="#/"]')) { api.left = true; close(null); } });
  document.addEventListener("keydown", onKey, true);
  // Bottom sheets on a phone: drag the header down to dismiss.
  if (dismissible) {
    const head = dialog.querySelector(".modal-head");
    let y0 = null;
    head.addEventListener("touchstart", (e) => { y0 = e.touches[0].clientY; }, { passive: true });
    head.addEventListener("touchmove", (e) => {
      if (y0 === null) return;
      const dy = Math.max(0, e.touches[0].clientY - y0);
      dialog.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    head.addEventListener("touchend", (e) => {
      const dy = y0 === null ? 0 : e.changedTouches[0].clientY - y0;
      y0 = null; dialog.style.transform = "";
      if (dy > 90) close(null);
    });
  }
  backdrop.append(dialog);
  document.body.append(backdrop);
  openModals++;
  document.body.classList.add("modal-open");
  const focusTarget = dialog.querySelector("input, select, textarea, button.btn") || dialog.querySelector("button");
  if (focusTarget) focusTarget.focus();
  return api;
}

export function showToast(message, { variant = "", timeout = 3200, action } = {}) {
  let host = $("#toasts");
  if (!host) { host = el("div", { id: "toasts", class: "toasts", "aria-live": "polite" }); document.body.append(host); }
  // A glyph per tone, so good / warning / danger read before the words do.
  const glyph = { good: "check", warn: "alert", danger: "close" }[variant] || "info";
  const t = el("div", { class: `toast ${variant}` }, el("span", { class: "toast-ico", "aria-hidden": "true" }, icon(glyph, { size: 16 })), el("span", { text: message }));
  if (action) t.append(el("button", { class: "toast-action", onclick: () => { action.onClick(); t.remove(); } }, action.label));
  host.append(t);
  if (timeout) setTimeout(() => t.remove(), timeout);
  return t;
}

export async function confirmModal(message, { title = "Are you sure?", confirmLabel = "Confirm", cancelLabel = "Cancel", variant = "primary" } = {}) {
  const m = modal({
    title, beat: false,
    body: el("p", { text: message }),
    actions: [
      { label: cancelLabel, value: false, variant: "ghost" },
      { label: confirmLabel, value: true, variant },
    ],
  });
  return (await m.promise) === true;
}

/**
 * `hints` are guidance lines shown under the field — used where the rules give a principle for
 * what to write (objectives, ally groups). `suggest` is a { label, fn } generator button that
 * fills the field, so "how do I come up with one?" has an in-app answer.
 */
export async function promptModal(message, { title = "Enter a value", value = "", placeholder = "", multiline = false, hints = [], suggest = null, cancelLabel = "Cancel" } = {}) {
  const input = multiline
    ? el("textarea", { class: "input", rows: 5, placeholder, "data-bot": "prompt-input" })
    : el("input", { class: "input", type: "text", placeholder, "data-bot": "prompt-input" });
  input.value = value;
  const wrap = el("div", {}, el("p", { text: message }), input);
  if (suggest) {
    wrap.append(el("div", { class: "row-actions" }, el("button", { class: "btn ghost tiny", onclick: async () => {
      const v = await suggest.fn();
      if (v != null) { input.value = v; input.focus(); }
    } }, suggest.label)));
  }
  for (const h of (Array.isArray(hints) ? hints : [hints])) wrap.append(el("p", { class: "muted small", text: h }));
  const m = modal({
    title,
    body: wrap,
    actions: [
      { label: cancelLabel, value: null, variant: "ghost" },
      { label: "OK", variant: "primary", onClick: () => input.value },
    ],
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !multiline) { e.preventDefault(); m.close(input.value); } });
  return m.promise;
}

/** A list-of-choices modal. options: [{label, value, hint, icon?, bot?}] — icon names an icons.js glyph;
 *  `bot` is a map of play-bots readings set as invisible data-bot-* attributes on the option. */
export async function chooseModal(title, options, { allowCancel = true, note = "" } = {}) {
  const list = el("div", { class: "choice-list" });
  const m = modal({ title, body: note ? el("div", {}, el("p", { class: "small choice-note", text: note }), list) : list, beat: false, actions: allowCancel ? [{ label: "Cancel", value: null, variant: "ghost" }] : [] });
  options.forEach((o) => {
    const readings = Object.fromEntries(Object.entries(o.bot || {}).map(([k, v]) => [`data-bot-${k}`, v]));
    list.append(el("button", { class: `choice ${o.icon ? "has-ico" : ""}`, "data-bot": "choice", "data-bot-label": o.label, ...readings, onclick: () => m.close(o.value) },
      o.icon ? el("span", { class: "choice-ico", "aria-hidden": "true" }, icon(o.icon, { size: 20 })) : null,
      el("span", { class: "choice-label", text: o.label }),
      o.hint ? el("span", { class: "choice-hint", text: o.hint }) : null));
  });
  return m.promise;
}

/**
 * Labelled <select> for single-choice fields. Long option lists (16 archetypes, 22 occupations,
 * 36 power sources) are far easier to drive as a dropdown than as a grid of cards on a phone.
 * options: [{ value, label, hint?, group? }]. A `hint` is appended to the option text.
 */
export function selectField(label, options, value, onChange, { placeholder = null } = {}) {
  const sel = el("select", { class: "input select" });
  if (placeholder) sel.append(el("option", { value: "", text: placeholder }));
  const groups = new Map();
  for (const o of options) {
    const opt = el("option", { value: String(o.value), text: o.hint ? `${o.label} — ${o.hint}` : o.label });
    if (o.value === value || String(o.value) === String(value)) opt.selected = true;
    if (o.group) {
      if (!groups.has(o.group)) { const g = el("optgroup", { label: o.group }); groups.set(o.group, g); sel.append(g); }
      groups.get(o.group).append(opt);
    } else sel.append(opt);
  }
  if (!options.some((o) => String(o.value) === String(value))) sel.value = "";
  sel.addEventListener("change", () => onChange(sel.value));
  return el("label", { class: "field" }, el("span", { text: label }), sel);
}

/**
 * What a panel is for, without spending a line of the screen on it. The default title renders as
 * an ⓘ in the panel's top-right corner; a custom title (a real question, such as "When does a
 * fight actually start?") stays visible as a link. Either opens the text in a bottom sheet.
 */
export function helpPanel(body, { title = "What is this panel for?" } = {}) {
  const lines = Array.isArray(body) ? body : [body];
  const open = () => modal({ title, size: "help-sheet",
    body: el("div", {}, ...lines.map((t) => el("p", { text: t }))),
    actions: [{ label: "Got it", variant: "primary" }] });
  if (title === "What is this panel for?") {
    return el("button", { class: "help-i", type: "button", "aria-label": title, title, "aria-haspopup": "dialog", onclick: open }, icon("info", { size: 18 }));
  }
  return el("button", { class: "help-link", type: "button", "aria-haspopup": "dialog", onclick: open }, icon("info", { size: 16 }), el("span", { text: title }));
}

/**
 * Comic onomatopoeia over a result — decorative only (aria-hidden), shown on the moments that
 * matter: stunts bought, a critical injury, a hero broken. Off when motion is reduced.
 */
export function sfx(host, word, kind = "") {
  if (!host || document.body.classList.contains("no-motion")) return;
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  host.classList.add("roll-result");
  host.prepend(el("span", { class: `sfx ${kind}`, "aria-hidden": "true", text: word }));
}

/** Announce to screen readers without opening anything. */
export function announce(text) {
  let live = $("#live-region");
  if (!live) { live = el("div", { id: "live-region", class: "sr-only", "aria-live": "polite", role: "status" }); document.body.append(live); }
  clear(live);
  live.append(el("span", { text }));
}
