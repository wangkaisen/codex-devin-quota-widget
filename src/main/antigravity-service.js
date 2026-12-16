const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFile: defaultExecFile } = require("node:child_process");

const SUMMARY_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const DAEMON_UNAVAILABLE = /not running|could not be read/;

function normalizeQuota(groups) {
  const quotaGroups = [];
  for (const group of groups) {
    for (const bucket of group.buckets || []) {
      if (bucket.window !== "weekly" || bucket.disabled === true) continue;
      const fraction = bucket.remainingFraction ?? bucket.remaining_fraction;
      // A full, unused bucket has no scheduled reset, so resetTime is omitted.
      const resetValue = bucket.resetTime ?? bucket.reset_time;
      const reset = resetValue ? new Date(resetValue) : null;
      if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
        (reset && !Number.isFinite(reset.getTime()))) {
        throw new Error("Antigravity returned an invalid weekly quota or reset time.");
      }
      const name = String(group.displayName || group.name || bucket.displayName || bucket.name || "Antigravity");
      const label = /^gemini/i.test(name) ? "Gemini" : /claude.*gpt/i.test(name) ? "Claude / GPT" : name;
      quotaGroups.push({
        label, bucketId: bucket.bucketId ?? bucket.id, remainingPercent: fraction * 100,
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

async function readDaemonQuota({ signal, daemonPaths }) {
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
    return normalizeQuota(groups);
  }
  throw new Error("Antigravity quota could not be read. Open Antigravity and check its connection or sign-in.");
}

async function readCliQuota({ signal, cliPath, execFile }) {
  const stdout = await new Promise((resolve, reject) => {
    execFile(cliPath, ["usage", "--json"], {
      windowsHide: true, timeout: 20000, maxBuffer: 1 << 20, signal
    }, (error, stdout) => {
      if (!error) return resolve(stdout);
      if (error.name === "AbortError" || signal?.aborted) {
        const abort = new Error("The operation was aborted.");
        abort.name = "AbortError";
        return reject(abort);
      }
      reject(new Error("Antigravity CLI quota could not be read."));
    });
  });
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    payload = null;
  }
  const groups = payload?.command?.data?.groups;
  if (payload?.status !== "SUCCESS" || !Array.isArray(groups)) {
    throw new Error("Antigravity CLI did not return quota groups. Run `agy login` to check its sign-in status.");
  }
  return normalizeQuota(groups);
}

async function getAntigravityQuota({ signal, daemonPaths = [
  path.join(os.homedir(), ".gemini", "antigravity", "daemon"),
  path.join(os.homedir(), ".gemini", "antigravity-cli", "daemon")
], cliPath = path.join(os.homedir(), ".gemini", "antigravity", "bin", "agy.exe"),
  execFile = defaultExecFile } = {}) {
  try {
    return await readDaemonQuota({ signal, daemonPaths });
  } catch (error) {
    if (!DAEMON_UNAVAILABLE.test(error.message)) throw error;
    try {
      await fs.access(cliPath);
    } catch {
      throw error;
    }
    return readCliQuota({ signal, cliPath, execFile });
  }
}

module.exports = { getAntigravityQuota };
