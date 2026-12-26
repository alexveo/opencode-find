#!/usr/bin/env node
// One opencode-find dictation attempt driven through Hex's local capture API.
// Stdin: newline-delimited JSON commands {cmd:"stop"} and {cmd:"cancel"}.
// Stdout: newline-delimited JSON events {type:"ready"}, {type:"result",text}, {type:"error",...}.
// All diagnostics belong on stderr; stdout carries events only.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import readline from "node:readline";

const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const READY_MS = envMs("OPENCODE_FIND_DICTATION_READY_MS", 30000);
const HEARTBEAT_MS = Math.max(5, envMs("OPENCODE_FIND_DICTATION_HEARTBEAT_MS", 3000));
const TAIL_MS = envMs("OPENCODE_FIND_DICTATION_TAIL_MS", 350);
const FINISH_MS = envMs("OPENCODE_FIND_DICTATION_FINISH_MS", 130000);
const POLL_MS = Math.max(5, envMs("OPENCODE_FIND_DICTATION_POLL_MS", 500));
const SETTLE_MS = envMs("OPENCODE_FIND_DICTATION_SETTLE_MS", 300);

const PERMISSION_CODES = new Set([
  "microphone-denied",
  "mic-denied",
  "permission-denied",
  "microphone-permission-denied",
  "microphone-permission",
  "e_accessdenied",
]);
const MODEL_CODES = new Set(["model-not-loaded", "no-model", "model-unavailable"]);
const ENGINE_CODES = new Set([
  "service-capture-unavailable",
  "service-capture-busy",
  "engine-unavailable",
  "no-engine",
]);
const ENDED_CODES = new Set(["dictation-not-active", "dictation-not-found", "cancelled", "capture-discarded"]);
const isEndedCode = (code) => typeof code === "string" && (code.startsWith("dictation-") || ENDED_CODES.has(code));

const ERRORS = {
  busy: { code: "busy", message: "Hex уже записывает.", action: null, transient: true },
  empty: { code: "empty", message: "Hex ничего не услышал", action: null, transient: true },
  stopped: { code: "stopped", message: "Hex остановил запись", action: null, transient: true },
  permission: {
    code: "permission",
    message: "macOS не разрешает Hex доступ к микрофону. Откройте настройки микрофона и включите Hex.",
    action: "mic-settings",
    transient: false,
  },
  noEngine: {
    code: "no-engine",
    message: "Hex ещё не готов принимать речь: движок распознавания недоступен. Откройте Hex и проверьте движок.",
    action: "open-hex",
    transient: false,
  },
  noModel: {
    code: "no-model",
    message: "В Hex не загружена модель диктовки. Откройте Hex и проверьте настройки модели.",
    action: "open-hex",
    transient: false,
  },
  outdated: {
    code: "outdated",
    message: "Эта версия Hex не умеет записывать речь. Обновите Hex.",
    action: "open-hex",
    transient: false,
  },
  connection: {
    code: "connection",
    message: "Связь с Hex потеряна. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
  launchTimeout: {
    code: "launch-timeout",
    message: "Hex не запустился за 30 секунд. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
  launchFailed: {
    code: "launch-failed",
    message: "Не удалось запустить Hex. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
  startFailed: {
    code: "start-failed",
    message: "Hex не смог начать запись. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
  finishTimeout: {
    code: "finish-timeout",
    message: "Hex не успел распознать запись. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
  finishFailed: {
    code: "finish-failed",
    message: "Hex не смог завершить распознавание. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  },
};

function emit(event) {
  writeSync(1, `${JSON.stringify(event)}\n`);
}

function emitError(def) {
  emit({ type: "error", code: def.code, message: def.message, action: def.action, transient: def.transient });
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || "").trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

const nodeVersion = parseVersion(process.versions.node);
if (!nodeVersion || nodeVersion[0] < 22 || (nodeVersion[0] === 22 && nodeVersion[1] < 13)) {
  emitError({
    code: "node",
    message: `Нужен Node.js 22.13 или новее (сейчас ${process.versions.node}). Установите или обновите Node.js и повторите попытку.`,
    action: null,
    transient: false,
  });
  process.exit(1);
}

function supportDir() {
  if (process.env.HEX_APPLICATION_SUPPORT_DIR) return process.env.HEX_APPLICATION_SUPPORT_DIR;
  return join(homedir(), "Library", "Application Support", "hex");
}

function endpointPath() {
  if (process.env.SEER_HEX) return process.env.SEER_HEX;
  return join(supportDir(), "local-api.json");
}

function readEndpoint() {
  const raw = readFileSync(endpointPath(), "utf8");
  const value = JSON.parse(raw);
  const port = Number(value && value.port);
  const token = value && typeof value.token === "string" ? value.token : "";
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
    throw new Error("invalid Hex endpoint");
  }
  return { base: `http://127.0.0.1:${port}`, token };
}

async function api(hex, method, path, options = {}) {
  const headers = { Authorization: `Bearer ${hex.token}` };
  if (options.owner) headers["x-hex-dictation-token"] = options.owner;
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(options.timeoutMs || 10000),
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(`${hex.base}${path}`, init);
  } catch (error) {
    const wrapped = new Error("request failed");
    wrapped.kind = "network";
    wrapped.timeout = Boolean(error && (error.name === "TimeoutError" || error.name === "AbortError"));
    throw wrapped;
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    const wrapped = new Error("response failed");
    wrapped.kind = "network";
    wrapped.timeout = Boolean(error && (error.name === "TimeoutError" || error.name === "AbortError"));
    throw wrapped;
  }
  let data = null;
  let parsed = true;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
      parsed = false;
    }
  }
  if (response.status >= 400) {
    const wrapped = new Error("request refused");
    wrapped.kind = "http";
    wrapped.status = response.status;
    wrapped.code = data && typeof data.code === "string" ? data.code : `http-${response.status}`;
    throw wrapped;
  }
  if (text && !parsed) {
    const wrapped = new Error("invalid response body");
    wrapped.kind = "body";
    throw wrapped;
  }
  return data;
}

async function capabilities(hex) {
  try {
    const caps = await api(hex, "GET", "/capabilities", { timeoutMs: 5000 });
    return caps && typeof caps === "object" ? caps : null;
  } catch {
    return null;
  }
}

let capture = null;
let cancelled = false;
let stopRequested = false;
let done = false;
let fatalError = null;
let heartbeatTimer = null;
let heartbeatInFlight = false;
let missedHeartbeats = 0;
let hexLaunchError = null;

let resolveCancel;
const cancelSignal = new Promise((resolve) => {
  resolveCancel = resolve;
});
let resolveStop;
const stopSignal = new Promise((resolve) => {
  resolveStop = resolve;
});
let resolveFatal;
const fatalSignal = new Promise((resolve) => {
  resolveFatal = resolve;
});

function triggerCancel() {
  if (done || cancelled) return;
  cancelled = true;
  resolveCancel();
}

function triggerStop() {
  if (done || cancelled || stopRequested) return;
  stopRequested = true;
  resolveStop();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitAbortable(ms) {
  if (cancelled || stopRequested) return;
  await Promise.race([sleep(ms), cancelSignal, stopSignal]);
}

function clearHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function failHeartbeat(def) {
  if (done || cancelled || fatalError) return;
  fatalError = def;
  resolveFatal();
}

function startHeartbeat() {
  clearHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (done || cancelled || fatalError || heartbeatInFlight || !capture) return;
    heartbeatInFlight = true;
    try {
      await api(capture.hex, "POST", `/dictations/${capture.id}/heartbeat`, {
        owner: capture.owner,
        timeoutMs: 5000,
      });
      missedHeartbeats = 0;
    } catch (error) {
      if (done || cancelled) return;
      const code = error && error.code ? String(error.code) : "";
      if (isEndedCode(code)) {
        failHeartbeat(ERRORS.stopped);
      } else {
        missedHeartbeats += 1;
        if (missedHeartbeats >= 3) failHeartbeat(ERRORS.connection);
      }
    } finally {
      heartbeatInFlight = false;
    }
  }, HEARTBEAT_MS);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
}

async function cancelCaptureAndExit() {
  if (done) return;
  done = true;
  clearHeartbeat();
  const cap = capture;
  if (cap) {
    try {
      await api(cap.hex, "POST", `/dictations/${cap.id}/cancel`, {
        owner: cap.owner,
        timeoutMs: 5000,
      });
    } catch {}
  }
  process.exit(0);
}

function finishWithError(def) {
  done = true;
  clearHeartbeat();
  emitError(def);
  process.exit(0);
}

function launchHex() {
  try {
    const child = spawn("open", ["-g", "-a", "Hex"], { stdio: "ignore", detached: true });
    child.once("error", (error) => {
      hexLaunchError = error && error.message ? error.message : "open failed";
    });
    child.once("exit", (code) => {
      if (typeof code === "number" && code !== 0) hexLaunchError = `open exited with code ${code}`;
    });
    child.unref();
  } catch (error) {
    hexLaunchError = error && error.message ? error.message : "open failed";
  }
}

function classifyStartError(error) {
  const code = error && error.code ? String(error.code) : "";
  if (code === "dictation-busy") return { error: ERRORS.busy, retry: false };
  if (PERMISSION_CODES.has(code.toLowerCase())) return { error: ERRORS.permission, retry: false };
  if (MODEL_CODES.has(code)) return { error: ERRORS.noModel, retry: true };
  if (ENGINE_CODES.has(code)) return { error: ERRORS.noEngine, retry: true };
  if (code === "not_found") return { error: ERRORS.outdated, retry: true };
  if (error && error.kind === "network") return { error: ERRORS.connection, retry: true };
  return { error: ERRORS.startFailed, retry: false };
}

async function finishFlow(hex, cap) {
  clearHeartbeat();
  if (cancelled) return cancelCaptureAndExit();
  await Promise.race([sleep(TAIL_MS), cancelSignal]);
  if (cancelled) return cancelCaptureAndExit();

  const finishPromise = api(hex, "POST", `/dictations/${cap.id}/finish`, {
    owner: cap.owner,
    timeoutMs: FINISH_MS,
  }).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  const outcome = await Promise.race([finishPromise, cancelSignal.then(() => ({ cancelled: true }))]);
  if (outcome.cancelled || cancelled) return cancelCaptureAndExit();
  done = true;
  if (outcome.ok) {
    const value = outcome.value;
    const text = value && typeof value.transcript === "string" ? value.transcript : "";
    if (!text.trim()) {
      emitError(ERRORS.empty);
      process.exit(0);
    }
    emit({ type: "result", text });
    process.exit(0);
  }
  const error = outcome.error;
  if (error && error.timeout) {
    emitError(ERRORS.finishTimeout);
  } else if (error && isEndedCode(error.code)) {
    emitError(ERRORS.stopped);
  } else {
    emitError(ERRORS.finishFailed);
  }
  process.exit(0);
}

function setupInput() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const text = String(line || "").trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.cmd === "stop") triggerStop();
    else if (message.cmd === "cancel") triggerCancel();
  });
  rl.on("close", () => {
    if (!done) triggerCancel();
  });
  process.stdin.on("error", () => {
    if (!done) triggerCancel();
  });
  process.on("SIGTERM", () => {
    if (!done) triggerCancel();
  });
  process.on("SIGINT", () => {
    if (!done) triggerCancel();
  });
}

async function run() {
  setupInput();
  const deadline = Date.now() + READY_MS;
  let launched = false;
  let hex = null;

  if (!existsSync(endpointPath())) {
    launched = true;
    launchHex();
    while (!existsSync(endpointPath())) {
      if (cancelled || stopRequested) return cancelCaptureAndExit();
      if (hexLaunchError) return finishWithError(ERRORS.launchFailed);
      if (Date.now() >= deadline) return finishWithError(ERRORS.launchTimeout);
      await waitAbortable(POLL_MS);
    }
    if (cancelled || stopRequested) return cancelCaptureAndExit();
    await waitAbortable(SETTLE_MS);
    if (cancelled || stopRequested) return cancelCaptureAndExit();
  }

  for (;;) {
    if (cancelled || stopRequested) return cancelCaptureAndExit();
    try {
      hex = readEndpoint();
    } catch {
      if (launched && Date.now() < deadline) {
        await waitAbortable(POLL_MS);
        continue;
      }
      return finishWithError(ERRORS.launchFailed);
    }
    const caps = await capabilities(hex);
    if (cancelled || stopRequested) return cancelCaptureAndExit();
    if (!caps) {
      if (launched && Date.now() < deadline) {
        await waitAbortable(POLL_MS);
        continue;
      }
      return finishWithError(ERRORS.connection);
    }
    if (caps.serviceCapture !== true) {
      if (launched && Date.now() < deadline) {
        await waitAbortable(POLL_MS);
        continue;
      }
      return finishWithError(ERRORS.outdated);
    }

    let started;
    try {
      started = await api(hex, "POST", "/dictations", {
        body: { source: "opencode-find", partials: false },
        timeoutMs: 10000,
      });
    } catch (error) {
      if (cancelled || stopRequested) return cancelCaptureAndExit();
      const classified = classifyStartError(error);
      if (classified.retry && launched && Date.now() < deadline) {
        await waitAbortable(POLL_MS);
        continue;
      }
      return finishWithError(classified.error);
    }
    const valid = started && Number.isInteger(Number(started.id)) && typeof started.ownerToken === "string";
    if (valid) capture = { hex, id: Number(started.id), owner: started.ownerToken };
    if (cancelled || stopRequested) return cancelCaptureAndExit();
    if (!valid) return finishWithError(ERRORS.startFailed);
    break;
  }

  if (!capture || cancelled) return cancelCaptureAndExit();
  emit({ type: "ready" });
  startHeartbeat();

  await Promise.race([stopSignal, cancelSignal, fatalSignal]);
  if (cancelled) return cancelCaptureAndExit();
  if (fatalError) return finishWithError(fatalError);
  await finishFlow(hex, capture);
}

run().catch(() => {
  if (!done) finishWithError(ERRORS.connection);
});
