# Task: minimal tray menu, Gemini sign-in via ring click, rename project

Repo C:\Users\denti\Apps\cq (Electron 31, CommonJS). No commit. Do not touch *.bak, dist/.

## 1. Tray menu (src/main/main.js, Menu.buildFromTemplate around line 386)
The menu must contain exactly, in order:
  { label: "刷新额度" }, { label: "停靠到任务栏", type: "checkbox", checked: taskbarDock.enabled }, separator, { label: "退出" }.
Remove: 显示/隐藏 (tray left-click already toggles the window via tray.on("click", toggleWindow) — keep that), 灯效设置...,
展开窗口/紧凑窗口, 置顶/取消置顶, 登录 Gemini…. Keep the underlying functions if they are still used by IPC/renderer;
delete functions that become completely unused. Behaviour of refresh/dock/quit unchanged.

## 2. Gemini sign-in by clicking the Gemini ring
- Add IPC: preload exposes `window.codexQuota.openGeminiLogin()`; main handles it by calling the existing openGeminiLogin()
  (which launches the isolated Chrome profile and refreshes when Chrome exits).
- In rings HUD and taskbar dock: when providers.gemini.error.code === "GEMINI_LOGIN_REQUIRED", the Gemini ring item gets
  `data-action="gemini-login"`, cursor: pointer, and title "点击登录 Gemini" (zh) / "Click to sign in to Gemini" (en).
  A click on it (mousedown→mouseup with < 4px pointer movement, so dragging the dock still works) calls openGeminiLogin().
  In any other state the click does nothing and the attribute/cursor are removed.
- The compact HUD has a mousedown drag handler (startCompactMove); make sure the click detection cooperates with it.

## 3. Rename project to codex-gemini-quota-widget
- package.json: "name": "codex-gemini-quota-widget"; build.productName "Codex Gemini Quota Widget";
  build.appId "cn.codex.gemini.quota.widget"; repository.url / homepage / bugs.url ->
  https://github.com/wangkaisen/codex-gemini-quota-widget(.git / #readme / /issues).
- main.js: app.setAppUserModelId("cn.codex.gemini.quota.widget").
- quota-service.js clientInfo name "codex-gemini-quota-widget", title "Codex Gemini Quota Widget".
- Keep existing user data: Electron derives userData from the package name, which would change. In main.js, before any
  use of app.getPath("userData") (and before app ready), add:
    const defaultUserData = path.join(app.getPath("appData"), app.getName());
    if (app.getPath("userData") === defaultUserData) app.setPath("userData", path.join(app.getPath("appData"), "codex-quota-widget"));
  (Tests set a custom userData first, so they are unaffected.) Do not change the Gemini Chrome profile path.
- README.md: change the first heading to "# Codex Gemini Quota Widget" and make sure there is one line stating it is based
  on stupdada/codex-quota-widget (MIT). No other README rewrites.

## 4. Tests (scripts/verify-provider-integration.js)
- Assert the tray menu labels are exactly ["刷新额度", "停靠到任务栏", (separator), "退出"].
- Replace uses of the removed "登录 Gemini…" item with clicking the Gemini ring (dispatch mousedown+mouseup on the ring
  item with no movement) while login is required: login Chrome spawns, and closing it refreshes (existing assertions).
- Assert: clicking the Gemini ring when Gemini is ready does not spawn Chrome; a drag (>4px) on the ring while login is
  required does not spawn Chrome; the ring has data-action="gemini-login" only while login is required.
- Replace the use of the removed "显示/隐藏" item with emitting the tray "click" event (or the equivalent toggle).
- Keep everything else passing. Run `npm test`.
Report a short summary and changed files.
