const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { mock } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { getGeminiQuota, resolveChromePath, geminiProfileDir } = require("../src/main/gemini-service");

const PAGE = `Usage limits
ULTRA
Your plan's limits determine how much you can use Gemini over time. Advanced models and features can take up more usage. Learn more
Updated just now
Current usage
info
0% used
Resets at 5:48 PM
Weekly limit
Resets Dec 7 at 12:48 AM
1% used
Get 20x more usage than AI Pro
¥32,000/month
Upgrade
Usage settings
Extra usage
Off
arrow_forward_ios`;

function fakeChrome({ text = PAGE, url = "https://gemini.google.com/usage", earlyExit = false, hang = false, hangClose = false, cdpError = false, malformed = false } = {}) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  const requests = [];
  child.kill = () => { child.killed = true; child.signalCode = "SIGTERM"; child.emit("exit", null, "SIGTERM"); };
  child.stdio = [null, null, null, new Writable({ write(chunk, _encoding, callback) {
    const request = JSON.parse(chunk.toString().replace(/\0$/, ""));
    requests.push(request);
    if (hang || (hangClose && request.method === "Browser.close")) { callback(); return; }
    let result = {};
    if (request.method === "Target.createTarget") result = { targetId: "target" };
    if (request.method === "Target.attachToTarget") result = { sessionId: "session" };
    if (request.method === "Runtime.evaluate") result = { result: { value: request.params.expression.includes("location") ? url : typeof text === "function" ? text() : text } };
    queueMicrotask(() => {
      const reply = Buffer.from(malformed && request.method === "Runtime.evaluate" ? "private-page-text https://example.com/?secret=token\0" : `${JSON.stringify(cdpError && request.method === "Runtime.evaluate"
        ? { id: request.id, error: { message: "private page cookie https://example.com/?secret=token" } }
        : { id: request.id, result })}\0`);
      child.stdio[4].write(reply.subarray(0, 7));
      child.stdio[4].write(reply.subarray(7));
      if (request.method === "Browser.close") { child.exitCode = 0; child.emit("exit", 0); }
    });
    callback();
  } }), new PassThrough()];
  return {
    child, requests,
    spawn(command, args, options) {
      assert.equal(command, "test-chrome");
      assert.ok(args.includes("--remote-debugging-pipe"));
      assert.ok(args.includes("--headless=new"));
      assert.equal(options.windowsHide, true);
      assert.deepEqual(options.stdio, ["ignore", "ignore", "ignore", "pipe", "pipe"]);
      if (earlyExit) queueMicrotask(() => { child.exitCode = 0; child.emit("exit", 0); });
      return child;
    }
  };
}

(async () => {
  const envKeys = ["GEMINI_CHROME_PATH", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"];
  const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const candidates = ["override-chrome", path.join("programs", "Google/Chrome/Application/chrome.exe"),
    path.join("programs-x86", "Google/Chrome/Application/chrome.exe"), path.join("local-apps", "Google/Chrome/Application/chrome.exe")];
  Object.assign(process.env, { GEMINI_CHROME_PATH: candidates[0], ProgramFiles: "programs", "ProgramFiles(x86)": "programs-x86", LOCALAPPDATA: "local-apps" });
  let firstExisting = 0;
  const exists = mock.method(fs, "existsSync", (candidate) => candidates.indexOf(candidate) >= firstExisting);
  try {
    for (firstExisting = 0; firstExisting < 4; firstExisting++) assert.equal(resolveChromePath(), candidates[firstExisting]);
    assert.throws(resolveChromePath, { message: "未找到 Google Chrome，无法读取 Gemini 额度。" });
  } finally {
    exists.mock.restore();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
  assert.equal(geminiProfileDir(), path.join(process.env.APPDATA, "codex-quota-widget-gemini-chrome"));
  const chrome = fakeChrome();
  const quota = await getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: chrome.spawn, now: () => new Date(2026, 11, 2, 10) });
  assert.equal(quota.usedPercent, 1);
  assert.equal(quota.remainingPercent, 99);
  assert.equal(quota.planType, "ULTRA");
  assert.equal(quota.primary, null);
  assert.equal(quota.secondary.windowDurationMins, 10080);
  assert.equal(quota.resetsAt, new Date(2026, 11, 7, 0, 48).toISOString());
  assert.equal(chrome.child.exitCode, 0, "Successful reads close Chrome");
  assert.equal(quota.fetchedAt, new Date(2026, 11, 2, 10).toISOString());
  assert.equal(quota.secondary.usedPercent, 1);
  assert.equal(quota.credits, null);
  assert.equal(chrome.child.stdio[3].destroyed, true, "Release Chrome's pipe handles after cleanup");

  for (const [reset, current, expected] of [
    ["December 7 at 12:48 AM", new Date(2026, 11, 31), new Date(2027, 11, 7, 0, 48)],
    ["Jan 2 at 12:00 PM", new Date(2026, 11, 31), new Date(2027, 0, 2, 12)],
    ["Dec 1 at 11:00 PM", new Date(2026, 11, 2, 10), new Date(2026, 11, 1, 23)],
    ["at 5:48 PM", new Date(2026, 11, 2, 18), new Date(2026, 11, 3, 17, 48)],
    ["at 5:48 PM", new Date(2026, 11, 2, 10), new Date(2026, 11, 2, 17, 48)],
    ["tomorrow at 5:48 PM", new Date(2026, 11, 31, 10), new Date(2027, 0, 1, 17, 48)],
    ["sometime later", new Date(2026, 11, 2), null],
    ["Dec 32 at 12:00 AM", new Date(2026, 11, 2), null]
  ]) {
    const fixture = fakeChrome({ text: PAGE.replace("Dec 7 at 12:48 AM", reset) });
    const value = await getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: fixture.spawn, now: () => current });
    assert.equal(value.resetsAt, expected?.toISOString() ?? null, reset);
    assert.equal(fixture.child.exitCode, 0);
  }

  const reordered = fakeChrome({ text: "Usage limits\nnot a plan\nCurrent usage\n88% used\nWeekly limit\ninfo 2.5% used\nResets at 5:48 PM\nUsage settings\n99% used" });
  const decimal = await getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: reordered.spawn });
  assert.equal(decimal.remainingPercent, 97.5);
  assert.equal(decimal.planType, "unknown");
  for (const usage of ["101% used", "-1% used", "private-page-text", ""]) {
    const fixture = fakeChrome({ text: `Usage limits\nULTRA\nCurrent usage\n33% used\nWeekly limit\n${usage}\nGet upgrade\n10% used` });
    await assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: fixture.spawn }), (error) => {
      assert.equal(error.message, "Gemini 周额度格式无法识别。");
      assert.doesNotMatch(error.message, /private-page-text|33%|10%/);
      return true;
    });
    assert.equal(fixture.child.exitCode, 0, "Parse failures close Chrome");
  }
  const accounts = fakeChrome({ url: "https://accounts.google.com/signin?private=token" });
  await assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: accounts.spawn }), { code: "GEMINI_LOGIN_REQUIRED" });
  assert.equal(accounts.child.exitCode, 0);
  const missingProfile = path.join(__dirname, "nonexistent-gemini-test-profile");
  assert.equal(fs.existsSync(missingProfile), false);
  await assert.rejects(getGeminiQuota({ profileDir: missingProfile, spawn: () => { assert.fail("Missing profile must not launch Chrome"); } }), { code: "GEMINI_LOGIN_REQUIRED" });
  const busy = fakeChrome({ earlyExit: true, hang: true });
  await assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: busy.spawn }), { code: "GEMINI_PROFILE_BUSY" });
  const cdp = fakeChrome({ cdpError: true });
  await assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: cdp.spawn }), (error) => {
    assert.doesNotMatch(error.message, /private|cookie|https|secret|token/);
    return true;
  });
  assert.equal(cdp.child.exitCode, 0);
  const malformed = fakeChrome({ malformed: true });
  await assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: malformed.spawn }), (error) => {
    assert.equal(error.message, "Gemini Chrome 返回了无效响应。");
    assert.doesNotMatch(error.message, /private|https|secret|token/);
    return true;
  });
  assert.equal(malformed.child.exitCode, 0);

  const controller = new AbortController();
  const aborted = fakeChrome({ hang: true });
  const cancellation = assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: aborted.spawn, signal: controller.signal }), /Gemini quota request cancelled\./);
  controller.abort();
  await cancellation;
  assert.equal(aborted.child.killed, true);
  await assert.rejects(getGeminiQuota({ signal: controller.signal, spawn: () => assert.fail("Already cancelled") }), /Gemini quota request cancelled\./);

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 2) });
  try {
    const timedOut = fakeChrome({ hang: true });
    const timeout = assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: timedOut.spawn }), /timed out/);
    mock.timers.tick(30000);
    await timeout;
    assert.equal(timedOut.child.killed, true);
    const signin = fakeChrome({ text: "Sign in\nprivate-page-text" });
    const login = assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: signin.spawn }), { code: "GEMINI_LOGIN_REQUIRED" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    mock.timers.tick(25000);
    await login;
    assert.equal(signin.child.exitCode, 0);
    const missingWeekly = fakeChrome({ text: "Usage limits\nULTRA\nCurrent usage\nprivate-page-text 33% used" });
    const missing = assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: missingWeekly.spawn }), { message: "Gemini 周额度格式无法识别。" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    mock.timers.tick(25000);
    await missing;
    assert.equal(missingWeekly.child.exitCode, 0);
    let polls = 0;
    const loading = fakeChrome({ text: () => ++polls === 1 ? "Loading..." : PAGE });
    const loaded = getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: loading.spawn });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    mock.timers.tick(1000);
    assert.equal((await loaded).remainingPercent, 99, "Wait for the usage page to render");
    const pollingController = new AbortController();
    const polling = fakeChrome({ text: "Loading..." });
    const abortPoll = assert.rejects(getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: polling.spawn, signal: pollingController.signal }), /cancelled/);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    pollingController.abort();
    await abortPoll;
    assert.equal(polling.child.killed, true);
    const stubborn = fakeChrome({ hangClose: true });
    const closing = getGeminiQuota({ chromePath: "test-chrome", profileDir: __dirname, spawn: stubborn.spawn });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    mock.timers.tick(2000);
    await closing;
    assert.equal(stubborn.child.killed, true, "Kill Chrome if graceful shutdown stalls");
  } finally { mock.timers.reset(); }
  console.log("Verified Gemini weekly-only parsing, local resets, login, busy profiles, safe errors, cancellation, deadlines and Chrome cleanup.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
