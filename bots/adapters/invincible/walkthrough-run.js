#!/usr/bin/env node
/* Run the solo walkthrough and keep its record (npm run walkthrough).
     node bots/adapters/invincible/walkthrough-run.js                  seed 1, → bots/reports/walkthrough/
     node bots/adapters/invincible/walkthrough-run.js --seed 7
     node bots/adapters/invincible/walkthrough-run.js --search 1-24   play each seed, keep the one covering
                                                                     the most rules (ties: fewer steps)
   The page's Math.random is seeded (play-bots' seedScript), so a seed replays exactly. Output:
   walkthrough.json (steps, rules covered, page errors) + shots/NNN.png, phone width, 2× scale. */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../..");
const { serve, launch, seedScript } = require(path.join(root, "node_modules/play-bots/core/env"));
const { Driver } = require("./walkthrough-driver");
const W = require("./walkthrough");

function args(argv) {
  const a = { seed: 1, search: null, out: path.join(root, "bots/reports/walkthrough"), scale: 2, parallel: 3 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--seed") a.seed = Number(argv[++i]);
    else if (argv[i] === "--search") { const [x, y] = argv[++i].split("-").map(Number); a.search = [x, y || x]; }
    else if (argv[i] === "--out") a.out = path.resolve(argv[++i]);
    else if (argv[i] === "--scale") a.scale = Number(argv[++i]);
    else if (argv[i] === "--parallel") a.parallel = Number(argv[++i]);
  }
  return a;
}

async function playSeed(browser, url, seed, outDir, scale) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: scale, serviceWorkers: "block", reducedMotion: "reduce", colorScheme: "light" });
  await page.route("**/firebasejs/**", (r) => r.abort());
  await page.route("**/gstatic.com/**", (r) => r.abort());
  await page.addInitScript(seedScript(seed));
  await page.addInitScript(`try{localStorage.setItem("invincible:setting:noMotion","true")}catch(_){}`);
  const d = new Driver(page, { outDir, log: () => {} });
  let error = null;
  const t0 = Date.now();
  try { await d.boot(url + "/index.html"); await W.play(d); }
  catch (e) { error = e.message.split("\n")[0]; }
  const result = { seed, error, steps: d.steps.length, covered: d.covered.size, ms: Date.now() - t0, pageErrors: d.errors.length };
  d.save({ seed, error, rules: W.WT_RULES, at: new Date().toISOString() });
  await page.close();
  return result;
}

async function main() {
  const a = args(process.argv.slice(2));
  const { server, url } = await serve(root);
  const browser = await launch();
  try {
    if (!a.search) {
      const r = await playSeed(browser, url, a.seed, a.out, a.scale);
      console.log(`walkthrough seed ${r.seed}: ${r.steps} steps, ${r.covered} rules covered, ${r.pageErrors} page errors${r.error ? `, STOPPED: ${r.error}` : ""} (${(r.ms / 1000).toFixed(0)}s)`);
      console.log(`→ ${path.relative(process.cwd(), path.join(a.out, "walkthrough.json"))}`);
      process.exitCode = r.error || r.pageErrors ? 1 : 0;
      return;
    }
    // Seed search at 1× (fast), then replay the winner at full scale into the output folder.
    const seeds = []; for (let s = a.search[0]; s <= a.search[1]; s++) seeds.push(s);
    const results = [];
    const tmp = path.join(a.out, "..", "walkthrough-search");
    for (let i = 0; i < seeds.length; i += a.parallel) {
      const batch = await Promise.all(seeds.slice(i, i + a.parallel).map((s) => playSeed(browser, url, s, path.join(tmp, String(s)), 1)));
      for (const r of batch) { results.push(r); console.log(`  seed ${r.seed}: ${r.covered} rules, ${r.steps} steps${r.error ? `, stopped: ${r.error}` : ""}${r.pageErrors ? `, ${r.pageErrors} page errors` : ""}`); }
    }
    const ok = results.filter((r) => !r.error && !r.pageErrors);
    const best = (ok.length ? ok : results).sort((x, y) => y.covered - x.covered || x.steps - y.steps)[0];
    console.log(`best seed ${best.seed} (${best.covered} rules) — replaying at ${a.scale}×`);
    fs.rmSync(tmp, { recursive: true, force: true });
    const r = await playSeed(browser, url, best.seed, a.out, a.scale);
    console.log(`walkthrough seed ${r.seed}: ${r.steps} steps, ${r.covered} rules covered${r.error ? `, STOPPED: ${r.error}` : ""}`);
    fs.writeFileSync(path.join(a.out, "search.json"), JSON.stringify(results, null, 1));
  } finally { await browser.close(); server.close(); }
}

main().catch((e) => { console.error(e); process.exit(1); });
