// main.js — boot.

import { el, $ } from "./core.js";
import { applyTheme, Settings } from "./settings.js";
import { initRouter, route } from "./router.js";
import { renderResourceHeader } from "./sheet.js";
import { showToast } from "./ui.js";
import * as Store from "./store.js";
import { installFeedback } from "./feedback.js";

function boot() {
  applyTheme();
  // "Skip to content": in the story it goes straight to the choice cards (the next step);
  // elsewhere to the screen. The router is hash-based, so the link's own #screen is not followed.
  document.querySelector(".skip-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    const target = document.querySelector("#screen .story-choices .story-choice") || document.getElementById("screen");
    target?.focus();
  });
  const screen = $("#screen");
  const nav = $("#bottom-nav");
  const header = $("#resource-header");

  initRouter(screen, nav);
  renderResourceHeader(header);
  Store.onStoreChange(() => renderResourceHeader(header));

  const toggle = $("#theme-toggle");
  if (toggle) {
    toggle.addEventListener("click", () => {
      const order = ["system", "light", "dark", "golden"];
      const next = order[(order.indexOf(Settings.theme()) + 1) % order.length];
      Settings.setTheme(next);
      showToast(`Theme: ${next === "system" ? "follow system" : next === "golden" ? "Golden Age" : next}`);
    });
  }

  document.addEventListener("settings-changed", () => applyTheme());
  installFeedback();
  lockZoom();
  registerServiceWorker();
  window.__invincibleReady = true;
  document.body.dataset.ready = "true";
}

/**
 * iOS ignores user-scalable=no in Safari tabs but honours it once installed to the home screen.
 * Pinch and double-tap still fire gesture events there, so block those too — the app is a
 * fixed-layout tracker and an accidental zoom strands the bottom nav off-screen.
 */
function lockZoom() {
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
  }
  let lastTouch = 0;
  document.addEventListener("touchend", (e) => {
    const now = Date.now();
    if (now - lastTouch <= 300) e.preventDefault();   // double-tap zoom
    lastTouch = now;
  }, { passive: false });
  document.addEventListener("touchmove", (e) => {
    if (e.touches.length > 1) e.preventDefault();     // pinch zoom
  }, { passive: false });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol === "file:") return;
  navigator.serviceWorker.register("./service-worker.js").then((reg) => {
    reg.addEventListener("updatefound", () => {
      const sw = reg.installing;
      if (!sw) return;
      sw.addEventListener("statechange", () => {
        if (sw.state === "installed" && navigator.serviceWorker.controller) {
          showToast("Update available", { timeout: 0, action: { label: "Reload", onClick: () => location.reload() } });
        }
      });
    });
  }).catch(() => { /* offline install is optional */ });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
else boot();

export { boot, route };
