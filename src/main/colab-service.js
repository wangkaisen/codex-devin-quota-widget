const fs = require("node:fs/promises");
const path = require("node:path");

const QUOTA_URL = "https://colab.research.google.com/tun/m/ccu-info?authuser=0";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REQUEST_TIMEOUT_MS = 15000;
const REFRESH_SKEW_MS = 60 * 1000;

function colabTokenPath() {
  return path.join(process.env.APPDATA, "codex-quota-widget", "colab-token.json");
}

function authRequired() {
  const error = new Error("Colab 需要重新授权：点击显示条上的 Colab 圆环开始授权。");
  error.code = "COLAB_AUTH_REQUIRED";
  return error;
}

async function readToken(tokenPath) {
  let raw;
  try {
    raw = await fs.readFile(tokenPath, "utf8");
  } catch {
    throw authRequired();
  }
  let token;
  try {
    token = JSON.parse(raw);
  } catch {
    throw authRequired();
  }
  if (typeof token?.refresh_token !== "string" || !token.refresh_token) throw authRequired();
  if (typeof token.client_id !== "string" || typeof token.client_secret !== "string") throw authRequired();
  return token;
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function refreshAccessToken({ token, tokenPath, signal, fetchImpl }) {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: token.client_id,
      client_secret: token.client_secret,
      refresh_token: token.refresh_token,
      grant_type: "refresh_token"
    }).toString(),
    redirect: "error",
    signal
  });
  if (response.status === 400 || response.status === 401) throw authRequired();
  if (!response.ok) throw new Error("Colab 授权刷新失败。");
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Colab 授权刷新返回了无效响应。");
  }
  if (typeof payload?.access_token !== "string" || !payload.access_token) {
    throw new Error("Colab 授权刷新返回了无效响应。");
  }
  const expiresIn = Number(payload.expires_in);
  const next = {
    ...token,
    access_token: payload.access_token,
    expiry: new Date(Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000).toISOString()
  };
  if (typeof payload.refresh_token === "string" && payload.refresh_token) next.refresh_token = payload.refresh_token;
  const tempPath = `${tokenPath}.tmp`;
  await fs.mkdir(path.dirname(tokenPath), { recursive: true });
  await fs.writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, tokenPath);
  return next;
}

function fetchQuota(accessToken, { signal, fetchImpl }) {
  return fetchImpl(QUOTA_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "X-Colab-Client-Agent": "colab-cli"
    },
    redirect: "error",
    signal
  });
}

function stripXssiPrefix(text) {
  // Colab prefixes responses with a ")]}'" XSSI guard on its own line.
  const quote = text.indexOf("'");
  if (quote < 0 || quote > 8) return text;
  const newline = text.indexOf("\n", quote);
  return newline >= 0 && newline <= 16 ? text.slice(newline + 1) : text;
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeQuota(payload) {
  const balanceUnits = finiteOrNull(payload?.currentBalance);
  if (balanceUnits === null) throw new Error("Colab 返回了无效额度响应。");
  return {
    limitId: "colab", limitName: "Colab", planType: "unknown",
    primary: null, secondary: null, quotaGroups: null, credits: null,
    colab: {
      balanceUnits,
      consumptionRateHourly: finiteOrNull(payload?.consumptionRateHourly),
      assignmentsCount: finiteOrNull(payload?.assignmentsCount),
      eligibleGpus: Array.isArray(payload?.eligibleGpus) ? payload.eligibleGpus : [],
      eligibleTpus: Array.isArray(payload?.eligibleTpus) ? payload.eligibleTpus : []
    },
    remainingPercent: null, usedPercent: null, resetsAt: null,
    fetchedAt: new Date().toISOString()
  };
}

async function getColabQuota({ signal, tokenPath = colabTokenPath(), fetchImpl = fetch } = {}) {
  signal?.throwIfAborted();
  let token = await readToken(tokenPath);
  const expiryMs = Date.parse(token.expiry || "");
  const expired = !Number.isFinite(expiryMs) || expiryMs - Date.now() <= REFRESH_SKEW_MS;
  if (expired || typeof token.access_token !== "string" || !token.access_token) {
    token = await refreshAccessToken({ token, tokenPath, signal: requestSignal(signal), fetchImpl });
  }
  signal?.throwIfAborted();
  let response = await fetchQuota(token.access_token, { signal: requestSignal(signal), fetchImpl });
  if (response.status === 401) {
    token = await refreshAccessToken({ token, tokenPath, signal: requestSignal(signal), fetchImpl });
    signal?.throwIfAborted();
    response = await fetchQuota(token.access_token, { signal: requestSignal(signal), fetchImpl });
  }
  if (response.status === 401 || response.status === 403) throw authRequired();
  if (!response.ok) throw new Error("Colab 额度读取失败。");
  let text;
  try {
    text = await response.text();
  } catch {
    throw new Error("Colab 返回了无效额度响应。");
  }
  let payload;
  try {
    payload = JSON.parse(stripXssiPrefix(typeof text === "string" ? text : String(text ?? "")));
  } catch {
    throw new Error("Colab 返回了无效额度响应。");
  }
  return normalizeQuota(payload);
}

module.exports = { getColabQuota, colabTokenPath };
