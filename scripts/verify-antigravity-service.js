const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { mock } = require("node:test");

async function verify() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quota-antigravity-"));
  const resetTime = "2026-11-28T12:00:00Z";
  let payload = { response: { groups: [
    { displayName: "Gemini Models", buckets: [
      { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.78, resetTime },
      { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.98, resetTime: "2026-11-23T13:00:00Z" }
    ] },
    { displayName: "Claude and GPT models", buckets: [
      { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.83, resetTime },
      { bucketId: "3p-5h", window: "5h", remainingFraction: 0.68, resetTime: "2026-11-23T13:00:00Z" }
    ] }
  ] } };
  let failRequest = false;
  mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:12345/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary");
    assert.equal(options.headers["x-codeium-csrf-token"], "synthetic-test-token");
    assert.equal(options.redirect, "error");
    assert.equal(options.body, "{}");
    if (failRequest) throw new Error("synthetic-test-token must never appear in an error");
    return { ok: true, json: async () => payload };
  });
  try {
    await fs.writeFile(path.join(dir, "hub_12345.json"), JSON.stringify({
      pid: process.pid, httpPort: 12345, csrfToken: "synthetic-test-token"
    }));
    const { getAntigravityQuota } = require("../src/main/antigravity-service");
    const quota = await getAntigravityQuota({ daemonPaths: [dir] });
    assert.equal(quota.limitId, "antigravity");
    assert.equal(quota.secondary.remainingPercent, 78, "Use weekly buckets, not the lowest five-hour value");
    assert.equal(quota.secondary.windowDurationMins, 10080);
    assert.equal(quota.primary, null, "Five-hour buckets must not enter the weekly-only result");
    assert.equal(quota.remainingPercent, 78);
    assert.deepEqual(quota.quotaGroups.map(({ label, remainingPercent }) => [label, remainingPercent]), [
      ["Gemini", 78], ["Claude / GPT", 83]
    ]);
    assert.ok(quota.quotaGroups.every(group => group.windowDurationMins === 10080));
    assert.equal(quota.quotaGroups[0].resetsAt, "2026-11-28T12:00:00.000Z");
    assert.ok(!JSON.stringify(quota).includes("synthetic-test-token"));
    const fullBucket = payload.response.groups[1].buckets[0];
    const savedReset = fullBucket.resetTime;
    Object.assign(fullBucket, { remainingFraction: 1 });
    delete fullBucket.resetTime;
    const unused = await getAntigravityQuota({ daemonPaths: [dir] });
    assert.equal(unused.quotaGroups[1].remainingPercent, 100, "An unused weekly bucket without resetTime is still valid");
    assert.equal(unused.quotaGroups[1].resetsAt, null);
    assert.equal(unused.secondary.resetsAt, "2026-11-28T12:00:00.000Z", "The lowest bucket keeps its reset time");
    Object.assign(fullBucket, { remainingFraction: 0.83, resetTime: savedReset });
    payload.response.groups[0].buckets[0].remainingFraction = 0;
    assert.equal((await getAntigravityQuota({ daemonPaths: [dir] })).quotaGroups[0].remainingPercent, 0);
    delete payload.response.groups[0].buckets[0].remainingFraction;
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir] }), /invalid weekly quota/, "An absent remaining-fraction member must not be invented as zero");
    payload.response.groups[0].buckets[0].remainingFraction = 1.2;
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir] }), /invalid weekly quota/);
    payload.response.groups[0].buckets[0].disabled = true;
    const disabled = await getAntigravityQuota({ daemonPaths: [dir] });
    assert.equal(disabled.secondary.remainingPercent, 83, "Disabled weekly buckets are excluded, even when a five-hour bucket exists");
    payload.response.groups[1].buckets[0].window = "5h";
    const noWeekly = await getAntigravityQuota({ daemonPaths: [dir] });
    assert.equal(noWeekly.secondary, null, "Never infer a weekly window from a reset date or short-period bucket");
    assert.deepEqual(noWeekly.quotaGroups, []);
    payload = { response: {} };
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir] }), /did not return quota groups/);
    failRequest = true;
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir] }), (error) => !error.message.includes("synthetic-test-token") && /could not be read/.test(error.message));
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir], signal: abort.signal }), { name: "AbortError" });
    await fs.writeFile(path.join(dir, "hub_12345.json"), JSON.stringify({ pid: process.pid, httpPort: 70000, csrfToken: "synthetic-test-token" }));
    await assert.rejects(getAntigravityQuota({ daemonPaths: [dir] }), /not running/);
    console.log("Verified actual Antigravity weekly summary contract, separate groups, strict period filtering, disabled buckets, reset times, unavailable data and safe errors.");
  } finally {
    mock.restoreAll();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

verify().catch((error) => { console.error(error); process.exitCode = 1; });
