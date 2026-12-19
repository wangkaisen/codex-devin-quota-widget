const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { colabTokenPath } = require("./colab-service");

const CLIENT_ID = "764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com";
const CLIENT_SECRET = "d-FL95Q19q7MQmFpd7hHD0Ty";
const REDIRECT_URI = "https://sdk.cloud.google.com/applicationdefaultauthcode.html";
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/drive.file"
].join(" ");

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function createPkce() {
  const verifier = base64url(crypto.randomBytes(48)).slice(0, 64);
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function buildAuthorizeUrl({ state, challenge }) {
  return `${AUTHORIZE_URL}?${new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
    token_usage: "remote",
    access_type: "offline"
  }).toString()}`;
}

function createAuthRequest() {
  const { verifier, challenge } = createPkce();
  const state = crypto.randomBytes(16).toString("hex");
  return { verifier, state, url: buildAuthorizeUrl({ state, challenge }) };
}

async function exchangeAuthCode({ code, verifier, fetchImpl = fetch, signal }) {
  let response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: REDIRECT_URI
      }).toString(),
      redirect: "error",
      signal: signal || AbortSignal.timeout(15000)
    });
  } catch {
    throw new Error("Colab 授权码交换失败：网络错误，请重试。");
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || typeof payload?.access_token !== "string" || !payload.access_token) {
    throw new Error("Colab 授权码无效或已过期，请重新复制授权码。");
  }
  return payload;
}

async function saveColabToken(payload, tokenPath = colabTokenPath()) {
  let existing = {};
  try {
    existing = JSON.parse(await fs.readFile(tokenPath, "utf8")) || {};
  } catch {
    existing = {};
  }
  const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token
    ? payload.refresh_token
    : existing.refresh_token;
  if (typeof refreshToken !== "string" || !refreshToken) {
    throw new Error("Colab 授权未返回刷新令牌，请重试授权。");
  }
  const expiresIn = Number(payload.expires_in);
  const next = {
    ...existing,
    access_token: payload.access_token,
    refresh_token: refreshToken,
    expiry: new Date(Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000).toISOString(),
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET
  };
  const tempPath = `${tokenPath}.tmp`;
  await fs.mkdir(path.dirname(tokenPath), { recursive: true });
  await fs.writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, tokenPath);
  return next;
}

module.exports = {
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI,
  createPkce,
  createAuthRequest,
  buildAuthorizeUrl,
  exchangeAuthCode,
  saveColabToken
};
