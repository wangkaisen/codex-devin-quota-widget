# Task: show last-good quota when a provider refresh fails

Repo: C:\Users\denti\Apps\cq (Electron 31 quota widget, CommonJS). Do not commit. Do not touch dist/ or artifacts/ except test screenshots.

## Problem
`QuotaStore.runRefresh` (src/main/quota-store.js) keeps the previous `quota` on a provider when its refresh fails (status "error"), but the renderer's `availableQuota()` in src/renderer/renderer.js only returns quota when `status === "ready"`. One transient failure (timeout) therefore turns Codex/Devin into `--` in the taskbar even though a valid value is cached. Same in src/main/main.js tray tooltip (around lines 300-317, `provider.status === "ready"` checks).

## Required behaviour
1. A provider whose status is "error" but which still has a `quota` whose `secondary.resetsAt` is a valid date in the future is "stale": render its values exactly like ready values (percent, reset countdown, bar width, Antigravity groups, Gemini row, full-view text, min-remaining calculation, tooltip).
   - If `secondary.resetsAt` is missing, null, invalid, or in the past, or there is no quota, keep the current `--` / unavailable behaviour.
   - Implement once as a shared helper in the renderer (e.g. `availableQuota(provider)` returns `{...}` or null, plus `isStaleProvider(provider)`), and the equivalent check in main.js tooltip. Do not change QuotaStore semantics or statuses ("error"/"partial" must stay as they are).
2. Mark stale data visually in compact/taskbar mode: set `data-stale="true"` on the provider's compact metric container (Codex, Devin, Gemini, Antigravity section) and remove it otherwise; CSS: `[data-stale="true"] { opacity: 0.55; }`. Set its `title` to "上次更新 HH:MM · 本次读取失败" (zh) / "Updated HH:MM · latest refresh failed" (en) using the existing i18n `t()` mechanism and the provider's `lastUpdatedAt` in local time.
3. Gemini with error code `GEMINI_LOGIN_REQUIRED`: still show the stale percent if valid, but keep the countdown slot showing the sign-in text (需登录 / Sign in), as today.
4. The status line/notes that already say "<Provider> unavailable: ..." stay as they are.
5. Timeouts: in src/main/quota-service.js raise `DEFAULT_TIMEOUT_MS` from 12000 to 25000; in src/main/devin-service.js raise the `AbortSignal.timeout(12000)` to 25000. Update any test that asserts the old values.

## Tests (must all pass: `npm test`)
Update scripts/verify-provider-integration.js where it currently expects `--` after a provider that previously succeeded fails (around lines 270-300, and line 251 for Gemini if applicable). New expectations:
- After Devin succeeded at 31% and then fails: compactShortText still shows the last value, `compactShort` container (or whatever element you put data-stale on) has `data-stale="true"`, tooltip shows the stale Devin value.
- Add a case where the stale quota's resetsAt is in the past (or provider never succeeded) → `--` and no data-stale.
- When the provider recovers, data-stale is removed.
- Keep the existing "isolated failures", "all failed" (status "error") and recovery assertions, adjusted to the new rule. Make sure the mock quotas' resetsAt are in the future where staleness is expected.
Also run `node scripts/verify-quota-store.js` etc. via `npm test`; run the integration test 3 times in a row to check it is not flaky.

## Acceptance
`npm test` passes 3 consecutive times; diff limited to renderer.js, styles.css, main.js, quota-service.js, devin-service.js, tests. Report a short summary of changes.
