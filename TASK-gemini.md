# Task: add Gemini (desktop/web app) WEEKLY quota as a 4th provider

Repo: `C:\Users\denti\Apps\cq` (Electron 31 / Node 20 main process — NO global WebSocket; do not add npm dependencies).
Existing providers: `codex`, `devin`, `antigravity` (see `src/main/quota-store.js` PROVIDERS, `src/main/antigravity-service.js`, renderer, tray tooltip in `src/main/main.js` `updateTrayTooltip`). There are uncommitted Antigravity changes in the tree — keep them, build on them. Run `npm test` (all suites must pass). Do NOT run `npm run build`, do NOT commit.

The user wants **only the Gemini weekly limit** (not "Current usage").

## Data source (verified by me, works)

The user signed into Google in a dedicated Chrome profile: `%APPDATA%\codex-quota-widget-gemini-chrome` (default `path.join(process.env.APPDATA, "codex-quota-widget-gemini-chrome")`). Gemini shows quota at `https://gemini.google.com/usage`. Read it by launching real Chrome headless and talking CDP over `--remote-debugging-pipe` (fd 3 = write to Chrome, fd 4 = read; messages are JSON terminated by `\0`). Verified prototype (2.7 s end-to-end):

```js
const chrome = spawn(chromePath, [`--user-data-dir=${profileDir}`, "--headless=new", "--remote-debugging-pipe",
  "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
// send(method, params, sessionId) writes JSON+"\0" to chrome.stdio[3]; replies parsed from chrome.stdio[4] by id
const { result: { targetId } } = await send("Target.createTarget", { url: "https://gemini.google.com/usage" });
const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
// poll every 1s: Runtime.evaluate("document.body ? document.body.innerText : ''", returnByValue) in sessionId
// finally: send("Browser.close"), and kill the child if still alive
```

Actual `innerText` of the page (signed in, English UI):

```
Usage limits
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
arrow_forward_ios
```

## 1. `src/main/gemini-service.js` — `getGeminiQuota({ signal, chromePath, profileDir, spawn, now } = {})`

Injectable `spawn` (default `child_process.spawn`) and `now` (default `() => new Date()`) for tests.

- Chrome path: first existing of `process.env.GEMINI_CHROME_PATH`, `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe`, `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`. None → `Error("未找到 Google Chrome，无法读取 Gemini 额度。")`.
- Profile dir missing → throw login-required error WITHOUT spawning.
- Login-required error: `const e = new Error("Gemini 需要登录：在托盘菜单点「登录 Gemini…」。"); e.code = "GEMINI_LOGIN_REQUIRED"`. Raise it when the page ends on host `accounts.google.com`, or the text has no "Usage limits" but contains "Sign in" after the polling deadline.
- Profile in use: if the child exits before the first CDP reply (a visible Chrome already owns that profile, so the new process hands off and exits), throw `Error("Gemini 登录窗口正在使用中，稍后自动重试。")` (code `GEMINI_PROFILE_BUSY`).
- Poll up to 25 s for the weekly section; overall hard timeout 30 s; honor `signal` (abort → kill child, throw "Gemini quota request cancelled."). ALWAYS clean up the child in `finally` (Browser.close, then kill after 2 s if still alive). Never leave Chrome processes behind.
- Parse the **Weekly limit** section only: take the text from the line `Weekly limit` up to the next section header (`Get `, `Usage settings`, or end). In that segment find `(\d+(?:\.\d+)?)% used` → usedPercent (required, 0–100, else throw `Error("Gemini 周额度格式无法识别。")`), and `Resets (.+)` → reset text. Do not depend on line order inside the segment.
- Reset parsing (browser renders local time; parse as local time with `now()`):
  - `Dec 7 at 12:48 AM` / `December 7 at 12:48 AM` → that date in the current year; if the result is more than 1 day before `now`, use next year.
  - `at 5:48 PM` (no date) → today, if already past → tomorrow; `tomorrow at 5:48 PM` → tomorrow.
  - Unparseable → `resetsAt: null` (do not fail).
- Plan: the line right after `Usage limits` if it matches `/^[A-Z][A-Z ]{1,20}$/` (e.g. `ULTRA`), else `"unknown"`.
- Return the same shape as the others:
  `{ limitId: "gemini", limitName: "Gemini", planType, primary: null, secondary: { usedPercent, remainingPercent: 100 - usedPercent, windowDurationMins: 10080, resetsAt }, remainingPercent, usedPercent, resetsAt, credits: null, fetchedAt }`.
- Error messages must never include page text, cookies, or URLs with query strings.

## 2. Wiring

- `quota-store.js`: add `"gemini"` to PROVIDERS with injectable `readGeminiQuota` (same pattern as antigravity). Make `serializeError` also keep `code` when present (renderer needs `GEMINI_LOGIN_REQUIRED`). Cache/history/version handling must accept older caches that lack `gemini`.
- `main.js`:
  - Tray menu: add `"登录 Gemini…"` above the separator. It spawns Chrome VISIBLY, detached, with only `--user-data-dir=<profileDir> --no-first-run --no-default-browser-check https://gemini.google.com/usage` (NO debugging flags). When that Chrome process exits, call `quotaStore.refreshNow("gemini-login")`. Export/derive profileDir and chrome path from gemini-service (export helpers `resolveChromePath()` and `GEMINI_PROFILE_DIR` or a `geminiProfileDir()` function).
  - Tray tooltip: add `Gemini 7d xx%`, or `Gemini 需登录` for GEMINI_LOGIN_REQUIRED, or `Gemini --` for other errors.
- Renderer (`index.html`, `renderer.js`, `styles.css`):
  - Taskbar dock (and compact HUD/topStrip): a new metric `Gemini 99% 4d` + track, placed between Devin and Antigravity, built like the Codex/Devin metrics (label, percent, countdown via existing `resetCountdownText`, fill track). In taskbar mode the label is `Gemini`; in hud/topStrip use `G7d`. Colors: `--metric-accent: #5b6ee8; --metric-accent-strong: #3f4fc4` (fill opacity follows the existing taskbar rule).
  - Error states: login required → percent `--`, countdown slot shows `需登录` (zh) / `Sign in` (en); other errors → `--`; title tooltip = error message.
  - Full (non-compact) view: add a quota card `Gemini 7天` / `Gemini 7d` like the Devin card.
  - The liquid meter / worst-of logic: include Gemini weekly remaining only when ready.
- `src/shared/compact-layout.js`: widen `taskbar.width` from 640 so all four providers fit with no overlap (measure; ~780). Update every test that hardcodes the old width/x.

## 3. Tests

- New `scripts/verify-gemini-service.js` (add to `npm test`), with a fake spawn whose child exposes `stdio[3]`/`stdio[4]` streams emulating CDP (reply to createTarget/attachToTarget/Runtime.evaluate/Browser.close). Cover: the exact page text above → used 1, remaining 99, plan ULTRA, resetsAt = Dec 7 00:48 local; year rollover; `at 5:48 PM` past → tomorrow; unparseable reset → null; accounts.google.com → GEMINI_LOGIN_REQUIRED; missing profile dir → login required and spawn never called; child exits early → GEMINI_PROFILE_BUSY; abort and timeout → child killed; child always cleaned up; error messages never contain page text.
- `verify-quota-store.js`: 4 providers; Gemini failing does not affect others; old cache without gemini loads.
- `verify-provider-integration.js`: mock gemini reader; taskbar labels `Codex`, `Devin`, `Gemini` with values; existing no-overlap assertion extended to the Gemini metric and the Antigravity block within the new width; login-required state shows `需登录`; tray menu has `登录 Gemini…`; tooltip contains `Gemini 7d`.

## Acceptance

`npm test` passes. Report the full list of changed files.
