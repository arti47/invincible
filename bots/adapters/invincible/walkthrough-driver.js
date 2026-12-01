/* The walkthrough driver — presses the real app's controls by their visible label (the way a
   player finds them), and records each step: a phone screenshot, the open dialog or scene text,
   and every bot reading on screen (dice, timers, vitals). It decides nothing about the rules: the
   app rolls every die; the walkthrough plan only chooses which control to press next.          */
const fs = require("fs");
const path = require("path");

const PAGE_HELPERS = `
window.__wt = {
  vis: (e) => !!e && e.getClientRects().length > 0 && !e.closest("[hidden]"),
  dialogs() { return [...document.querySelectorAll(".modal-backdrop .modal, [role=dialog]")].filter((e) => this.vis(e)); },
  scope() { const d = this.dialogs(); return d.length ? d[d.length - 1] : document; },
  label: (e) => (e.getAttribute("aria-label") || e.textContent || e.value || "").replace(/\\s+/g, " ").trim(),
  controls(root) { return [...root.querySelectorAll("button, a[href], [role=button], summary, [role=tab], [role=switch], .choice")].filter((e) => this.vis(e)); },
  find(text, { exact = false, within = null, nth = null } = {}) {
    const want = text.toLowerCase();
    if (nth != null) { const all = this.controls(document).filter((e) => !e.disabled && this.label(e).toLowerCase() === want); return all[nth] || null; }
    const roots = within ? [document.querySelector(within)].filter(Boolean) : [this.scope(), document];
    for (const root of roots) {
      const cs = this.controls(root).filter((e) => !e.disabled);
      const hit = cs.find((e) => this.label(e).toLowerCase() === want)
        || (!exact && (cs.find((e) => this.label(e).toLowerCase().startsWith(want)) || cs.find((e) => this.label(e).toLowerCase().includes(want))));
      if (hit) return hit;
    }
    return null;
  },
  press(text, opts) {
    const hit = this.find(text, opts || {});
    if (!hit) {
      const off = [...document.querySelectorAll("button")].filter((e) => this.vis(e) && e.disabled && this.label(e).toLowerCase().includes(text.toLowerCase()));
      return off.length ? "DISABLED: " + this.label(off[0]).slice(0, 80) : "NOT FOUND: " + text;
    }
    hit.scrollIntoView({ block: "center" }); hit.click(); return "ok:" + this.label(hit).slice(0, 80);
  },
  select(text) {
    const want = text.toLowerCase();
    for (const s of [...this.scope().querySelectorAll("select"), ...document.querySelectorAll("select")].filter((e) => this.vis(e))) {
      const o = [...s.options].find((x) => x.textContent.trim().toLowerCase() === want) || [...s.options].find((x) => x.textContent.toLowerCase().includes(want));
      if (o) { s.value = o.value; s.dispatchEvent(new Event("change", { bubbles: true })); return "ok:" + o.textContent.trim(); }
    }
    return "NOT FOUND: " + text;
  },
  type(text, nth) {
    const f = [...this.scope().querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea")].filter((e) => this.vis(e) && !e.disabled);
    const t = nth != null ? f[nth] : (f.find((e) => !e.value) || f[0]);
    if (!t) return "NO FIELD";
    t.focus(); t.value = text; t.dispatchEvent(new Event("input", { bubbles: true })); t.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  },
  readings() {
    const out = [];
    for (const e of document.querySelectorAll("[data-bot]")) {
      if (!this.vis(e) && !e.matches("[data-bot=hero-vitals],[data-bot=hero-hud]")) continue;
      const d = {}; let n = 0;
      for (const [k, v] of Object.entries(e.dataset)) if (k.startsWith("bot") && k !== "bot") { d[k[3].toLowerCase() + k.slice(4)] = v; n++; }
      const name = e.dataset.bot;
      if (!n || /^(choice|dialog-action|story-choice|menu-item|attr-pick|attr-roll|setting|lifecycle|combatant-|board|karma-q|hero-pick|gm-|movement-mode)/.test(name)) continue;
      out.push({ name, ...d });
    }
    return out;
  },
  state() {
    const d = this.dialogs(); const top = d[d.length - 1];
    const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const scr = document.querySelector("#screen");
    return {
      route: location.hash,
      dialog: top ? { title: clean((top.querySelector("h1,h2,h3") || {}).textContent), text: clean(top.innerText).slice(0, 1600) } : null,
      buttons: this.controls(this.scope()).filter((e) => !e.disabled).map((e) => this.label(e).slice(0, 70)).filter(Boolean).slice(0, 60),
      screen: clean(scr ? scr.innerText : document.body.innerText).slice(0, 1600),
      toast: [...document.querySelectorAll(".toast")].filter((e) => this.vis(e)).map((e) => clean(e.textContent)).join(" | "),
      readings: this.readings(),
    };
  },
  journal() {
    try { const j = JSON.parse(localStorage.getItem("invincible:journal")) || {}; return (j.entries || []).map((e) => ({ id: e.id, seq: e.seq, kind: e.kind, text: e.text, detail: e.detail || null })); } catch (_) { return []; }
  },
};`;

class Driver {
  constructor(page, { outDir, log = () => {} } = {}) {
    this.page = page; this.outDir = outDir; this.log = log;
    this.steps = []; this.covered = new Map(); this.seenJournal = new Set(); this.seenToasts = new Set(); this.errors = []; this.trail = [];
    if (outDir) fs.mkdirSync(path.join(outDir, "shots"), { recursive: true });
    page.on("pageerror", (e) => this.errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) this.errors.push(m.text()); });
  }
  async boot(url) {
    await this.page.addInitScript(PAGE_HELPERS);
    await this.page.goto(url);
    await this.page.waitForFunction(() => document.documentElement.dataset.ready === "1" || document.body.dataset.ready || document.querySelector("#screen *"), null, { timeout: 15000 }).catch(() => {});
    await this.settle(400);
  }
  settle(ms = 180) { return this.page.waitForTimeout(ms); }
  async ev(fn, ...a) { return this.page.evaluate(fn, ...a); }

  async press(label, opts) {
    const r = await this.page.evaluate(([l, o]) => window.__wt.press(l, o), [label, opts || {}]);
    this.trail.push(`press “${label}”`);
    if (!r.startsWith("ok")) throw new Error(`press “${label}”: ${r}`);
    await this.settle();
    return r.slice(3);
  }
  /* Tap an element by its invisible bot tag (for controls whose visible label is a glyph or "on"). */
  async tag(name, where = {}, label) {
    const sel = `[data-bot="${name}"]` + Object.entries(where).map(([k, v]) => `[data-bot-${k}="${v}"]`).join("");
    const r = await this.page.evaluate((s) => { const e = [...document.querySelectorAll(s)].filter((x) => window.__wt.vis(x)).pop(); if (!e) return "NOT FOUND"; e.scrollIntoView({ block: "center" }); e.click(); return "ok"; }, sel);
    this.trail.push(label ? `press “${label}”` : `tap ${name}`);
    if (r !== "ok") throw new Error(`tag ${sel}: ${r}`);
    await this.settle(); return r;
  }
  async tryPress(label, opts) { try { return await this.press(label, opts); } catch (_) { this.trail.pop(); return null; } }
  async has(label, opts) { return this.page.evaluate(([l, o]) => !!window.__wt.find(l, o), [label, opts || {}]); }
  async select(label) {
    const r = await this.page.evaluate((l) => window.__wt.select(l), label);
    this.trail.push(`pick “${label}”`);
    if (!r.startsWith("ok")) throw new Error(`select “${label}”: ${r}`);
    await this.settle(); return r.slice(3);
  }
  async type(text, nth) {
    const r = await this.page.evaluate(([t, n]) => window.__wt.type(t, n), [text, nth ?? null]);
    this.trail.push(`type “${text.length > 40 ? text.slice(0, 40) + "…" : text}”`);
    if (r !== "ok") throw new Error(`type: ${r}`);
    await this.settle(80);
  }
  async go(hash) { await this.page.evaluate((h) => { location.hash = h; }, hash); this.trail.push(`go to ${hash}`); await this.settle(350); }
  async state() { return this.page.evaluate(() => window.__wt.state()); }
  async dialogOpen() { return this.page.evaluate(() => window.__wt.dialogs().length > 0); }
  /* Close every dialog the way a player would: the highlighted/close action. */
  async closeDialogs(max = 6) {
    for (let i = 0; i < max && (await this.dialogOpen()); i++) {
      const r = await this.page.evaluate(() => {
        const w = window.__wt; const top = w.scope();
        const c = top.querySelector("[data-bot=dialog-close]") || [...top.querySelectorAll("button")].find((b) => /^(done|ok|close|later|got it|cancel|not now)$/i.test(w.label(b)));
        if (c) { c.click(); return true; }
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return false;
      });
      await this.settle(150);
      if (!r) break;
    }
  }

  /* Record a step of the walkthrough. Everything on screen is captured now; the plan supplies the
     chapter, a title, the rules this step demonstrates, and a short mechanical note. */
  async rec(chapter, title, { rules = [], note = "", fullPage = false } = {}) {
    await this.settle(120);
    const n = this.steps.length + 1;
    const st = await this.state();
    let shot = null;
    if (this.outDir) {
      shot = `shots/${String(n).padStart(3, "0")}.jpg`;
      await this.page.screenshot({ path: path.join(this.outDir, shot), fullPage, type: "jpeg", quality: 78 });
    }
    // What the app wrote to the journal since the last step (rolls with their dice, oracle lines…)
    const all = await this.page.evaluate(() => window.__wt.journal());
    const fresh = all.filter((e) => !this.seenJournal.has(e.id));
    fresh.forEach((e) => this.seenJournal.add(e.id));
    const toast = st.toast.split(" | ").filter((t) => t && !this.seenToasts.has(t));
    st.toast.split(" | ").forEach((t) => this.seenToasts.add(t));
    const step = { n, chapter, title, rules, note, actions: this.trail.splice(0), shot, ...st, toast: toast.join(" | "), journal: fresh };
    this.steps.push(step);
    for (const r of rules) if (!this.covered.has(r)) this.covered.set(r, n);
    this.log(`#${n} [${chapter}] ${title}${rules.length ? "  {" + rules.join(", ") + "}" : ""}`);
    return step;
  }
  save(extra = {}) {
    if (!this.outDir) return;
    fs.writeFileSync(path.join(this.outDir, "walkthrough.json"), JSON.stringify({ ...extra, errors: this.errors, covered: Object.fromEntries(this.covered), steps: this.steps }, null, 1));
  }
}

module.exports = { Driver, PAGE_HELPERS };
