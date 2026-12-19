const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getColabQuota, colabTokenPath } = require("../src/main/colab-service");

const TOKEN = {
  access_token: "old-access-token",
  refresh_token: "test-refresh-token",
  expiry: new Date(Date.now() + 3600000).toISOString(),
  client_id: "test-client-id",
  client_secret: "test-client-secret"
};

const QUOTA = {
  currentBalance: 1942.17,
  consumptionRateHourly: 0,
  assignmentsCount: 0,
  eligibleGpus: ["T4"],
  eligibleTpus: []
};

function tempTokenFile(token = TOKEN) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "colab-service-"));
  const file = path.join(dir, "colab-token.json");
  if (token !== null) fs.writeFileSync(file, JSON.stringify(token));
  return { dir, file };
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.signal?.aborted) {
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      throw error;
    }
    const result = handler(url, options, calls.length);
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, fetchImpl };
}

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload) };
}

function quotaResponse(payload = QUOTA, status = 200) {
  const body = `)]}'\n${JSON.stringify(payload)}`;
  return { ok: status >= 200 && status < 300, status, json: async () => { throw new Error("XSSI"); }, text: async () => body };
}

(async () => {
  assert.equal(colabTokenPath(), path.join(process.env.APPDATA, "codex-quota-widget", "colab-token.json"));

  // Happy path: valid token, XSSI prefix stripped.
  {
    const { file } = tempTokenFile();
    const { calls, fetchImpl } = fakeFetch((url) => {
      assert.equal(url, "https://colab.research.google.com/tun/m/ccu-info?authuser=0");
      return quotaResponse();
    });
    const quota = await getColabQuota({ tokenPath: file, fetchImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.headers.Authorization, "Bearer old-access-token");
    assert.equal(calls[0].options.headers["X-Colab-Client-Agent"], "colab-cli");
    assert.equal(calls[0].options.headers.Accept, "application/json");
    assert.equal(quota.limitId, "colab");
    assert.equal(quota.limitName, "Colab");
    assert.equal(quota.primary, null);
    assert.equal(quota.secondary, null);
    assert.equal(quota.remainingPercent, null);
    assert.equal(quota.colab.balanceUnits, 1942.17);
    assert.equal(quota.colab.consumptionRateHourly, 0);
    assert.equal(quota.colab.assignmentsCount, 0);
    assert.deepEqual(quota.colab.eligibleGpus, ["T4"]);
    assert.ok(Date.parse(quota.fetchedAt) > 0);
  }

  // Expired token triggers a refresh, writes the new token back, then fetches quota.
  {
    const expired = { ...TOKEN, expiry: new Date(Date.now() - 1000).toISOString(), extra_field: "keep-me" };
    const { file } = tempTokenFile(expired);
    const { calls, fetchImpl } = fakeFetch((url) => url === "https://oauth2.googleapis.com/token"
      ? jsonResponse({ access_token: "fresh-access", expires_in: 3600 })
      : quotaResponse());
    const quota = await getColabQuota({ tokenPath: file, fetchImpl });
    assert.equal(calls.length, 2);
    const refresh = calls[0];
    assert.equal(refresh.options.method, "POST");
    assert.equal(refresh.options.headers["Content-Type"], "application/x-www-form-urlencoded");
    const body = new URLSearchParams(refresh.options.body);
    assert.equal(body.get("client_id"), "test-client-id");
    assert.equal(body.get("client_secret"), "test-client-secret");
    assert.equal(body.get("refresh_token"), "test-refresh-token");
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(calls[1].options.headers.Authorization, "Bearer fresh-access");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.access_token, "fresh-access");
    assert.equal(saved.refresh_token, "test-refresh-token");
    assert.equal(saved.client_id, "test-client-id");
    assert.equal(saved.extra_field, "keep-me", "Token write-back preserves all fields");
    assert.ok(Date.parse(saved.expiry) > Date.now() + 3500000);
    assert.equal(quota.colab.balanceUnits, 1942.17);
  }

  // A 401 refreshes once and retries the quota request once.
  {
    const { file } = tempTokenFile();
    let quotaCalls = 0;
    const { calls, fetchImpl } = fakeFetch((url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return jsonResponse({ access_token: "retried-access", expires_in: 3600 });
      }
      quotaCalls += 1;
      return quotaCalls === 1 ? { ok: false, status: 401, text: async () => "" } : quotaResponse();
    });
    const quota = await getColabQuota({ tokenPath: file, fetchImpl });
    assert.equal(quotaCalls, 2, "Retry the quota request once after a 401");
    assert.equal(calls.length, 3);
    assert.equal(calls[2].options.headers.Authorization, "Bearer retried-access");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).access_token, "retried-access");
    assert.equal(quota.colab.balanceUnits, 1942.17);
  }

  // Refresh rejected with invalid_grant (400/401) maps to COLAB_AUTH_REQUIRED.
  for (const status of [400, 401]) {
    const expired = { ...TOKEN, expiry: new Date(Date.now() - 60000).toISOString() };
    const { file } = tempTokenFile(expired);
    const { fetchImpl } = fakeFetch(() => jsonResponse({ error: "invalid_grant" }, status));
    await assert.rejects(getColabQuota({ tokenPath: file, fetchImpl }), (error) => {
      assert.equal(error.code, "COLAB_AUTH_REQUIRED");
      assert.equal(error.message, "Colab 需要重新授权：点击显示条上的 Colab 圆环开始授权。");
      return true;
    });
  }

  // A second 401 after the retry also requires re-authorization.
  {
    const { file } = tempTokenFile();
    const { fetchImpl } = fakeFetch((url) => url === "https://oauth2.googleapis.com/token"
      ? jsonResponse({ access_token: "still-bad", expires_in: 3600 })
      : { ok: false, status: 401, text: async () => "" });
    await assert.rejects(getColabQuota({ tokenPath: file, fetchImpl }), { code: "COLAB_AUTH_REQUIRED" });
  }

  // Missing token file and token file without refresh_token both require auth.
  {
    const { file } = tempTokenFile(null);
    await assert.rejects(getColabQuota({ tokenPath: file, fetchImpl: () => assert.fail("No fetch without a token") }), { code: "COLAB_AUTH_REQUIRED" });
    const { file: noRefresh } = tempTokenFile({ access_token: "x", expiry: null });
    await assert.rejects(getColabQuota({ tokenPath: noRefresh, fetchImpl: () => assert.fail("No fetch without a refresh token") }), { code: "COLAB_AUTH_REQUIRED" });
    const { file: badJson } = tempTokenFile();
    fs.writeFileSync(badJson, "not json {{{");
    await assert.rejects(getColabQuota({ tokenPath: badJson, fetchImpl: () => assert.fail("No fetch with bad JSON") }), { code: "COLAB_AUTH_REQUIRED" });
  }

  // Abort propagates as abort and is never swallowed.
  {
    const { file } = tempTokenFile();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(getColabQuota({ tokenPath: file, signal: controller.signal, fetchImpl: () => assert.fail("Aborted before fetch") }), (error) => {
      assert.equal(error.name, "AbortError");
      return true;
    });
    const hanging = new AbortController();
    const { fetchImpl } = fakeFetch(() => new Promise((_resolve, reject) => {
      hanging.signal.addEventListener("abort", () => {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }));
    const pending = assert.rejects(getColabQuota({ tokenPath: file, signal: hanging.signal, fetchImpl }), { name: "AbortError" });
    hanging.abort();
    await pending;
  }

  // Non-JSON and invalid payloads fail with a generic error that never leaks tokens.
  for (const body of ["<html>not json</html>", ")]}'\nnot json", `)]}'\n{"wrong":true}`]) {
    const { file } = tempTokenFile();
    const { fetchImpl } = fakeFetch(() => ({ ok: true, status: 200, text: async () => body }));
    await assert.rejects(getColabQuota({ tokenPath: file, fetchImpl }), (error) => {
      assert.equal(error.message, "Colab 返回了无效额度响应。");
      assert.doesNotMatch(error.message, /token|Bearer|secret/i);
      return true;
    });
  }
  {
    const { file } = tempTokenFile();
    const { fetchImpl } = fakeFetch(() => ({ ok: false, status: 500, text: async () => "server error" }));
    await assert.rejects(getColabQuota({ tokenPath: file, fetchImpl }), (error) => {
      assert.equal(error.message, "Colab 额度读取失败。");
      assert.doesNotMatch(error.message, /token|Bearer|secret/i);
      return true;
    });
  }

  console.log("Verified Colab quota parsing (XSSI), token refresh + write-back, 401 retry, auth-required mapping, abort propagation and sanitized errors.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
