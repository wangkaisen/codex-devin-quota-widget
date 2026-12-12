const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

const SUMMARY_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";

async function getAntigravityQuota({ signal, daemonPaths = [
  path.join(os.homedir(), ".gemini", "antigravity", "daemon"),
  path.join(os.homedir(), ".gemini", "antigravity-cli", "daemon")
] } = {}) {
  signal?.throwIfAborted();
  const candidates = [];
  for (const dir of daemonPaths) {
    let files;
    try {
      files = await fs.readdir(dir);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw new Error("Antigravity local service information could not be read.");
    }
    for (const name of files.filter((name) => /^hub_\d+\.json$/.test(name))) {
      try {
        const file = path.join(dir, name);
        const hub = JSON.parse(await fs.readFile(file, "utf8"));
        if (!Number.isInteger(hub.pid) || hub.pid <= 0 || !Number.isInteger(hub.httpPort) ||
          hub.httpPort < 1 || hub.httpPort > 65535 || typeof hub.csrfToken !== "string" || !hub.csrfToken) continue;
        process.kill(hub.pid, 0);
        candidates.push({ ...hub, modifiedAt: (await fs.stat(file)).mtimeMs });
      } catch {
        // Old daemon files survive Antigravity restarts.
      }
    }
  }
  if (!candidates.length) throw new Error("Antigravity is not running. Open Antigravity and sign in first.");
  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  for (const hub of candidates) {
    signal?.throwIfAborted();
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${hub.httpPort}${SUMMARY_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-codeium-csrf-token": hub.csrfToken },
        body: "{}", redirect: "error", signal: requestSignal
      });
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    if (response.status === 401 || response.status === 403) continue;
    if (!response.ok) continue;
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("Antigravity returned an invalid quota response.");
    }
    const groups = payload?.response?.groups;
    if (!Array.isArray(groups)) throw new Error("Antigravity did not return quota groups. Check its sign-in status.");
    const quotaGroups = [];
    for (const group of groups) {
      for (const bucket of group.buckets || []) {
        if (bucket.window !== "weekly" || bucket.disabled === true) continue;
        const fraction = bucket.remainingFraction;
        // A full, unused bucket has no scheduled reset, so resetTime is omitted.
        const reset = bucket.resetTime ? new Date(bucket.resetTime) : null;
        if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
          (reset && !Number.isFinite(reset.getTime()))) {
          throw new Error("Antigravity returned an invalid weekly quota or reset time.");
        }
        const name = String(group.displayName || bucket.displayName || "Antigravity");
        const label = /^gemini/i.test(name) ? "Gemini" : /claude.*gpt/i.test(name) ? "Claude / GPT" : name;
        quotaGroups.push({
          label, bucketId: bucket.bucketId, remainingPercent: fraction * 100,
          resetsAt: reset ? reset.toISOString() : null, windowDurationMins: 10080
        });
      }
    }
    const lowest = quotaGroups.reduce((a, b) => !a || b.remainingPercent < a.remainingPercent ? b : a, null);
    const secondary = lowest ? {
      usedPercent: 100 - lowest.remainingPercent, remainingPercent: lowest.remainingPercent,
      windowDurationMins: 10080, resetsAt: lowest.resetsAt
    } : null;
    return {
      limitId: "antigravity", limitName: "Antigravity",
      planType: "unknown",
      primary: null, secondary, quotaGroups, credits: null,
      remainingPercent: secondary?.remainingPercent ?? null, usedPercent: secondary?.usedPercent ?? null,
      resetsAt: secondary?.resetsAt ?? null, fetchedAt: new Date().toISOString()
    };
  }
  throw new Error("Antigravity quota could not be read. Open Antigravity and check its connection or sign-in.");
}

module.exports = { getAntigravityQuota };
