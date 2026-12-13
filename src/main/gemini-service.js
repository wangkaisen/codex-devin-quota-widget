const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

function geminiProfileDir() {
  return path.join(process.env.APPDATA, "codex-quota-widget-gemini-chrome");
}

function resolveChromePath() {
  const candidates = [
    process.env.GEMINI_CHROME_PATH,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Google/Chrome/Application/chrome.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")
  ];
  const chromePath = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!chromePath) throw new Error("未找到 Google Chrome，无法读取 Gemini 额度。");
  return chromePath;
}

function loginRequired() {
  const error = new Error("Gemini 需要登录：点击显示条上的 Gemini 圆环登录。");
  error.code = "GEMINI_LOGIN_REQUIRED";
  return error;
}

function parseReset(text, now) {
  const match = /^(?:(tomorrow|[A-Za-z]+\s+\d{1,2})\s+)?at\s+(\d{1,2}):(\d{2})\s+(AM|PM)$/i.exec(text || "");
  if (!match) return null;
  const [, datePart, hourText, minuteText, period] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const result = new Date(now);
  result.setHours(hour % 12 + (period.toUpperCase() === "PM" ? 12 : 0), minute, 0, 0);
  if (datePart && datePart.toLowerCase() !== "tomorrow") {
    const [monthName, dayText] = datePart.split(/\s+/);
    const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    const month = months.findIndex((name) => name === monthName.toLowerCase() || name.slice(0, 3) === monthName.toLowerCase());
    if (month < 0) return null;
    result.setFullYear(now.getFullYear(), month, Number(dayText));
    if (result.getMonth() !== month || result.getDate() !== Number(dayText)) return null;
    if (now - result > 86400000) result.setFullYear(result.getFullYear() + 1);
  } else if (datePart || result < now) {
    result.setDate(result.getDate() + 1);
  }
  return result.toISOString();
}

function parseWeeklyQuota(text, now) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf("Weekly limit");
  if (start < 0) return null;
  const section = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("Get ") || line === "Usage settings") break;
    section.push(line);
  }
  const usedMatch = /(?:^|\s)(\d+(?:\.\d+)?)% used\b/.exec(section.join("\n"));
  const usedPercent = usedMatch ? Number(usedMatch[1]) : NaN;
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
    throw new Error("Gemini 周额度格式无法识别。");
  }
  const resetText = section.find((line) => line.startsWith("Resets "))?.slice(7);
  const resetsAt = parseReset(resetText, now);
  const planLine = lines[lines.indexOf("Usage limits") + 1];
  const planType = lines.includes("Usage limits") && /^[A-Z][A-Z ]{1,20}$/.test(planLine) ? planLine : "unknown";
  const remainingPercent = 100 - usedPercent;
  return {
    limitId: "gemini", limitName: "Gemini", planType, primary: null,
    secondary: { usedPercent, remainingPercent, windowDurationMins: 10080, resetsAt },
    remainingPercent, usedPercent, resetsAt, credits: null, fetchedAt: now.toISOString()
  };
}

async function getGeminiQuota({ signal, chromePath, profileDir = geminiProfileDir(), spawn = childProcess.spawn, now = () => new Date() } = {}) {
  if (signal?.aborted) throw new Error("Gemini quota request cancelled.");
  if (!fs.existsSync(profileDir)) throw loginRequired();
  chromePath ||= resolveChromePath();
  let chrome;
  try {
    chrome = spawn(chromePath, [
      `--user-data-dir=${profileDir}`, "--headless=new", "--remote-debugging-pipe",
      "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"
    ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
  } catch {
    throw new Error("Gemini Chrome 无法启动。");
  }

  let nextId = 0;
  let firstReply = false;
  let exited = false;
  let closing = false;
  let stoppedError;
  let pollTimer;
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  const pending = new Map();
  let rejectStopped;
  const stopped = new Promise((_resolve, reject) => { rejectStopped = reject; });
  const fail = (error, kill = false) => {
    if (stoppedError || closing) return;
    stoppedError = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    rejectStopped(error);
    if (kill && !exited) chrome.kill();
  };
  const onExit = () => {
    exited = true;
    const error = new Error(firstReply ? "Gemini Chrome 连接已关闭。" : "Gemini 登录窗口正在使用中，稍后自动重试。");
    if (!firstReply) error.code = "GEMINI_PROFILE_BUSY";
    fail(error);
  };
  const onError = () => fail(new Error("Gemini Chrome 无法启动或连接。"));
  const onPipeError = () => fail(new Error("Gemini Chrome 管道连接失败。"));
  const onData = (chunk) => {
    buffer += decoder.write(chunk);
    let end;
    while ((end = buffer.indexOf("\0")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!frame) continue;
      let message;
      try { message = JSON.parse(frame); }
      catch { fail(new Error("Gemini Chrome 返回了无效响应。")); return; }
      const request = pending.get(message.id);
      if (!request) continue;
      firstReply = true;
      pending.delete(message.id);
      if (message.error) request.reject(new Error("Gemini Chrome 无法读取额度页面。"));
      else request.resolve(message.result);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (stoppedError) { reject(stoppedError); return; }
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    try {
      chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`, (error) => {
        if (error) onPipeError();
      });
    } catch { onPipeError(); }
  });
  const onAbort = () => fail(new Error("Gemini quota request cancelled."), true);
  chrome.once("exit", onExit);
  chrome.on("error", onError);
  chrome.stdio[3].on("error", onPipeError);
  chrome.stdio[4].on("error", onPipeError);
  chrome.stdio[4].on("data", onData);
  signal?.addEventListener("abort", onAbort, { once: true });
  const hardTimer = setTimeout(() => fail(new Error("Gemini quota request timed out."), true), 30000);

  try {
    if (signal?.aborted) onAbort();
    const readQuota = async () => {
      const { targetId } = await send("Target.createTarget", { url: "https://gemini.google.com/usage" });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const deadline = Date.now() + 25000;
      while (true) {
        const location = await send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, sessionId);
        let host;
        try { host = new URL(location?.result?.value).hostname; } catch { /* The first document can still be blank. */ }
        if (host === "accounts.google.com") throw loginRequired();
        const page = await send("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true }, sessionId);
        const text = typeof page?.result?.value === "string" ? page.result.value : "";
        const pastDeadline = Date.now() >= deadline;
        let quota = null;
        try {
          quota = parseWeeklyQuota(text, now());
        } catch (error) {
          // The section header can render before its values; keep polling until the deadline.
          if (pastDeadline) throw error;
        }
        if (quota) return quota;
        if (pastDeadline) {
          if (!text.includes("Usage limits") && /Sign in/i.test(text)) throw loginRequired();
          throw new Error("Gemini 周额度格式无法识别。");
        }
        await new Promise((resolve) => { pollTimer = setTimeout(resolve, 1000); });
      }
    };
    return await Promise.race([readQuota(), stopped]);
  } finally {
    closing = true;
    clearTimeout(hardTimer);
    clearTimeout(pollTimer);
    signal?.removeEventListener("abort", onAbort);
    if (!exited) {
      await new Promise((resolve) => {
        const finish = () => { clearTimeout(timer); chrome.removeListener("exit", finish); resolve(); };
        const timer = setTimeout(() => { chrome.kill(); finish(); }, 2000);
        chrome.once("exit", finish);
        try {
          chrome.stdio[3].write(`${JSON.stringify({ id: ++nextId, method: "Browser.close" })}\0`, (error) => {
            if (error) { chrome.kill(); finish(); }
          });
        } catch { chrome.kill(); finish(); }
      });
    }
    chrome.stdio[3].destroy();
    chrome.stdio[4].destroy();
    chrome.removeListener("exit", onExit);
    chrome.removeListener("error", onError);
    chrome.stdio[3].removeListener("error", onPipeError);
    chrome.stdio[4].removeListener("error", onPipeError);
    chrome.stdio[4].removeListener("data", onData);
  }
}

module.exports = { getGeminiQuota, resolveChromePath, geminiProfileDir };
