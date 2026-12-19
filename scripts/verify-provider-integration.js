const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const childProcess = require("node:child_process");
const { taskbarBounds } = require("../src/shared/compact-layout");

assert.deepEqual(taskbarBounds({ x: 0, y: 0, width: 1920, height: 1080 }), { x: 1150, y: 1032, width: 470, height: 48 });
assert.deepEqual(taskbarBounds({ x: -1920, y: -200, width: 1920, height: 1080 }), { x: -770, y: 832, width: 470, height: 48 });
assert.equal(taskbarBounds({ x: 0, y: 0, width: 1366, height: 768 }, 0).x, 0, "A saved x of zero is valid");
assert.equal(taskbarBounds({ x: -1920, y: 0, width: 1920, height: 1080 }, -9999).x, -1920);
assert.equal(taskbarBounds({ x: -1920, y: 0, width: 1920, height: 1080 }, 9999).x, -470);

if (!process.versions.electron) {
  (async () => {
    const root = path.join(__dirname, "../artifacts/tests");
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, "provider-integration-"));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      for (const phase of ["dual", "restart", "legacy", "wide"]) {
        await new Promise((resolve, reject) => {
          const child = childProcess.spawn(require("electron"), [__filename, dir, phase], {
            env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
          });
          child.stdout.pipe(process.stdout);
          child.stderr.pipe(process.stderr);
          child.once("error", reject);
          child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Provider integration ${phase} failed (${code}).`)));
        });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  })().catch((error) => { console.error(error); process.exitCode = 1; });
} else {
  runElectronChecks().catch((error) => {
    console.error(error);
    require("electron").app.exit(1);
  });
}

async function runElectronChecks() {
  const electron = require("electron");
  const { EventEmitter } = require("node:events");
  const { mock } = require("node:test");
  const Module = require("node:module");
  const dir = process.argv[2];
  const phase = process.argv[3];
  for (const name of ["appData", "userData", "sessionData", "logs", "crashDumps"]) {
    const target = path.join(dir, name);
    require("node:fs").mkdirSync(target, { recursive: true });
    electron.app.setPath(name, target);
  }
  process.env.APPDATA = path.join(dir, "appData");
  electron.app.disableHardwareAcceleration();
  if (phase === "legacy" || phase === "wide") {
    await electron.app.whenReady();
    await fs.writeFile(path.join(dir, "userData", "widget-settings.json"), JSON.stringify({
      signal: { quotaRefreshMs: 120000 },
      window: { taskbarDock: { enabled: true, x: phase === "wide" ? 500 : 1000, displayId: electron.screen.getPrimaryDisplay().id,
        ...(phase === "wide" ? { width: 780 } : {}) } }
    }));
  }
  let codexRequests = 0;
  let failCodex = false;
  let codexWeekly = 60;
  let tooltip;
  let trayItems;
  let failAntigravity = false;
  let antigravityClaudeMissing = false;
  let failGemini = false;
  let geminiLoginRequired = false;
  let geminiWeekly = 99;
  let geminiResetsAt = new Date(Date.now() + 4 * 86400000 + 3600000).toISOString();
  let geminiRequests = 0;
  let geminiFetchedAt = null;
  let loginChild;
  let colabAuthRequired = false;
  let colabRequests = 0;
  const openedUrls = [];
  const colabService = require("../src/main/colab-service");
  mock.method(colabService, "getColabQuota", async () => {
    colabRequests += 1;
    if (colabAuthRequired) throw Object.assign(new Error("Colab 需要重新授权：点击显示条上的 Colab 圆环开始授权。"), { code: "COLAB_AUTH_REQUIRED" });
    return {
      limitId: "colab", limitName: "Colab", planType: "unknown",
      primary: null, secondary: null, quotaGroups: null, credits: null,
      colab: { balanceUnits: 1942.17, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ["T4"], eligibleTpus: [] },
      remainingPercent: null, usedPercent: null, resetsAt: null,
      fetchedAt: new Date().toISOString()
    };
  });
  mock.method(electron.shell, "openExternal", async (url) => { openedUrls.push(url); return true; });
  const geminiService = require("../src/main/gemini-service");
  mock.method(geminiService, "resolveChromePath", () => "test-gemini-chrome");
  mock.method(geminiService, "geminiProfileDir", () => path.join(dir, "gemini-profile"));
  mock.method(geminiService, "getGeminiQuota", async () => {
    geminiRequests += 1;
    if (geminiLoginRequired) throw Object.assign(new Error("Gemini 需要登录：点击显示条上的 Gemini 圆环登录。"), { code: "GEMINI_LOGIN_REQUIRED" });
    if (failGemini) throw new Error("Gemini unavailable");
    return {
      limitId: "gemini", limitName: "Gemini", planType: "ULTRA", primary: null,
      secondary: { usedPercent: 100 - geminiWeekly, remainingPercent: geminiWeekly, windowDurationMins: 10080, resetsAt: geminiResetsAt },
      fetchedAt: geminiFetchedAt || new Date().toISOString()
    };
  });
  const daemonDir = path.join(dir, ".gemini", "antigravity", "daemon");
  await fs.mkdir(daemonDir, { recursive: true });
  await fs.writeFile(path.join(daemonDir, "hub_18080.json"), JSON.stringify({
    pid: process.pid, httpPort: 18080, csrfToken: "integration-local-token"
  }));
  mock.method(require("node:os"), "homedir", () => dir);
  const readFile = fs.readFile.bind(fs);
  mock.method(fs, "readFile", (filePath, ...args) => String(filePath).endsWith("credentials.toml")
    ? Promise.resolve('windsurf_api_key = "integration-test-key"') : readFile(filePath, ...args));
  mock.method(childProcess, "spawn", (_command, args, options) => {
    if (_command === "test-gemini-chrome") {
      assert.deepEqual(args, [`--user-data-dir=${path.join(dir, "gemini-profile")}`, "--no-first-run", "--no-default-browser-check", "https://gemini.google.com/usage"]);
      assert.equal(options.detached, true);
      assert.equal(options.windowsHide, false);
      loginChild = new EventEmitter();
      loginChild.unref = () => {};
      return loginChild;
    }
    assert.equal(options.windowsHide, true);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    child.stdin = { write(line) {
      const request = JSON.parse(line);
      if (request.method !== "initialize") codexRequests += 1;
      if (failCodex && request.method !== "initialize") {
        queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: request.id, error: { message: "Codex unavailable" } })}\n`)));
        return;
      }
      const result = request.method === "initialize" ? {} : { rateLimitsByLimitId: { codex: {
        planType: "plus",
        primary: { usedPercent: 92, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000 },
        secondary: { usedPercent: 100 - codexWeekly, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 604800 }
      } } };
      queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: request.id, result })}\n`)));
    } };
    return child;
  });
  mock.method(globalThis, "fetch", async (url, options) => {
    if (url.startsWith("http://127.0.0.1:18080/")) {
      assert.match(url, /\/RetrieveUserQuotaSummary$/);
      if (failAntigravity) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ response: { groups: [
        { displayName: "Gemini Models", buckets: [
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.78, resetTime: new Date(Date.now() + 604800000).toISOString() },
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.98, resetTime: new Date(Date.now() + 7200000).toISOString() }
        ] },
        { displayName: "Claude and GPT models", buckets: [
          { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.83, resetTime: new Date(Date.now() + 604800000).toISOString() },
          { bucketId: "3p-5h", window: "5h", remainingFraction: 0.68, resetTime: new Date(Date.now() + 10800000).toISOString() }
        ] }
      ].filter(group => !antigravityClaudeMissing || group.displayName === "Gemini Models") } }) };
    }
    if (url === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("code"), "4/test-auth-code");
      assert.ok(body.get("code_verifier"));
      return { ok: true, status: 200, json: async () => ({ access_token: "test-colab-access", refresh_token: "test-colab-refresh", expires_in: 3600 }) };
    }
    assert.fail(`Unexpected fetch: ${url}`);
  });
  const setToolTip = electron.Tray.prototype.setToolTip;
  let trayInstance;
  mock.method(electron.Tray.prototype, "setToolTip", function (value) { trayInstance = this; tooltip = value; return setToolTip.call(this, value); });
  const buildMenu = electron.Menu.buildFromTemplate.bind(electron.Menu);
  mock.method(electron.Menu, "buildFromTemplate", (template) => { trayItems = template; return buildMenu(template); });
  const load = Module._load;
  mock.method(Module, "_load", function (id, ...args) {
    if (id === "electron") return { ...electron, BrowserWindow: new Proxy(electron.BrowserWindow, {
      construct(Target, [options]) {
        const window = new Target({ ...options, webPreferences: { ...options.webPreferences, offscreen: true } });
        window.show = () => {};
        return window;
      }
    }) };
    return load.call(this, id, ...args);
  });
  const watchdog = setTimeout(() => { console.error("Provider integration timed out."); electron.app.exit(1); }, 25000);
  require("../src/main/main");
  await electron.app.whenReady();
  let window;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    window = electron.BrowserWindow.getAllWindows()[0];
    if (window && !window.webContents.isLoading() && await window.webContents.executeJavaScript("Boolean(window.codexQuota && document.getElementById('brandName'))")) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(window, "The app should create its real renderer");
  const js = (source) => window.webContents.executeJavaScript(source);
  const waitReady = () => js(`(async () => {
    for (let i = 0; i < 100; i++) {
      const value = await window.codexQuota.getQuotaState();
      if (value.status === 'ready' && !value.refreshing) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Both quotas did not become ready');
  })()`);
  async function checkTaskbarRings(percentages, signIn) {
    const metrics = await js(`(async () => {
      const metrics = [...document.querySelectorAll('.compact-metric')].filter(metric => metric.getBoundingClientRect().width > 0);
      await Promise.all(metrics.map(metric => metric.querySelector('.ring-app-icon')?.decode()));
      return metrics.map(metric => {
        const icon = metric.querySelector('.ring-app-icon');
        const gauge = metric.querySelector('.ring-gauge');
        const percent = metric.querySelector('.compact-metric-copy strong');
        const countdown = metric.querySelector('.compact-delta');
        const rect = metric.getBoundingClientRect();
        const textRect = percent.getBoundingClientRect();
        const countdownRect = countdown.getBoundingClientRect();
        return {
          icon: icon?.getAttribute('src'), loaded: icon?.naturalWidth > 0,
          percentage: percent.textContent, countdown: countdown.textContent,
          left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
          textFits: percent.scrollWidth <= percent.clientWidth && countdown.scrollWidth <= countdown.clientWidth
            && gauge.getBoundingClientRect().right <= textRect.left && textRect.right <= rect.right
            && countdownRect.right <= rect.right && textRect.top >= 0 && textRect.bottom <= countdownRect.top
            && countdownRect.bottom <= 48,
          labelHidden: !metric.querySelector('.compact-metric-label')?.getBoundingClientRect().width,
          stroke: getComputedStyle(metric.querySelector('.ring-progress')).stroke,
          color: getComputedStyle(percent).color,
          title: metric.title, ariaLabel: metric.getAttribute('aria-label')
        };
      });
    })()`);
    assert.deepEqual(metrics.map(metric => metric.icon), [
      "../../assets/providers/codex.png", "../../assets/providers/gemini.png",
      "../../assets/providers/antigravity.png", "../../assets/providers/claude.svg",
      "../../assets/providers/colab.ico"
    ], "The taskbar shows five rings in provider order for every theme");
    assert.deepEqual(metrics.map(metric => metric.percentage), percentages);
    const names = ["Codex", "Gemini", "Antigravity Gemini", "Antigravity Claude / GPT", "Colab"];
    metrics.forEach((metric, index) => {
      assert.ok(metric.loaded && metric.labelHidden && metric.textFits, `${names[index]} icon and stacked text fit without labels: ${JSON.stringify(metric)}`);
      assert.ok(metric.left >= 0 && metric.right <= 470 && metric.top >= 0 && metric.bottom <= 48, `${names[index]} fits the dock`);
      if (index > 0) assert.ok(metrics[index - 1].right <= metric.left, "Taskbar items do not overlap");
      assert.ok(/^(\d+[dhm]|--)$/.test(metric.countdown) || (index === 1 && metric.countdown === signIn)
        || (index === 4 && /^(\d+(\.\d+)?\/h|需授权|Authorize|--)$/.test(metric.countdown)), "Simple countdown, rate or sign-in text");
      assert.ok(metric.ariaLabel.startsWith(names[index]), "Accessible name identifies the weekly quota");
      assert.ok(metric.title, "Ring tooltip is present");
    });
    assert.equal(new Set(metrics.map(metric => metric.stroke)).size, 5, "Each provider keeps its ring color");
    assert.equal(await js("document.querySelector('.compact-antigravity').getBoundingClientRect().width"), 0, "The old Antigravity list is hidden");
    assert.equal(await js("[...document.querySelectorAll('.compact-track, .compact-controls, .compact-advice, .compact-reset-info, .compact-pace-signal')].every(element => element.getBoundingClientRect().width === 0)"), true, "The dock only shows ring items");
    return metrics;
  }
  const initial = await waitReady();
  assert.equal(initial.providers.codex.quota.secondary.remainingPercent, 60);
  assert.equal(initial.providers.antigravity.quota.secondary.remainingPercent, 78);
  assert.equal(initial.providers.gemini.quota.secondary.remainingPercent, 99);
  assert.equal(initial.providers.colab.quota.colab.balanceUnits, 1942.17);
  assert.deepEqual(trayItems.map((item) => item.type === "separator" ? "---" : item.label), ["刷新额度", "停靠到任务栏", "---", "退出"], "The tray menu stays minimal");
  assert.deepEqual(await js("[...document.querySelectorAll('#compactAntigravityGroups .antigravity-value')].map(e => e.textContent)"), ["78%", "83%"], "Display both actual weekly groups");
  assert.doesNotMatch(await js("document.getElementById('compactAntigravityGroups').textContent"), /98%|68%/, "Five-hour values must stay hidden");
  const docked = (await js("window.codexQuota.getCompactDisplayMode()")) === "taskbar";
  if (docked) await checkTaskbarRings(["60%", "99%", "78%", "83%", "1942"]);
  if (phase === "dual") {
    assert.deepEqual(await js("[document.body.dataset.compactTheme, document.body.dataset.compactDisplay]"), ["rings", "hud"]);
    await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await fs.writeFile(path.join(__dirname, "../artifacts/rings-hud.png"), (await window.webContents.capturePage()).toPNG());
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('.compact-metric'))
      .filter(metric => metric.querySelector('.ring-gauge')?.getBoundingClientRect().width > 0)
      .map(metric => metric.querySelector('.ring-app-icon')?.getAttribute('src'))`), [
      "../../assets/providers/codex.png", "../../assets/providers/gemini.png",
      "../../assets/providers/antigravity.png", "../../assets/providers/claude.svg",
      "../../assets/providers/colab.ico"
    ], "Rings HUD shows exactly five app icons in provider order");
    assert.equal(await js(`(async () => {
      await Promise.all([...document.querySelectorAll('.ring-app-icon')].map(icon => icon.decode()));
      return [...document.querySelectorAll('.ring-app-icon')].every(icon => icon.naturalWidth > 0);
    })()`), true, "All packaged provider icons load");
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('.compact-metric'))
      .filter(metric => metric.querySelector('.ring-gauge')?.getBoundingClientRect().width > 0)
      .map(metric => metric.querySelector('.compact-metric-copy strong').textContent)`), ["60%", "99%", "78%", "83%", "1942"]);
    assert.equal(await js(`Array.from(document.querySelectorAll('.compact-metric-label'))
      .every(label => label.getBoundingClientRect().width === 0)`), true, "Rings HUD hides provider labels");
    assert.equal(await js(`Array.from(document.querySelectorAll('.compact-metric'))
      .filter(metric => metric.querySelector('.ring-gauge')?.getBoundingClientRect().width > 0)
      .every(metric => {
        const countdown = metric.querySelector('.compact-delta').textContent;
        const isColab = metric.id === 'compactColab';
        const countdownOk = isColab ? /^(\\d+(\\.\\d+)?\\/h|--)$/.test(countdown) : /^(\\d+[dhm]|--)$/.test(countdown);
        const labelOk = isColab ? metric.title.startsWith('Colab') : metric.title === metric.getAttribute('aria-label') && metric.title.includes('周额度');
        return countdownOk && labelOk
          && metric.getBoundingClientRect().left >= 0 && metric.getBoundingClientRect().right <= innerWidth
          && metric.getBoundingClientRect().bottom <= innerHeight;
      })`), true, "Ring countdowns, accessible names and bounds are valid");
    const ringColors = await js(`['Weekly', 'Gemini', 'Antigravity', 'Claude', 'Colab'].map(name => getComputedStyle(document.getElementById('ringProgress' + name)).stroke)`);
    assert.equal(new Set(ringColors).size, 5, "Every provider has a distinct ring color");
    codexWeekly = 3;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("getComputedStyle(document.getElementById('ringProgressWeekly')).stroke"), ringColors[0], "Low quota keeps its provider ring color");
    assert.equal(await js("getComputedStyle(document.getElementById('compactWeeklyText')).color"), "rgb(255, 107, 91)");
    codexWeekly = 60;
    failAntigravity = true;
    const staleRings = await js("window.codexQuota.refreshQuota()");
    assert.ok(Date.now() - Date.parse(staleRings.providers.antigravity.lastUpdatedAt) < 30000);
    assert.deepEqual(await js(`['compactAntigravityGemini', 'compactAntigravityClaude'].map(id => {
      const metric = document.getElementById(id);
      return [metric.dataset.stale, metric.title === document.querySelector('.compact-antigravity').title];
    })`), [["true", true], ["true", true]], "Both Antigravity rings disclose fresh cached data after a failed refresh");
    failAntigravity = false;
    antigravityClaudeMissing = true;
    await js("window.codexQuota.refreshQuota()");
    assert.deepEqual(await js("['compactAntigravityClaudeText', 'compactAntigravityClaudeDelta'].map(id => document.getElementById(id).textContent)"), ["--", "--"], "A missing weekly group leaves an empty ring");
    assert.equal(await js(`(() => {
      const progress = document.getElementById('ringProgressClaude');
      return progress.style.strokeDasharray === progress.style.strokeDashoffset;
    })()`), true);
    antigravityClaudeMissing = false;
    geminiLoginRequired = true;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "需登录");
    assert.equal(await js("document.getElementById('compactGeminiText').textContent"), "--");
    assert.equal(await js("Number(document.getElementById('ringProgressGemini').style.strokeDashoffset) > 97"), true);
    geminiLoginRequired = false;
    for (const [offset, expected] of [[49 * 3600000, "2d"], [47.5 * 3600000, "47h"], [90 * 60000, "1h"], [35.5 * 60000, "35m"], [30000, "1m"], [-1000, "0h"]]) {
      geminiResetsAt = new Date(Date.now() + offset).toISOString();
      await js("window.codexQuota.refreshQuota()");
      assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), expected);
    }
    for (const resetsAt of [undefined, null, "invalid-date"]) {
      geminiResetsAt = resetsAt;
      await js("window.codexQuota.refreshQuota()");
      assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "--");
    }
    geminiResetsAt = new Date(Date.now() + 4 * 86400000 + 3600000).toISOString();
    await js("window.codexQuota.refreshQuota()");
    await fs.writeFile(path.join(__dirname, "../artifacts/rings-hud.png"), (await window.webContents.capturePage()).toPNG());
  }
  assert.deepEqual(await js("['compactWeeklyLabel', 'compactWeeklyText', 'compactGeminiLabel', 'compactGeminiText'].map(id => document.getElementById(id).textContent)"), docked ? ["Codex", "60%", "Gemini", "99%"] : ["C7d", "60%", "G7d", "99%"]);
  assert.equal(await js("document.getElementById('providerBtn')"), null);
  assert.equal(await js("typeof window.codexQuota.getProvider"), "undefined");
  assert.equal(await js("typeof window.codexQuota.setProvider"), "undefined");
  assert.equal(await js("typeof window.codexQuota.onProviderChanged"), "undefined");
  assert.equal(trayItems.some((item) => /切换到/.test(item.label || "")), false);
  assert.equal(tooltip, "Codex 7d 60% · Gemini 7d 99% · Antigravity 7d Gemini 78% / Claude / GPT 83% · Colab 1942单元");
  if (phase === "legacy" || phase === "wide") {
    assert.equal(window.getBounds().x, phase === "wide" ? 810 : 850, "Resizing an old dock preserves its right edge");
    assert.equal(window.getBounds().width, 470);
    console.log(`Verified ${phase === "wide" ? "780px" : "legacy 320px"} dock position migration preserves the right edge.`);
  } else if (phase === "restart") {
    assert.equal((await js("window.codexQuota.getSignalSettings()")).quotaRefreshMs, 120000);
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "taskbar", "Dock mode survives a restart");
    const expected = JSON.parse(await fs.readFile(path.join(dir, "dock-expected.json"), "utf8"));
    assert.deepEqual(window.getBounds(), expected.docked, "The horizontal dock adjustment survives a restart");
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "topStrip");
    assert.deepEqual(window.getBounds(), expected.undocked, "The previous compact position survives a docked restart");
    assert.ok(codexRequests > 0 && geminiRequests > 0);
    console.log("Verified all providers, signal settings, docked position, and undocking restoration after an Electron restart.");
  } else {
    await js("window.codexQuota.setCompactMode(false)");
    assert.deepEqual(await js("['primaryLabel', 'geminiLabel', 'remaining'].map(id => document.getElementById(id).textContent)"), ["Codex 7天", "Gemini 7天", "60%"]);
    assert.equal(await js("document.getElementById('liquidFill').style.height"), "60%");
    assert.match(await js("document.getElementById('primaryText').textContent"), /^60%/);
    await js("document.getElementById('langBtn').click()");
    assert.deepEqual(await js("['primaryLabel', 'geminiLabel'].map(id => document.getElementById(id).textContent)"), ["Codex 7d", "Gemini 7d"]);
    assert.equal(await js(`(() => {
      const brand = document.querySelector('.brand').getBoundingClientRect();
      const actions = document.querySelector('.window-actions').getBoundingClientRect();
      return brand.right <= actions.left;
    })()`), true, "The full-window title must fit beside its controls");
    await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await fs.writeFile(path.join(__dirname, "../artifacts/dual-weekly-full.png"), (await window.webContents.capturePage()).toPNG());

    geminiWeekly = 2;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('remaining').textContent"), "2%", "Gemini participates in the lowest weekly remaining value");
    assert.match(await js("document.getElementById('compactAdviceText').className"), /critical/);
    failGemini = true;
    const noGemini = await js("window.codexQuota.refreshQuota()");
    assert.equal(noGemini.status, "partial");
    assert.equal(noGemini.providers.gemini.quota.secondary.remainingPercent, 2, "Keep the snapshot for caching");
    assert.equal(await js("document.getElementById('remaining').textContent"), "2%", "Unexpired last-good Gemini data still participates in the meter");
    assert.equal(await js("document.getElementById('compactGeminiText').textContent"), "2%");
    assert.match(await js("document.getElementById('geminiText').textContent"), /^2%/);
    assert.equal(await js("document.getElementById('compactGemini').dataset.stale"), "true");
    assert.equal(await js("document.getElementById('compactGemini').title"), `Updated ${new Date(noGemini.providers.gemini.lastUpdatedAt).toTimeString().slice(0, 5)} · latest refresh failed`);
    assert.equal(await js("document.getElementById('compactGeminiFill').style.width"), "2%");
    assert.match(tooltip, /Gemini 7d 2%/);
    geminiLoginRequired = true;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "Sign in");
    assert.equal(await js("document.getElementById('compactGeminiText').textContent"), "--", "Sign-in failures hide the last-good percent");
    assert.match(tooltip, /Gemini 需登录/);
    await js("document.getElementById('langBtn').click()");
    assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "需登录");
    assert.equal(await js("document.getElementById('compactGemini').dataset.stale"), undefined);
    const clickGemini = (dx = 0) => js(`(() => {
      const ring = document.getElementById('compactGemini');
      ring.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 300, screenY: 300 }));
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, screenX: 300 + ${dx}, screenY: 300 }));
    })()`).then(() => new Promise(resolve => setTimeout(resolve, 100)));
    assert.equal(await js("document.getElementById('compactGemini').dataset.action"), "gemini-login");
    assert.equal(await js("document.getElementById('compactGemini').title"), "点击登录 Gemini");
    loginChild = null;
    await clickGemini(12);
    assert.equal(loginChild, null, "Dragging across the Gemini ring does not open the login window");
    const beforeLogin = geminiRequests;
    await clickGemini();
    assert.ok(loginChild, "Clicking the Gemini ring opens a visible, detached Chrome");
    failGemini = false;
    geminiLoginRequired = false;
    geminiWeekly = 99;
    loginChild.emit("exit", 0);
    await waitReady();
    assert.ok(geminiRequests > beforeLogin, "Closing the login Chrome refreshes quota");
    assert.equal(await js("document.getElementById('compactGemini').hasAttribute('data-action')"), false);
    loginChild = null;
    await clickGemini();
    assert.equal(loginChild, null, "Clicking a signed-in Gemini ring does nothing");
    assert.equal(await js("document.getElementById('compactGemini').hasAttribute('data-stale')"), false);
    assert.equal(await js("getComputedStyle(document.getElementById('compactGemini')).opacity"), "1");

    colabAuthRequired = true;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactColabDelta').textContent"), "需授权");
    assert.equal(await js("document.getElementById('compactColabText').textContent"), "--");
    assert.equal(await js("document.getElementById('compactColab').dataset.action"), "colab-auth");
    assert.equal(await js("document.getElementById('compactColab').title"), "点击授权 Colab");
    assert.match(tooltip, /Colab 需授权/);
    const clickColab = (dx = 0) => js(`(() => {
      const ring = document.getElementById('compactColab');
      ring.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 300, screenY: 300 }));
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, screenX: 300 + ${dx}, screenY: 300 }));
    })()`).then(() => new Promise(resolve => setTimeout(resolve, 100)));
    await clickColab(12);
    assert.equal(openedUrls.length, 0, "Dragging across the Colab ring does not start authorization");
    const beforeColabAuth = colabRequests;
    await clickColab();
    assert.equal(openedUrls.length, 1, "Clicking the Colab ring opens the authorize URL in the default browser");
    const authorizeUrl = new URL(openedUrls[0]);
    assert.equal(authorizeUrl.host, "accounts.google.com");
    assert.equal(authorizeUrl.searchParams.get("client_id"), "764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com");
    assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authorizeUrl.searchParams.get("code_challenge"));
    assert.match(authorizeUrl.searchParams.get("scope"), /colaboratory/);
    const findAuthWindow = async () => {
      for (let i = 0; i < 100; i++) {
        const candidate = electron.BrowserWindow.getAllWindows().find((item) => item !== window && !item.isDestroyed());
        if (candidate && !candidate.webContents.isLoading() && await candidate.webContents.executeJavaScript("Boolean(window.codexQuota)")) return candidate;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    };
    let authWindow = await findAuthWindow();
    assert.ok(authWindow, "The Colab auth prompt window opens");
    await authWindow.webContents.executeJavaScript("window.codexQuota.cancelColabAuth()");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(authWindow.isDestroyed(), "Cancelling closes the auth window without saving");
    await clickColab();
    assert.equal(openedUrls.length, 2);
    authWindow = await findAuthWindow();
    assert.ok(authWindow, "The auth window reopens for a second attempt");
    colabAuthRequired = false;
    await authWindow.webContents.executeJavaScript("window.codexQuota.submitColabAuthCode('4/test-auth-code')");
    await waitReady();
    assert.ok(colabRequests > beforeColabAuth, "Submitting the code refreshes quota");
    assert.ok(authWindow.isDestroyed(), "A successful exchange closes the auth window");
    const savedColabToken = JSON.parse(await fs.readFile(path.join(process.env.APPDATA, "codex-quota-widget", "colab-token.json"), "utf8"));
    assert.equal(savedColabToken.access_token, "test-colab-access");
    assert.equal(savedColabToken.refresh_token, "test-colab-refresh");
    assert.ok(Date.parse(savedColabToken.expiry) > Date.now());
    assert.equal(await js("document.getElementById('compactColab').hasAttribute('data-action')"), false);
    assert.equal(await js("document.getElementById('compactColabText').textContent"), "1942");
    assert.equal(await js("document.getElementById('compactColabDelta').textContent"), "0/h");
    assert.match(await js("document.getElementById('compactColab').getAttribute('aria-label')"), /^Colab · 1942 计算单元 · 0\/h · 0 会话$/);
    assert.equal(await js("Number(document.getElementById('ringProgressColab').style.strokeDashoffset) < 1"), true, "Colab ring renders full while units are known");

    await js("document.getElementById('langBtn').click()");

    for (const resetsAt of [new Date(Date.now() - 1000).toISOString(), undefined, null, "invalid-date"]) {
      geminiResetsAt = resetsAt;
      await js("window.codexQuota.refreshQuota()");
      await js("window.codexQuota.refreshQuota()");
      failGemini = true;
      await js("window.codexQuota.refreshQuota()");
      assert.deepEqual(await js("['compactGeminiText', 'compactGeminiDelta', 'geminiText'].map(id => document.getElementById(id).textContent)"), ["--", "--", "--"], `Unavailable after failure with reset ${resetsAt}`);
      assert.equal(await js("document.getElementById('compactGemini').hasAttribute('data-stale')"), false);
      assert.equal(await js("document.getElementById('compactGeminiFill').style.width"), "0%");
      assert.equal(await js("document.getElementById('remaining').textContent"), "60%");
      assert.match(tooltip, /Gemini --/);
      geminiLoginRequired = true;
      await js("window.codexQuota.refreshQuota()");
      assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "Sign in");
      assert.match(tooltip, /Gemini 需登录/);
      geminiLoginRequired = false;
      failGemini = false;
    }
    geminiResetsAt = new Date(Date.now() + 4 * 86400000 + 3600000).toISOString();
    geminiFetchedAt = new Date(Date.now() - 31 * 60000).toISOString();
    await js("window.codexQuota.refreshQuota()");
    failGemini = true;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactGeminiText').textContent"), "--", "Last-good data older than 30 minutes is not shown");
    assert.equal(await js("document.getElementById('compactGemini').hasAttribute('data-stale')"), false);
    assert.match(tooltip, /Gemini --/);
    failGemini = false;
    geminiFetchedAt = null;
    await js("window.codexQuota.refreshQuota()");

    failCodex = true;
    // A refresh already in flight (login exit or schedule) predates failCodex; start a fresh one after it.
    await js("window.codexQuota.refreshQuota()");
    const partial = await js("window.codexQuota.refreshQuota()");
    assert.equal(partial.status, "partial");
    assert.equal(partial.providers.codex.status, "error");
    assert.deepEqual(await js("['compactWeeklyText', 'compactGeminiText'].map(id => document.getElementById(id).textContent)"), ["60%", "99%"]);
    assert.equal(await js("document.getElementById('compactWeeklyText').closest('.compact-metric').dataset.stale"), "true");
    assert.equal(await js("getComputedStyle(document.getElementById('compactWeeklyText').closest('.compact-metric')).opacity"), "0.55");
    assert.equal(await js("document.getElementById('compactWeeklyText').closest('.compact-metric').title"), `Updated ${new Date(partial.providers.codex.lastUpdatedAt).toTimeString().slice(0, 5)} · latest refresh failed`);
    assert.equal(await js("document.getElementById('compactWeeklyFill').style.width"), "60%");
    assert.match(await js("document.getElementById('statusText').textContent"), /Codex.*unavailable/i);
    assert.equal(tooltip, "Codex 7d 60% · Gemini 7d 99% · Antigravity 7d Gemini 78% / Claude / GPT 83% · Colab 1942单元");
    await js("document.getElementById('langBtn').click()");
    assert.match(await js("document.getElementById('statusText').textContent"), /Codex.*不可用/);
    assert.match(await js("document.getElementById('primaryText').textContent"), /^60%/);
    assert.match(await js("document.getElementById('compactWeeklyText').closest('.compact-metric').title"), /^上次更新 \d{2}:\d{2} · 本次读取失败$/);
    failGemini = true;
    const onlyAntigravity = await js("window.codexQuota.refreshQuota()");
    assert.equal(onlyAntigravity.status, "partial");
    assert.equal(await js("document.getElementById('remaining').textContent"), "60%", "Unexpired failed providers still participate in the minimum");
    failAntigravity = true;
    assert.equal((await js("window.codexQuota.refreshQuota()")).status, "partial", "Colab stays healthy while the other three providers fail");
    assert.deepEqual(await js("['compactWeeklyText', 'compactGeminiText', 'remaining'].map(id => document.getElementById(id).textContent)"), ["60%", "99%", "60%"]);
    assert.deepEqual(await js("[...document.querySelectorAll('#compactAntigravityGroups .antigravity-value')].map(e => e.textContent)"), ["78%", "83%"]);
    assert.deepEqual(await js("[...document.querySelectorAll('#antigravityGroups .antigravity-value')].map(e => e.textContent)"), ["78%", "83%"]);
    assert.equal(await js("document.querySelectorAll('[data-stale=\"true\"]').length"), 3, "Every failed provider is marked without changing the aggregate error status");
    assert.match(await js("document.querySelector('.compact-antigravity').title"), /^上次更新 \d{2}:\d{2} · 本次读取失败$/);
    assert.equal(await js("document.querySelector('#compactAntigravityGroups .antigravity-group').title === document.querySelector('.compact-antigravity').title"), true, "Group tooltips also disclose the failed refresh");
    assert.equal(tooltip, "Codex 7d 60% · Gemini 7d 99% · Antigravity 7d Gemini 78% / Claude / GPT 83% · Colab 1942单元");
    await fs.writeFile(path.join(__dirname, "../artifacts/stale-quota-full.png"), (await window.webContents.capturePage()).toPNG());
    await js("window.codexQuota.setCompactMode(true)");
    await fs.writeFile(path.join(__dirname, "../artifacts/stale-quota-compact.png"), (await window.webContents.capturePage()).toPNG());
    await js("window.codexQuota.setCompactMode(false)");
    failAntigravity = false;
    failGemini = false;
    const reverse = await js("window.codexQuota.refreshQuota()");
    assert.equal(reverse.providers.gemini.status, "ready");
    assert.equal(reverse.providers.codex.status, "error");
    assert.deepEqual(await js("['compactWeeklyText', 'compactGeminiText'].map(id => document.getElementById(id).textContent)"), ["60%", "99%"]);
    assert.equal(await js("document.querySelectorAll('[data-stale=\"true\"]').length"), 1, "Only Codex stays stale after the other providers recover");
    assert.equal(await js("document.querySelector('[data-stale=\"true\"]') === document.getElementById('compactWeeklyText').closest('.compact-metric')"), true);
    failCodex = false;
    geminiWeekly = 4;
    await trayItems.find((item) => item.label === "刷新额度").click();
    await waitReady();
    assert.equal(await js("document.querySelectorAll('[data-stale=\"true\"]').length"), 0, "Recovery removes every stale marker");
    assert.match(await js("document.getElementById('compactAdviceText').className"), /critical/);
    assert.match(await js("document.getElementById('compactAdviceText').title"), /Codex.*Gemini/);
    assert.equal(await js("document.getElementById('remaining').textContent"), "4%");
    geminiWeekly = 99;
    codexWeekly = 3;
    await js("window.codexQuota.refreshQuota()");
    assert.match(await js("document.getElementById('compactAdviceText').className"), /critical/);
    assert.equal(await js("document.getElementById('remaining').textContent"), "3%");
    codexWeekly = 60;
    await js("window.codexQuota.refreshQuota()");
    failAntigravity = true;
    const noAntigravity = await js("window.codexQuota.refreshQuota()");
    assert.equal(noAntigravity.status, "partial");
    assert.deepEqual(await js("['compactWeeklyText', 'compactGeminiText'].map(id => document.getElementById(id).textContent)"), ["60%", "99%"]);
    failAntigravity = false;
    await js("window.codexQuota.refreshQuota()");
    await js("window.codexQuota.setSignalSettings({ quotaRefreshMs: 120000 })");
    await js("window.codexQuota.setCompactMode(true)");
    await js("window.codexQuota.setCompactScale(0.46)");
    await fs.writeFile(path.join(__dirname, "../artifacts/dual-weekly-compact.png"), (await window.webContents.capturePage()).toPNG());
    await js("window.codexQuota.setCompactExpanded(true)");
    await js("document.body.dataset.compactExpanded = 'true'");
    await js("new Promise(resolve => setTimeout(resolve, 200))");
    assert.match(await js("document.getElementById('compactCodexStatus').textContent"), /.+/);
    await fs.writeFile(path.join(__dirname, "../artifacts/dual-weekly-expanded.png"), (await window.webContents.capturePage()).toPNG());
    codexWeekly = 0;
    await js("window.codexQuota.refreshQuota()");
    await js("document.getElementById('langBtn').click()");
    assert.equal(await js("document.getElementById('compactWeeklyText').textContent"), "0%");
    assert.equal(await js("document.getElementById('remaining').textContent"), "0%");
    assert.equal(await js(`['compactCodexStatus'].every(id => {
      const element = document.getElementById(id);
      return element.scrollWidth <= element.clientWidth;
    })`), true, "Expanded provider status labels must be readable without truncation");
    assert.equal(await js(`(() => {
      const panel = document.getElementById('compactResetInfo').getBoundingClientRect();
      const reset = document.getElementById('compactWeeklyResetText').getBoundingClientRect();
      return reset.right <= panel.right;
    })()`), true, "English pace advice must leave the weekly reset visible inside the expanded HUD");
    await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await fs.writeFile(path.join(__dirname, "../artifacts/dual-weekly-expanded-en.png"), (await window.webContents.capturePage()).toPNG());
    codexWeekly = 60;
    await js("window.codexQuota.refreshQuota()");
    await js("document.getElementById('langBtn').click()");
    const workArea = electron.screen.getPrimaryDisplay().workArea;
    window.setPosition(workArea.x + 100, workArea.y);
    await js("window.codexQuota.snapCompactWindow()");
    await js("window.codexQuota.setCompactExpanded(true)");
    await js("document.body.dataset.compactExpanded = 'true'");
    await js("new Promise(resolve => setTimeout(resolve, 200))");
    assert.equal(await js(`['Weekly', 'Gemini'].every(name => {
      const label = document.createRange();
      label.selectNodeContents(document.getElementById('compact' + name + 'Label'));
      return label.getBoundingClientRect().right < document.getElementById('compact' + name + 'Text').getBoundingClientRect().left;
    })`), true, "C7d and G7d must not overlap their quotas in the expanded top strip");
    await fs.writeFile(path.join(__dirname, "../artifacts/dual-weekly-strip.png"), (await window.webContents.capturePage()).toPNG());
    await js("window.codexQuota.setCompactExpanded(false)");
    const undockedBounds = window.getBounds();
    const dockItem = trayItems.find((item) => /停靠到任务栏/.test(item.label || ""));
    assert.ok(dockItem, "The tray must offer Dock to taskbar");
    assert.equal(dockItem.type, "checkbox");
    assert.equal(dockItem.checked, false);
    await dockItem.click();
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "taskbar");
    assert.equal(await js("[...document.querySelectorAll('.ring-gauge')].filter(ring => ring.getBoundingClientRect().width > 0).length"), 5, "The taskbar dock shows five rings");
    const dockRings = await checkTaskbarRings(["60%", "99%", "78%", "83%", "1942"]);
    await fs.writeFile(path.join(__dirname, "../artifacts/taskbar-rings.png"), (await window.webContents.capturePage()).toPNG());
    for (let theme = 0; theme < 3; theme++) {
      await js("document.getElementById('compactThemeBtn').click()");
      await checkTaskbarRings(["60%", "99%", "78%", "83%", "1942"]);
    }
    codexWeekly = 3;
    failAntigravity = true;
    await js("window.codexQuota.refreshQuota()");
    const lowDockRings = await checkTaskbarRings(["3%", "99%", "78%", "83%", "1942"]);
    assert.equal(lowDockRings[0].color, "rgb(255, 107, 91)");
    assert.equal(lowDockRings[0].stroke, dockRings[0].stroke, "Low taskbar quota keeps the provider's ring color");
    assert.deepEqual(await js("['compactAntigravityGemini', 'compactAntigravityClaude'].map(id => document.getElementById(id).dataset.stale)"), ["true", "true"], "Both taskbar Antigravity rings disclose cached data");
    assert.equal(await js("['compactAntigravityGemini', 'compactAntigravityClaude'].every(id => document.getElementById(id).title === document.querySelector('.compact-antigravity').title)"), true, "Stale taskbar tooltips disclose the failed refresh");
    codexWeekly = 60;
    failAntigravity = false;
    antigravityClaudeMissing = true;
    await js("window.codexQuota.refreshQuota()");
    await checkTaskbarRings(["60%", "99%", "78%", "--", "1942"]);
    assert.equal(await js("document.getElementById('compactAntigravityClaudeDelta').textContent"), "--");
    assert.equal(await js("document.getElementById('ringProgressClaude').style.strokeDashoffset === document.getElementById('ringProgressClaude').style.strokeDasharray"), true, "Missing taskbar group has an empty ring");
    antigravityClaudeMissing = false;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).checked, true);
    const displayBounds = electron.screen.getDisplayMatching(undockedBounds).bounds;
    assert.deepEqual(window.getBounds(), {
      x: displayBounds.x + displayBounds.width - 770,
      y: displayBounds.y + displayBounds.height - 48,
      width: 470,
      height: 48
    }, "Dock uses full display bounds, with room for the tray");
    assert.equal(window.isResizable(), false);
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "topStrip");
    assert.deepEqual(window.getBounds(), undockedBounds, "Undocking restores the previous compact position and mode");
    await js("window.codexQuota.setCompactMode(true)");
    window.setPosition(workArea.x + 200, workArea.y + 180);
    const hudBounds = window.getBounds();
    await js("window.codexQuota.setCompactMode(false)");
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "hud");
    assert.deepEqual(window.getPosition(), [hudBounds.x, hudBounds.y], "Docking from full view remembers the previous compact HUD position");
    assert.equal(await js("window.codexQuota.getCompactScale()"), 0.46);
    window.setPosition(undockedBounds.x, undockedBounds.y);
    await js("window.codexQuota.snapCompactWindow()");
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    const dockedBounds = window.getBounds();
    await js("window.codexQuota.moveCompactWindow(45, -180)");
    const draggedBounds = window.getBounds();
    assert.ok(Math.abs(draggedBounds.x - dockedBounds.x - 45) <= 1, "Horizontal drag allows Windows DPI rounding");
    assert.deepEqual({ ...draggedBounds, x: dockedBounds.x }, dockedBounds, "Dragging stays at the same taskbar height");
    await js("window.codexQuota.snapCompactWindow()");
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "taskbar", "Finishing a drag must not turn docking into a normal HUD");
    assert.equal(await js("window.codexQuota.setCompactExpanded(true)"), false);
    await js("window.codexQuota.setCompactScale(1.25)");
    assert.deepEqual(window.getBounds(), draggedBounds, "Hover and scale requests cannot resize the dock");
    assert.equal(await js("document.body.dataset.compactDisplay"), "taskbar");
    await checkTaskbarRings(["60%", "99%", "78%", "83%", "1942"]);
    await js(`document.getElementById('compactHud').dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true, clientX: 20, clientY: 20
    }))`);
    assert.equal(await js("document.body.dataset.compactExpanded"), "false", "Hover leaves the dock as a single row");
    await js(`document.getElementById('compactHud').dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true, button: 0, clientX: 20, clientY: 20, screenX: 100, screenY: 100
    }));
    window.dispatchEvent(new MouseEvent('mousemove', { screenX: 132, screenY: 160 }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0 }));`);
    await js("new Promise(resolve => setTimeout(resolve, 100))");
    assert.equal(window.getBounds().x, draggedBounds.x + 32, "The renderer's drag handlers move the dock");
    assert.equal(window.getBounds().y, draggedBounds.y);
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "taskbar");
    codexWeekly = 100;
    geminiWeekly = 100;
    await js("window.codexQuota.refreshQuota()");
    await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await checkTaskbarRings(["100%", "100%", "78%", "83%", "1942"]);
    await js("new Promise(resolve => setTimeout(resolve, 350))");
    await fs.writeFile(path.join(__dirname, "../artifacts/taskbar-dock.png"), (await window.webContents.capturePage()).toPNG());
    geminiLoginRequired = true;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "需登录");
    assert.equal(await js("document.getElementById('compactGeminiText').textContent"), "--");
    assert.equal(await js("document.getElementById('compactGemini').dataset.stale"), undefined);
    await checkTaskbarRings(["100%", "--", "78%", "83%", "1942"], "需登录");
    await js("document.getElementById('langBtn').click()");
    assert.equal(await js("document.getElementById('compactGeminiDelta').textContent"), "Sign in");
    await checkTaskbarRings(["100%", "--", "78%", "83%", "1942"], "Sign in");
    await js("new Promise(resolve => setTimeout(resolve, 350))");
    await fs.writeFile(path.join(__dirname, "../artifacts/taskbar-gemini-login.png"), (await window.webContents.capturePage()).toPNG());
    geminiLoginRequired = false;
    await js("window.codexQuota.refreshQuota()");
    assert.equal(await js("document.getElementById('compactGemini').hasAttribute('data-stale')"), false);
    await js("document.getElementById('langBtn').click()");
    const lastDockedBounds = window.getBounds();
    window.destroy();
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    trayInstance.emit("click");
    for (let i = 0; i < 100; i++) {
      window = electron.BrowserWindow.getAllWindows()[0];
      if (window && !window.webContents.isLoading() && await js("Boolean(window.codexQuota && document.getElementById('brandName'))")) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(await js("window.codexQuota.getCompactDisplayMode()"), "topStrip");
    assert.deepEqual(window.getBounds(), undockedBounds, "Undocking after the hidden window is released still restores its position");
    await trayItems.find((item) => /停靠到任务栏/.test(item.label || "")).click();
    assert.deepEqual(window.getBounds(), lastDockedBounds, "Recreating the window retains the docked x");
    await js("window.codexQuota.setSignalSettings({ quotaRefreshMs: 120000 })");
    await fs.writeFile(path.join(dir, "dock-expected.json"), JSON.stringify({ docked: window.getBounds(), undocked: undockedBounds }));
    console.log("Verified five-provider Electron HUD, full view, bilingual Gemini login, Colab re-auth flow, tray login refresh, lowest weekly quota, dock layout, window recreation, isolated failures and recovery (mock quota services).");
  }
  clearTimeout(watchdog);
  electron.app.quit();
}
