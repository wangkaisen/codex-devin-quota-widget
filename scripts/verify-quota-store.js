const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { QuotaStore } = require("../src/main/quota-store");

function quota(remainingPercent, fetchedAt = "2026-06-10T00:00:00.000Z") {
  return {
    limitId: "codex",
    limitName: "Codex",
    planType: "test",
    reachedType: null,
    credits: null,
    primary: {
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      windowDurationMins: 300,
      resetsAt: "2026-06-10T05:00:00.000Z"
    },
    secondary: {
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      windowDurationMins: 10080,
      resetsAt: "2026-06-17T00:00:00.000Z"
    },
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetsAt: "2026-06-10T05:00:00.000Z",
    fetchedAt,
    paceAdvice: {
      longWindow: null,
      shortWindow: null,
      overall: { status: "unknown", severity: "muted", reasonCode: "test", source: "test" },
      thresholds: { paceDelta: 15, criticalRemainingPercent: 5 }
    }
  };
}

async function withTempDir(callback) {
  const root = path.join(__dirname, "../artifacts/tests");
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, "quota-store-"));
  try {
    await callback(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function verifyCacheLoad() {
  for (const provider of [undefined, "codex", "gemini"]) {
    await withTempDir(async (dir) => {
      const name = provider || "codex";
      const cachedQuota = { ...quota(42), limitId: name };
      await fs.writeFile(
        path.join(dir, "quota-cache.json"),
        `${JSON.stringify({ version: 1, provider, savedAt: "2026-06-10T00:01:00.000Z", quota: cachedQuota })}\n`,
        "utf8"
      );
      const store = new QuotaStore({ readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: async () => quota(99), userDataPath: dir, autoSchedule: false });
      await store.loadCache();
      const state = store.getState();
      assert.equal(state.status, "partial");
      assert.equal(state.providers[name].fromCache, true);
      assert.equal(state.providers[name].quota.remainingPercent, 42);
      assert.equal(state.providers[name === "codex" ? "gemini" : "codex"].quota, null);
      store.destroy();
    });
  }
}

async function verifyRefreshCoalescing() {
  await withTempDir(async (dir) => {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const store = new QuotaStore({
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: async () => quota(99), userDataPath: dir,
      readQuota: async () => {
        calls += 1;
        await gate;
        return quota(77);
      },
      autoSchedule: false
    });

    const first = store.refreshNow("first");
    const second = store.refreshNow("second");
    assert.equal(calls, 1);
    release();
    const states = await Promise.all([first, second]);
    assert.equal(states[0].providers.codex.quota.remainingPercent, 77);
    assert.equal(states[1].providers.codex.quota.remainingPercent, 77);
    assert.equal(store.getState().status, "ready");
    assert.equal(calls, 1);
    await fs.access(path.join(dir, "quota-cache.json"));
    store.destroy();
  });
}

async function verifyFailurePreservesQuota() {
  await withTempDir(async (dir) => {
    const cachedQuota = quota(64);
    await fs.writeFile(
      path.join(dir, "quota-cache.json"),
      `${JSON.stringify({ version: 1, savedAt: "2026-06-10T00:01:00.000Z", quota: cachedQuota })}\n`,
      "utf8"
    );

    const store = new QuotaStore({
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: async () => quota(99), userDataPath: dir,
      readQuota: async () => {
        throw new Error("network unavailable");
      },
      autoSchedule: false
    });
    await store.loadCache();
    const state = await store.refreshNow("failure-case");
    assert.equal(state.status, "partial");
    assert.equal(state.providers.codex.quota.remainingPercent, 64);
    assert.match(state.providers.codex.error.message, /network unavailable/);
    store.destroy();
  });
}

async function verifyHistoryBackedVelocityAdvice() {
  await withTempDir(async (dir) => {
    const samples = [quota(70, "2026-06-10T00:00:00.000Z"), quota(64, "2026-06-10T06:00:00.000Z")];
    const store = new QuotaStore({
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: async () => quota(99), userDataPath: dir,
      readQuota: async () => samples.shift(),
      autoSchedule: false
    });

    const first = await store.refreshNow("first");
    assert.equal(first.providers.codex.quota.paceAdvice.longWindow.velocity.source, "ideal");
    assert.equal(first.providers.codex.quota.paceAdvice.longWindow.velocity.sampleWindowMins, 0);

    const second = await store.refreshNow("second");
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.sampleWindowMins, 360);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.burnRatePercentPerHour, 0.2);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.rawBurnedPercent, 6);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.auxiliaryBurnedPercent, 6);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.smoothedBurnedPercent, 1.1);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.adjustedBurnedPercent, 1.1);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.shortToLongUsageRatio, 0.18);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.shortToLongUsageRatioConfidence, 0.08);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.observedShortToLongUsageRatio, 0.25);
    assert.equal(second.providers.codex.quota.paceAdvice.longWindow.velocity.recentRequiredRemainingPercent, 28.6);
    assert.ok(second.providers.codex.quota.paceAdvice.longWindow.velocity.requiredRemainingPercent < 70);
    assert.ok(second.providers.codex.quota.paceAdvice.longWindow.velocity.requiredRemainingPercent > 50);
    await fs.access(path.join(dir, "quota-history.json"));
    store.destroy();
  });
}

async function verifyVisibleRefreshIntervalCanChange() {
  await withTempDir(async (dir) => {
    const store = new QuotaStore({
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: async () => quota(99), userDataPath: dir,
      readQuota: async () => quota(80),
      visibleRefreshIntervalMs: 10_000,
      autoSchedule: false
    });

    store.setVisibleRefreshIntervalMs(60_000);
    assert.equal(store.visibleRefreshIntervalMs, 60_000);
    assert.throws(() => store.setVisibleRefreshIntervalMs(0), /positive number/);
    store.destroy();
  });
}

async function verifyProviderCacheIsolation() {
  await withTempDir(async (dir) => {
    const fetchedAt = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const options = {
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), userDataPath: dir, autoSchedule: false,
      readQuota: async () => quota(80, fetchedAt),
      readGeminiQuota: async () => ({ ...quota(30, fetchedAt), limitId: "gemini" })
    };
    const original = new QuotaStore(options);
    await original.refreshNow();
    original.destroy();
    const restored = new QuotaStore({ ...options, readQuota: () => { throw new Error("Codex offline"); } });
    const cached = await restored.loadCache();
    assert.equal(cached.status, "ready");
    for (const name of ["codex", "gemini"]) assert.equal(cached.providers[name].fromCache, true);
    assert.equal(cached.providers.codex.quota.secondary.remainingPercent, 80);
    assert.equal(cached.providers.gemini.quota.secondary.remainingPercent, 30);
    const partial = await restored.refreshNow();
    assert.equal(partial.status, "partial");
    assert.equal(partial.providers.codex.status, "error");
    assert.equal(partial.providers.gemini.status, "ready");
    restored.destroy();
    const restarted = new QuotaStore(options);
    const state = await restarted.loadCache();
    assert.equal(state.providers.codex.quota.secondary.remainingPercent, 80);
    assert.equal(state.providers.codex.lastUpdatedAt, fetchedAt);
    assert.equal(state.providers.gemini.quota.secondary.remainingPercent, 30);
    restarted.destroy();
  });
}

async function verifyDestroyedResponses() {
  for (const rejectRequest of [false, true]) {
    await withTempDir(async (dir) => {
      let resolveRequest;
      let reject;
      const signals = [];
      const gate = new Promise((resolve, rejectPromise) => { resolveRequest = resolve; reject = rejectPromise; });
      const reader = (_reason, { signal }) => { signals.push(signal); return gate; };
      const store = new QuotaStore({ readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), readGeminiQuota: reader, userDataPath: dir, autoSchedule: false, readQuota: reader });
      const pending = store.refreshNow();
      store.destroy();
      assert.equal(signals.length, 2);
      assert.ok(signals.every((signal) => signal.aborted));
      if (rejectRequest) reject(new Error("late failure"));
      else resolveRequest(quota(2));
      await pending;
      assert.equal(store.getState().providers.codex.quota, null);
      assert.equal(store.getState().providers.gemini.quota, null);
      await assert.rejects(fs.access(path.join(dir, "quota-cache.json")), { code: "ENOENT" });
    });
  }
}

async function verifyColdFailureAndRecovery() {
  for (const failing of ["codex", "gemini"]) {
    await withTempDir(async (dir) => {
      let fail = true;
      const reader = (name) => async () => {
        if (fail && name === failing) throw new Error(`${name} offline`);
        return quota(name === "codex" ? 81 : 32);
      };
      const store = new QuotaStore({ readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), userDataPath: dir, autoSchedule: false,
        readQuota: reader("codex"), readGeminiQuota: reader("gemini") });
      const partial = await store.refreshNow();
      assert.equal(partial.status, "partial");
      assert.equal(partial.providers[failing].quota, null);
      assert.equal(partial.providers[failing === "codex" ? "gemini" : "codex"].status, "ready");
      fail = false;
      const ready = await store.refreshNow();
      assert.equal(ready.status, "ready");
      assert.equal(ready.providers[failing].error, null);
      store.destroy();
    });
  }
}

async function verifySharedSchedule() {
  await withTempDir(async (dir) => {
    const calls = { codex: 0, gemini: 0 };
    const store = new QuotaStore({ readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), userDataPath: dir, visibleRefreshIntervalMs: 20, hiddenRefreshIntervalMs: 60000,
      readQuota: async () => { calls.codex += 1; return quota(80); },
      readGeminiQuota: async () => { calls.gemini += 1; return quota(99); }
    });
    try {
      await store.refreshNow();
      const deadline = Date.now() + 2000;
      while (calls.codex < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      store.setWindowVisible(false);
      if (store.inFlight) await store.inFlight;
      assert.ok(calls.codex >= 2);
      assert.equal(calls.codex, calls.gemini);
      assert.ok(Math.abs(Date.parse(store.getState().nextRefreshAt) - Date.now() - 60000) < 1000);
      store.setVisibleRefreshIntervalMs(120000);
      assert.ok(Math.abs(Date.parse(store.getState().nextRefreshAt) - Date.now() - 60000) < 1000);
      store.setWindowVisible(true);
      assert.ok(Math.abs(Date.parse(store.getState().nextRefreshAt) - Date.now() - 120000) < 1000);
    } finally { store.destroy(); }
  });
}

async function verifyDualRefresh() {
  await withTempDir(async (dir) => {
    const calls = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let failGemini = false;
    const store = new QuotaStore({
      readAntigravityQuota: async () => quota(90), readColabQuota: async () => quota(42), userDataPath: dir, autoSchedule: false,
      readQuota: async (reason) => { calls.push(`codex:${reason}`); await gate; return quota(80); },
      readGeminiQuota: async (reason) => {
        calls.push(`gemini:${reason}`);
        await gate;
        if (failGemini) throw new Error("Gemini unavailable");
        return { ...quota(31), limitId: "gemini" };
      }
    });
    const pending = store.refreshNow("both");
    await Promise.resolve();
    assert.deepEqual(calls, ["codex:both", "gemini:both"], "Both requests must start before either finishes");
    release();
    const ready = await pending;
    assert.equal(ready.status, "ready");
    assert.equal(ready.providers.codex.quota.secondary.remainingPercent, 80);
    assert.equal(ready.providers.gemini.quota.secondary.remainingPercent, 31);
    failGemini = true;
    const partial = await store.refreshNow("partial");
    assert.equal(partial.status, "partial");
    assert.equal(partial.providers.codex.status, "ready");
    assert.equal(partial.providers.codex.quota.secondary.remainingPercent, 80);
    assert.equal(partial.providers.gemini.status, "error");
    assert.equal(partial.providers.gemini.quota.secondary.remainingPercent, 31, "Keep the last good snapshot for persistence");
    assert.match(partial.providers.gemini.error.message, /Gemini unavailable/);
    store.destroy();
  });
}

async function verifyAntigravityRefresh() {
  await withTempDir(async (dir) => {
    let fail = false;
    const options = {
      readGeminiQuota: async () => quota(99),
      readColabQuota: async () => quota(42),
      userDataPath: dir, autoSchedule: false,
      readQuota: async () => quota(80),
      readAntigravityQuota: async () => {
        if (fail) throw new Error("Antigravity closed");
        return { ...quota(68), limitId: "antigravity", quotaGroups: [{ label: "Gemini", remainingPercent: 98 }] };
      }
    };
    const store = new QuotaStore(options);
    const ready = await store.refreshNow();
    assert.equal(ready.providers.antigravity?.quota.secondary.remainingPercent, 68);
    fail = true;
    const partial = await store.refreshNow();
    assert.equal(partial.status, "partial");
    assert.equal(partial.providers.antigravity.status, "error");
    assert.equal(partial.providers.codex.status, "ready");
    store.destroy();
    const restarted = new QuotaStore(options);
    const cached = await restarted.loadCache();
    assert.equal(cached.providers.antigravity.quota.quotaGroups[0].remainingPercent, 98);
    restarted.destroy();
  });
}

async function verifyGeminiRefresh() {
  await withTempDir(async (dir) => {
    let fail = false;
    const store = new QuotaStore({
      userDataPath: dir, autoSchedule: false,
      readQuota: async () => quota(80),
      readAntigravityQuota: async () => quota(90),
      readColabQuota: async () => quota(42),
      readGeminiQuota: async () => {
        if (fail) throw Object.assign(new Error("Gemini sign in required"), { code: "GEMINI_LOGIN_REQUIRED" });
        return { ...quota(99), limitId: "gemini", primary: null };
      }
    });
    const ready = await store.refreshNow();
    assert.deepEqual(Object.keys(ready.providers).sort(), ["antigravity", "codex", "colab", "gemini"]);
    assert.equal(ready.status, "ready");
    assert.equal(ready.providers.gemini.quota.remainingPercent, 99);
    fail = true;
    const partial = await store.refreshNow();
    assert.equal(partial.status, "partial");
    assert.equal(partial.providers.gemini.error.code, "GEMINI_LOGIN_REQUIRED");
    for (const name of ["codex", "antigravity", "colab"]) assert.equal(partial.providers[name].status, "ready");
    store.destroy();

    const providers = Object.fromEntries(["codex", "antigravity"].map((name) => [name, { quota: quota(42) }]));
    await fs.writeFile(path.join(dir, "quota-cache.json"), JSON.stringify({ version: 2, providers }));
    await fs.writeFile(path.join(dir, "quota-history.json"), JSON.stringify({ version: 2, providers: {} }));
    const legacy = new QuotaStore({ userDataPath: dir, autoSchedule: false });
    const cached = await legacy.loadCache();
    assert.equal(cached.status, "partial");
    assert.equal(cached.providers.codex.fromCache, true);
    assert.equal(cached.providers.antigravity.fromCache, true);
    assert.equal(cached.providers.gemini.status, "loading");
    assert.equal(cached.providers.gemini.quota, null);
    assert.deepEqual(legacy.history.gemini, []);
    legacy.destroy();
  });
}

(async () => {
  await verifyGeminiRefresh();
  await verifyAntigravityRefresh();
  await verifyDualRefresh();
  await verifyCacheLoad();
  await verifyRefreshCoalescing();
  await verifyFailurePreservesQuota();
  await verifyHistoryBackedVelocityAdvice();
  await verifyVisibleRefreshIntervalCanChange();
  await verifyProviderCacheIsolation();
  await verifyDestroyedResponses();
  await verifyColdFailureAndRecovery();
  await verifySharedSchedule();
  console.log("Verified quota store cache, coalescing, stale-data errors, pace history, dual refresh, isolated failures and caches, recovery, scheduling, and cancellation.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
