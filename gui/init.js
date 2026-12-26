// opencode-find - semantic session search and recent sessions for OpenCode Desktop.
//
// OpenCode Desktop GUI plugin (Psychoscript plugin.toml + init.js, contract 1.22).
// Bind: mod+alt+f (Option+Command+F).
//
// Semantic search runs the bundled helper source materialized in App.TempDir()
// through the public Process service (capability "process"). No model call is made.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const HELPER_SOURCE = require("./find-helper-source.js");
const DICTATION_HELPER_SOURCE = require("./dictation-helper-source.js");

const SEARCH_LIMIT = 10;
const RECENT_LIMIT = 50;
const QUOTE_PAIRS = new Map([['"', '"'], ["'", "'"], ["«", "»"], ["“", "”"], ["‘", "’"]]);
const HAS_WORD_RE = /[\p{L}\p{N}]/u;
const PROBE_TIMEOUT_S = 8;
const RUN_TIMEOUT_S = 180;
const DICTATION_ERROR_TIMEOUT_S = 5;
const DICTATION_KILL_GRACE_S = 16;
const DICTATION_ACTIVE_PHASES = new Set(["starting", "listening", "finishing"]);
const STATE_H = 120;
const ROW_H = 32;
const RECENT_LIST_MAX_H = 10 * ROW_H + 9 * 2 + 6; // 10 visible rows: heights, gaps, bottom padding

// Soft Radar (OpenCode Desktop's activity spinner): a 5×5 grid of rounded-square dots
// whose lit head sweeps clockwise around each square ring, leaving a fading trail.
// 14 pt drawn from the native 16-unit design (2-unit dots at 1, 4, 7, 10, 13).
const RADAR_POS = [0.875, 3.5, 6.125, 8.75, 11.375];
const RADAR_DOT_SIZE = 1.75;
const RADAR_DOT_RADIUS = 0.42;
const RADAR_CYCLE_MS = 1800;
const RADAR_PHASE0 = 0.375;
const RADAR_STATIC = [
  0.225, 0.254, 0.337, 0.496, 0.591,
  0.208, 0.225, 0.337, 0.591, 0.831,
  0.2, 0.2, 0.64, 1.0, 1.0,
  0.2, 0.2, 0.2, 0.2, 0.2,
  0.2, 0.2, 0.2, 0.2, 0.2,
];
const RADAR_CELLS = (() => {
  const cells = [];
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      cells.push({ col, row, ring: Math.max(Math.abs(col - 2), Math.abs(row - 2)), index: 0, count: 0 });
    }
  }
  for (const r of [1, 2]) {
    const coords = [];
    for (let x = 2 - r; x <= 2 + r; x += 1) coords.push([x, 2 - r]);
    for (let y = 3 - r; y <= 2 + r; y += 1) coords.push([2 + r, y]);
    for (let x = 1 + r; x >= 2 - r; x -= 1) coords.push([x, 2 + r]);
    for (let y = 1 + r; y >= 3 - r; y -= 1) coords.push([2 - r, y]);
    coords.forEach(([x, y], index) => {
      const cell = cells[y * 5 + x];
      cell.index = index;
      cell.count = coords.length;
    });
  }
  return cells;
})();
const UNREAD_QUERY = `/api/session?parentID=null&archived=false&order=desc&limit=${RECENT_LIMIT}`;
const PROJECTS_QUERY = "/api/project";
const PROJECT_COLORS = {
  orange: "avatar-orange",
  yellow: "avatar-yellow",
  cyan: "avatar-cyan",
  mint: "avatar-cyan",
  green: "avatar-green",
  lime: "avatar-green",
  red: "avatar-red",
  pink: "avatar-pink",
  blue: "avatar-blue",
  purple: "avatar-purple",
};
const SPIN_TICK_S = 0.05;
const UNREAD_DEBOUNCE_S = 0.35;

function parseNodeVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || "").trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function stripPhraseSeparators(text) {
  return text.replace(/[^\p{L}\p{N}]+/gu, "");
}

function isInsideWord(text, index) {
  return HAS_WORD_RE.test(text[index - 1] || "") && HAS_WORD_RE.test(text[index + 1] || "");
}

// Keep quote handling aligned with the bundled find query parser.
function parseTitleQuery(raw) {
  const text = raw.trim();
  const phrases = [];
  let outside = "";
  let hasQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const opener = text[i];
    const closer = QUOTE_PAIRS.get(opener);
    if (!closer || (opener === "'" && isInsideWord(text, i))) {
      outside += opener;
      continue;
    }
    hasQuote = true;
    let end = text.indexOf(closer, i + 1);
    if (opener === "'" || opener === "‘") {
      while (end !== -1 && isInsideWord(text, end)) {
        end = text.indexOf(closer, end + 1);
      }
    }
    if (end === -1) {
      outside += text.slice(i);
      break;
    }
    const phrase = stripPhraseSeparators(text.slice(i + 1, end).toLowerCase());
    if (phrase) phrases.push(phrase);
    outside += " ";
    i = end;
  }
  const words = outside.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const empty = !text || (!text.startsWith("-") && hasQuote && !phrases.length && !words.length);
  const mode = phrases.length ? (words.length ? "mixed" : "phrase") : "semantic";
  return { empty, mode, phrases, words };
}

module.exports = plugin.defineWindow((ctx) => {
  const { Dialog, Process, Tabs, Sessions, Server, Servers, App, Store } = ctx.services;
  const I18n = ctx.GetService("I18n");
  const t = (key, params) => I18n.T(key, params);
  const searchEditor = ctx.CreateEditor();
  const stateSignal = ctx.CreateSignal();
  if (I18n.Changed && typeof I18n.Changed.Connect === "function") {
    I18n.Changed.Connect(() => stateSignal.Fire());
  }

  const spinSignal = ctx.CreateSignal();
  const dictationSignal = ctx.CreateSignal();
  const dictationGate =
    Store && typeof Store.Memory === "function" ? Store.Memory("opencode-find.dictation.enabled", false) : null;

  let generation = 0;
  let runtime = null;
  let lastSearchText = "";
  let titleQuery = parseTitleQuery("");
  let restoringEnter = false;
  let rootSessions = [];
  let titleMatches = [];
  let titleActiveKey = null;
  let recent = [];
  let recentActiveKey = null;
  let recentWorking = {};
  let sessionProjectIndex = {};
  let unreadMap = {};
  let unreadTimer = null;
  let unreadRequest = 0;
  let projectsByServer = {};
  let projectsTimer = null;
  let projectsRequest = 0;
  let spinTimer = null;
  let dialogOpen = false;
  let lastReducedMotion = false;
  let state = idleState();
  let dictationAvailable = false;
  let availabilityGeneration = 0;
  let availabilityTimer = null;
  let dictationAttemptSeq = 0;
  let dictationNoticeTimer = null;
  let dictation = idleDictation();

  function idleDictation() {
    return { phase: "idle", attempt: 0, handle: null, error: null, noticeShown: false };
  }

  function isDictationActive(phase = dictation.phase) {
    return DICTATION_ACTIVE_PHASES.has(phase);
  }

  function setDictation(next) {
    dictation = next;
    syncDictationGate();
    dictationSignal.Fire();
    syncSpin();
  }

  function micVisible() {
    return dictationAvailable || isDictationActive() || dictation.phase === "failed";
  }

  function syncDictationGate() {
    if (!dictationGate) return;
    const enabled = dialogOpen && micVisible();
    if (dictationGate.Get() !== enabled) dictationGate.Set(enabled);
  }

  function createHelperLoader({ fileName, source, contractError, preparePrefix, rejectError }) {
    let pending = null;
    async function prepare() {
      if (!App || typeof App.WriteDataFileAsync !== "function" || typeof App.TempDir !== "function") {
        return { error: contractError };
      }
      let res;
      try {
        res = await App.WriteDataFileAsync(fileName, source, { temp: true });
      } catch (error) {
        return { error: `${preparePrefix}: ${error && error.message ? error.message : t("error.unknown")}` };
      }
      if (!res || !res.ok) {
        return { error: `${preparePrefix}${res && res.error ? `: ${res.error}` : "."}` };
      }
      let dir = "";
      try {
        dir = String(App.TempDir() || "");
      } catch {}
      if (!dir) return { error: t("helper.tempDirFailed") };
      const sep = dir.endsWith("/") || dir.endsWith("\\") ? "" : "/";
      return { path: `${dir}${sep}${fileName}` };
    }
    return {
      ensure() {
        if (!pending) {
          pending = prepare().then(
            (result) => {
              if (result.error) pending = null;
              return result;
            },
            (error) => {
              pending = null;
              return { error: error && error.message ? error.message : rejectError };
            },
          );
        }
        return pending;
      },
      reset() {
        pending = null;
      },
    };
  }

  const searchHelper = createHelperLoader({
    fileName: "find.mjs",
    source: HELPER_SOURCE,
    contractError: t("search.helper.contract"),
    preparePrefix: t("search.helper.preparePrefix"),
    rejectError: t("search.helper.prepareFailed"),
  });
  const dictationHelper = createHelperLoader({
    fileName: "dictation.mjs",
    source: DICTATION_HELPER_SOURCE,
    contractError: t("dictation.helper.contract"),
    preparePrefix: t("dictation.helper.preparePrefix"),
    rejectError: t("dictation.helper.prepareFailed"),
  });

  function idleState() {
    return { phase: "idle", hits: [], message: "", active: 0, titleOpenError: "" };
  }

  function setState(patch) {
    state = { ...state, ...patch };
    syncSpin();
    stateSignal.Fire();
  }

  function cancelTimer(timer) {
    if (timer == null) return;
    try {
      task.cancel(timer);
    } catch {}
  }

  function stopSpin() {
    cancelTimer(spinTimer);
    spinTimer = null;
  }

  function cancelUnreadRefresh() {
    cancelTimer(unreadTimer);
    unreadTimer = null;
  }

  function cancelProjectsRefresh() {
    cancelTimer(projectsTimer);
    projectsTimer = null;
  }

  function cancelAvailabilityPoll() {
    cancelTimer(availabilityTimer);
    availabilityTimer = null;
  }

  function teardownDictationDialog(notify = true) {
    dialogOpen = false;
    dictationAvailable = false;
    availabilityGeneration += 1;
    cancelAvailabilityPoll();
    resetDictationState(notify);
  }

  ctx.Disposing.Connect(() => {
    generation += 1;
    runtime = null;
    searchHelper.reset();
    dictationHelper.reset();
    teardownDictationDialog(false);
    stopSpin();
    cancelUnreadRefresh();
    cancelProjectsRefresh();
    unreadRequest += 1;
    projectsRequest += 1;
    state = idleState();
  });

  // --- Runner ---------------------------------------------------------------

  const PROBE_SCRIPT =
    'printf "__FIND_HOME__=%s\\n__FIND_NODE__=%s\\n__FIND_NODE_VERSION__=%s\\n" "$HOME" "$(command -v node)" "$(node -v 2>/dev/null)"';

  const PROBE_SHELLS = [
    ["/bin/zsh", "-lc"],
    ["/bin/sh", "-lc"],
    ["/bin/zsh", "-ic"],
  ];

  function parseProbeFields(stdout) {
    const fields = {};
    for (const raw of String(stdout || "").split("\n")) {
      const match = /^__FIND_([A-Z_]+)__=(.*)$/.exec(raw.trim());
      if (!match) continue;
      const value = match[2].trim();
      if (value) fields[match[1].toLowerCase()] = value;
    }
    return fields;
  }

  async function runShellProbe(script, required = []) {
    const result = {};
    let found = false;
    for (const shell of PROBE_SHELLS) {
      let res;
      try {
        res = await Process.RunAsync({
          program: shell[0],
          args: [shell[1], script],
          timeout: PROBE_TIMEOUT_S,
        });
      } catch {
        continue;
      }
      if (!res || res.timedOut) continue;
      const fields = parseProbeFields(res.stdout);
      const keys = Object.keys(fields);
      if (!keys.length) continue;
      found = true;
      for (const key of keys) {
        if (result[key] === undefined) result[key] = fields[key];
      }
      if (!required.length || required.every((key) => result[key] !== undefined)) break;
    }
    return found ? result : null;
  }

  function probe() {
    if (!runtime) {
      runtime = (async () => {
        const fields = (await runShellProbe(PROBE_SCRIPT, ["home", "node", "node_version"])) || {};
        const info = {
          home: fields.home || "",
          node: fields.node || "",
          version: fields.node_version || "",
        };
        if (!info.node || !info.version) {
          try {
            const direct = await Process.RunAsync({
              program: "node",
              args: ["-v"],
              timeout: PROBE_TIMEOUT_S,
            });
            if (direct && direct.ok && String(direct.stdout || "").trim()) {
              info.node = info.node || "node";
              info.version = info.version || String(direct.stdout).trim();
            }
          } catch {}
        }
        if (!info.home) {
          return { error: t("runtime.homeFailed") };
        }
        if (!info.node) {
          return { error: t("runtime.nodeMissing") };
        }
        if (!info.version) {
          return { error: t("runtime.nodeVersionUnknown") };
        }
        const version = parseNodeVersion(info.version);
        if (!version || version[0] < 22 || (version[0] === 22 && version[1] < 13)) {
          return { error: t("runtime.nodeTooOld", { version: String(info.version).trim() }) };
        }
        return { home: info.home, node: info.node };
      })().then(
        (result) => {
          if (result.error) runtime = null;
          return result;
        },
        (error) => {
          runtime = null;
          return { error: error && error.message ? error.message : t("runtime.probeFailed") };
        },
      );
    }
    return runtime;
  }

  const AVAILABILITY_SCRIPT =
    'printf "__FIND_OS__=%s\\n" "$(uname -s 2>/dev/null)"; HEXFILE="$SEER_HEX"; if [ -z "$HEXFILE" ]; then HEXDIR="$HEX_APPLICATION_SUPPORT_DIR"; if [ -z "$HEXDIR" ]; then HEXDIR="$HOME/Library/Application Support/hex"; fi; HEXFILE="$HEXDIR/local-api.json"; fi; if [ -f "$HEXFILE" ]; then printf "__FIND_HEX__=1\\n"; else printf "__FIND_HEX__=0\\n"; fi';

  const AVAILABILITY_POLL_S = 2;

  function scheduleAvailabilityPoll() {
    cancelAvailabilityPoll();
    if (!dialogOpen) return;
    try {
      availabilityTimer = task.delay(AVAILABILITY_POLL_S, () => {
        availabilityTimer = null;
        if (!dialogOpen) return;
        detectDictationAvailability().finally(scheduleAvailabilityPoll);
      });
    } catch {
      availabilityTimer = null;
    }
  }

  async function detectDictationAvailability() {
    const token = ++availabilityGeneration;
    const fields = await runShellProbe(AVAILABILITY_SCRIPT);
    if (token !== availabilityGeneration || !dialogOpen) return;
    const next = !!fields && fields.os === "Darwin" && fields.hex === "1";
    if (next !== dictationAvailable) {
      dictationAvailable = next;
      syncDictationGate();
      dictationSignal.Fire();
    }
  }

  function parseJson(stdout) {
    try {
      return JSON.parse(String(stdout || ""));
    } catch {
      return null;
    }
  }

  function structuredError(stdout) {
    const parsed = parseJson(stdout);
    if (parsed && parsed.ok === false && parsed.error && typeof parsed.error === "object") {
      const message = typeof parsed.error.message === "string" ? parsed.error.message : "";
      const hint = typeof parsed.error.hint === "string" ? parsed.error.hint : "";
      return [message, hint].filter(Boolean).join(" ") || t("search.error.semanticUnavailable");
    }
    return "";
  }

  function mapOutput(stdout) {
    const parsed = parseJson(stdout);
    if (!parsed) return { ok: false, code: "json", reason: t("search.helper.notJson") };
    const structured = structuredError(stdout);
    if (structured) return { ok: false, code: "exit", reason: structured };
    if (!Array.isArray(parsed.hits)) {
      return { ok: false, code: "shape", reason: t("search.helper.noHits") };
    }
    const hits = [];
    for (const hit of parsed.hits) {
      if (
        !hit ||
        typeof hit.sessionId !== "string" ||
        typeof hit.timeCreated !== "number" ||
        !Number.isFinite(hit.timeCreated)
      ) {
        return { ok: false, code: "shape", reason: t("search.helper.badHit") };
      }
      hits.push({
        sessionId: hit.sessionId,
        title: typeof hit.sessionTitle === "string" ? hit.sessionTitle : "",
        timeCreated: hit.timeCreated,
        directory: typeof hit.directory === "string" ? hit.directory : "",
      });
    }
    const notice = typeof parsed.notice === "string" && parsed.notice.length ? parsed.notice : undefined;
    return { ok: true, hits, notice };
  }

  async function search(query) {
    const helper = await searchHelper.ensure();
    if (helper.error) return { ok: false, code: "helper", reason: helper.error };
    const rt = await probe();
    if (rt.error) return { ok: false, code: "runtime", reason: rt.error };
    let res;
    try {
      res = await Process.RunAsync({
        program: rt.node,
        args: [helper.path, "--json", "-n", String(SEARCH_LIMIT), "--sync", query],
        timeout: RUN_TIMEOUT_S,
      });
    } catch (error) {
      return { ok: false, code: "spawn", reason: error && error.message ? error.message : t("search.error.spawn") };
    }
    if (res.timedOut) {
      return { ok: false, code: "timeout", reason: t("search.error.timeout", { seconds: RUN_TIMEOUT_S }) };
    }
    const structured = structuredError(res.stdout);
    if (structured) return { ok: false, code: "exit", reason: structured };
    if (!res.ok) {
      if (res.error) return { ok: false, code: "spawn", reason: String(res.error) };
      const stderr = String(res.stderr || "");
      const lines = stderr
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const detail = lines.length ? lines[lines.length - 1].slice(0, 300) : "";
      return { ok: false, code: "exit", reason: detail || t("search.helper.exitCode", { code: res.code }) };
    }
    return mapOutput(res.stdout);
  }

  function connectionLostError() {
    return { message: t("dictation.error.connection"), action: "open-hex", transient: false };
  }

  function launchFailedError(detail) {
    return {
      message: `${t("dictation.error.launchFailed")}${detail ? t("dictation.error.detail", { detail }) : ""}`,
      action: "open-hex",
      transient: false,
    };
  }

  function clearDictationNoticeTimer() {
    cancelTimer(dictationNoticeTimer);
    dictationNoticeTimer = null;
  }

  function clearKillTimer(state) {
    if (!state || state.killTimer == null) return;
    cancelTimer(state.killTimer);
    state.killTimer = null;
  }

  function scheduleHelperKill(handle, state) {
    if (!handle || !state) return;
    try {
      state.killTimer = task.delay(DICTATION_KILL_GRACE_S, () => {
        state.killTimer = null;
        try {
          if (typeof handle.Kill === "function") handle.Kill();
        } catch {}
      });
    } catch {
      state.killTimer = null;
    }
  }

  function resetDictationState(notify = true) {
    clearDictationNoticeTimer();
    const current = dictation;
    if (isDictationActive(current.phase) && current.handle) {
      try {
        current.handle.Write('{"cmd":"cancel"}\n');
      } catch {}
      scheduleHelperKill(current.handle, current.state);
    }
    dictationAttemptSeq += 1;
    const next = idleDictation();
    next.attempt = dictationAttemptSeq;
    dictation = next;
    syncDictationGate();
    if (notify) {
      dictationSignal.Fire();
      syncSpin();
    }
  }

  function hideDictationNotice() {
    if (dictation.phase !== "failed" || !dictation.noticeShown) return false;
    clearDictationNoticeTimer();
    setDictation({ ...dictation, noticeShown: false });
    return true;
  }

  function failDictation(attempt, error) {
    if (attempt !== dictation.attempt) return;
    clearDictationNoticeTimer();
    if (dictation.state) clearKillTimer(dictation.state);
    setDictation({
      ...dictation,
      phase: "failed",
      handle: null,
      state: null,
      error,
      noticeShown: true,
    });
    if (error.transient) {
      try {
        dictationNoticeTimer = task.delay(DICTATION_ERROR_TIMEOUT_S, () => {
          dictationNoticeTimer = null;
          if (dictation.attempt === attempt && dictation.phase === "failed") hideDictationNotice();
        });
      } catch {
        dictationNoticeTimer = null;
      }
    }
  }

  function finishDictationResult(attempt, rawText) {
    if (attempt !== dictation.attempt) return;
    const text = String(rawText == null ? "" : rawText)
      .replace(/\s+/g, " ")
      .trim();
    clearDictationNoticeTimer();
    const next = idleDictation();
    next.attempt = attempt;
    setDictation(next);
    if (text) searchEditor.Insert(text);
    searchEditor.Focus();
  }

  const DICTATION_ERROR_KEYS = {
    empty: "dictation.error.empty",
    busy: "dictation.error.busy",
    stopped: "dictation.error.stopped",
    permission: "dictation.error.permission",
    "no-engine": "dictation.error.noEngine",
    "no-model": "dictation.error.noModel",
    outdated: "dictation.error.outdated",
    connection: "dictation.error.connection",
    "launch-timeout": "dictation.error.launchTimeout",
    "launch-failed": "dictation.error.launchFailed",
    "start-failed": "dictation.error.startFailed",
    "finish-timeout": "dictation.error.finishTimeout",
    "finish-failed": "dictation.error.finishFailed",
    node: "dictation.error.node",
  };

  function handleHelperEvent(attempt, event) {
    if (!event || typeof event !== "object" || attempt !== dictation.attempt) return;
    if (event.type === "ready") {
      if (dictation.phase !== "starting") return;
      setDictation({ ...dictation, phase: "listening" });
    } else if (event.type === "result") {
      if (dictation.phase !== "finishing") return;
      finishDictationResult(attempt, event.text);
    } else if (event.type === "error") {
      if (event.code === "empty" && dictation.phase === "finishing") {
        finishDictationResult(attempt, "");
        return;
      }
      const action = event.action === "open-hex" || event.action === "mic-settings" ? event.action : null;
      const errorKey = typeof event.code === "string" ? DICTATION_ERROR_KEYS[event.code] : undefined;
      const message = errorKey
        ? t(errorKey)
        : typeof event.message === "string" && event.message
          ? event.message
          : t("dictation.error.generic");
      failDictation(attempt, {
        message,
        action,
        transient: event.transient === true,
      });
    }
  }

  async function startDictation() {
    if (!dialogOpen || !dictationAvailable) return;
    if (dictation.phase !== "idle" && dictation.phase !== "failed") return;
    const attempt = ++dictationAttemptSeq;
    clearDictationNoticeTimer();
    const attemptState = { buffer: "", killTimer: null };
    setDictation({
      phase: "starting",
      attempt,
      handle: null,
      state: attemptState,
      error: null,
      noticeShown: false,
    });
    searchEditor.Focus();

    const [rt, helper] = await Promise.all([probe(), dictationHelper.ensure()]);
    if (attempt !== dictation.attempt || dictation.phase !== "starting") return;
    if (rt.error) {
      failDictation(attempt, { message: rt.error, action: null, transient: false });
      return;
    }
    if (helper.error) {
      failDictation(attempt, { message: helper.error, action: null, transient: false });
      return;
    }
    if (typeof Process.Spawn !== "function") {
      failDictation(attempt, {
        message: t("dictation.processUnavailable"),
        action: null,
        transient: false,
      });
      return;
    }

    let handle;
    try {
      handle = Process.Spawn({ program: rt.node, args: [helper.path], keepStdin: true });
    } catch (error) {
      failDictation(attempt, launchFailedError(error && error.message ? error.message : ""));
      return;
    }
    if (!handle) {
      failDictation(attempt, launchFailedError(""));
      return;
    }
    dictation.handle = handle;

    handle.Output.Connect((...args) => {
      const first = args[0];
      const stream = Array.isArray(first) ? first[0] : first;
      const chunk = Array.isArray(first) ? first[1] : args[1];
      if (stream !== "stdout" || attempt !== dictation.attempt) return;
      attemptState.buffer += String(chunk || "");
      let index;
      while ((index = attemptState.buffer.indexOf("\n")) !== -1) {
        const line = attemptState.buffer.slice(0, index).trim();
        attemptState.buffer = attemptState.buffer.slice(index + 1);
        if (!line) continue;
        const event = parseJson(line);
        if (!event) continue;
        if (attempt !== dictation.attempt) return;
        handleHelperEvent(attempt, event);
      }
    });
    handle.Exited.Connect((exit) => {
      clearKillTimer(attemptState);
      if (attempt !== dictation.attempt) return;
      if (isDictationActive()) {
        failDictation(attempt, exit && exit.error ? launchFailedError(exit.error) : connectionLostError());
      }
    });
  }

  function stopDictation() {
    if (dictation.phase !== "listening") return;
    const attempt = dictation.attempt;
    const handle = dictation.handle;
    if (!handle) {
      failDictation(attempt, connectionLostError());
      return;
    }
    setDictation({ ...dictation, phase: "finishing" });
    let accepted = true;
    try {
      accepted = handle.Write('{"cmd":"stop"}\n');
    } catch {
      accepted = false;
    }
    if (accepted === false) {
      failDictation(attempt, connectionLostError());
      return;
    }
    searchEditor.Focus();
  }

  function pressDictationControl() {
    if (!dialogOpen || !dictationAvailable) return;
    if (dictation.phase === "idle" || dictation.phase === "failed") {
      startDictation();
    } else if (dictation.phase === "starting") {
      resetDictationState();
    } else if (dictation.phase === "listening") {
      stopDictation();
    }
    searchEditor.Focus();
  }

  function handleEnterKey() {
    if (isDictationActive()) {
      pressDictationControl();
      return;
    }
    contextSubmit();
  }

  function handleEscapeKey() {
    if (isDictationActive()) {
      resetDictationState();
      searchEditor.Focus();
      return;
    }
    if (dictation.phase === "failed" && dictation.noticeShown) {
      hideDictationNotice();
      searchEditor.Focus();
      return;
    }
    closeSearch();
  }

  function runDictationAction(action) {
    let args = null;
    if (action === "open-hex") args = ["-a", "Hex"];
    else if (action === "mic-settings") {
      args = ["x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"];
    }
    if (args) {
      try {
        const pending = Process.RunAsync({ program: "open", args, timeout: 10 });
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch {}
    }
    hideDictationNotice();
    searchEditor.Focus();
  }

  // --- Recent sessions ------------------------------------------------------

  function recentKey(session) {
    return `${session.serverId || "local"}\u0000${session.id}`;
  }

  function sessionTimestamp(session) {
    if (Number.isFinite(session.updated) && session.updated > 0) return session.updated;
    if (Number.isFinite(session.created) && session.created > 0) return session.created;
    return 0;
  }

  function sessionState(session) {
    const status = typeof session.status === "string" ? session.status : "";
    if (status === "waiting-permission" || status === "waiting-question") return "attention";
    if (status === "error") return "error";
    if (status === "busy" || session.busy === true) return "working";
    if (unreadMap[recentKey(session)] === true) return "unread";
    return "idle";
  }

  function setUnread(key, unread) {
    if (unread) {
      if (unreadMap[key] === true) return false;
      unreadMap[key] = true;
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(unreadMap, key)) return false;
    delete unreadMap[key];
    return true;
  }

  function parseUnreadTime(source) {
    if (!source || typeof source !== "object") return null;
    const time = source.time && typeof source.time === "object" ? source.time : source;
    const hasIdle = typeof time.idle === "number" && Number.isFinite(time.idle);
    const hasViewed = typeof time.viewed === "number" && Number.isFinite(time.viewed);
    if (!hasIdle && !hasViewed) return null;
    if (!hasIdle) return false;
    return !hasViewed || time.idle > time.viewed;
  }

  function extractSessionRows(json) {
    if (Array.isArray(json)) return json;
    if (json && typeof json === "object") {
      if (Array.isArray(json.data)) return json.data;
      if (Array.isArray(json.items)) return json.items;
    }
    return [];
  }

  async function refreshUnread() {
    if (!Server || typeof Server.RequestAsync !== "function") return;
    const servers = new Set(rootSessions.map((session) => session.serverId || "local"));
    const request = ++unreadRequest;
    await Promise.all(Array.from(servers, async (server) => {
      let res;
      try {
        res = await Server.RequestAsync("GET", UNREAD_QUERY, null, { server });
      } catch {
        return;
      }
      if (request !== unreadRequest || !res || !res.ok) return;
      const json = res.json !== undefined ? res.json : parseJson(res.text);
      let changed = false;
      // The capped page is authoritative only for sessions it includes.
      for (const row of extractSessionRows(json)) {
        if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id) continue;
        if (setUnread(`${server}\u0000${row.id}`, parseUnreadTime(row) === true)) changed = true;
      }
      if (changed) stateSignal.Fire();
    }));
  }

  function scheduleUnreadRefresh(delaySeconds) {
    cancelUnreadRefresh();
    try {
      unreadTimer = task.delay(Math.max(0, delaySeconds), () => {
        unreadTimer = null;
        refreshUnread();
      });
    } catch {
      unreadTimer = null;
    }
  }

  const UNREAD_EVENT_TYPES = {
    "session.updated": true,
    "session.created": true,
    "session.deleted": true,
    "session.archived": true,
    "session.unarchived": true,
    "session.viewed": true,
    "session.read": true,
  };

  function handleSessionEvent(event) {
    if (!event || typeof event !== "object") return;
    const type = typeof event.type === "string" ? event.type : "";
    const server = event.serverId || event.server || "local";
    const data = event.data && typeof event.data === "object" ? event.data : null;
    if (!data) {
      if (UNREAD_EVENT_TYPES[type]) scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
      return;
    }
    const info =
      data.info && typeof data.info === "object"
        ? data.info
        : data.session && typeof data.session === "object"
          ? data.session
          : data;
    const id =
      typeof info.id === "string"
        ? info.id
        : typeof data.sessionID === "string"
          ? data.sessionID
          : typeof data.id === "string"
            ? data.id
            : "";
    if (id && type === "session.deleted") {
      if (setUnread(`${server}\u0000${id}`, false)) stateSignal.Fire();
      return;
    }
    if (id) {
      const direct = parseUnreadTime(info);
      if (direct !== null) {
        if (setUnread(`${server}\u0000${id}`, direct)) {
          stateSignal.Fire();
          syncSpin();
        }
      } else if (UNREAD_EVENT_TYPES[type]) {
        scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
      }
      return;
    }
    if (UNREAD_EVENT_TYPES[type]) scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
  }

  // --- Project avatars ------------------------------------------------------

  function cleanDirectory(path) {
    const s = String(path || "").trim();
    if (!s) return "";
    const trimmed = s.replace(/\/+$/, "");
    return trimmed || (s.startsWith("/") ? "/" : "");
  }

  function projectColorToken(name) {
    const key = String(name || "").trim().toLowerCase();
    return PROJECT_COLORS[key] || "";
  }

  function parseProjectRow(row) {
    if (!row || typeof row !== "object") return null;
    const id = typeof row.id === "string" ? row.id : "";
    const directory =
      typeof row.canonical === "string" && row.canonical.trim()
        ? row.canonical.trim()
        : typeof row.worktree === "string"
          ? row.worktree.trim()
          : "";
    if (!id && !directory) return null;
    const fallback = projectLabel(directory);
    const name =
      typeof row.name === "string" && row.name.trim() ? row.name.trim() : fallback || directory;
    const icon = row.icon && typeof row.icon === "object" ? row.icon : {};
    const url = typeof icon.url === "string" ? icon.url : "";
    const override = typeof icon.override === "string" ? icon.override : "";
    const color = typeof icon.color === "string" ? icon.color : "";
    // Desktop's ProjectIcon::source: a chosen image first, no discovered image when a
    // colour is chosen, else the server's discovered image.
    const image = override ? override : color ? "" : url || "";
    return {
      id,
      name,
      directory,
      color: projectColorToken(color),
      image,
    };
  }

  function imageStamp(src) {
    if (!src) return "";
    return `${src.length}:${src.slice(0, 48)}:${src.slice(-48)}`;
  }

  function projectsSignature(list) {
    return list
      .map((project) => [project.id, project.name, project.directory, project.color, imageStamp(project.image)].join("\u0001"))
      .join("\u0002");
  }

  async function refreshProjects() {
    if (!Server || typeof Server.RequestAsync !== "function") return;
    const servers = [];
    const seen = {};
    const add = (value) => {
      const srv = value || "local";
      if (seen[srv]) return;
      seen[srv] = true;
      servers.push(srv);
    };
    add("local");
    for (const session of rootSessions) add(session.serverId);
    const request = ++projectsRequest;
    let changed = false;
    for (const srv of servers) {
      let res;
      try {
        res = await Server.RequestAsync("GET", PROJECTS_QUERY, null, { server: srv });
      } catch {
        continue;
      }
      if (request !== projectsRequest) return;
      if (!res || !res.ok) continue;
      const json = res.json !== undefined ? res.json : parseJson(res.text);
      const rows = extractSessionRows(json);
      const list = [];
      const byId = {};
      for (const row of rows) {
        const project = parseProjectRow(row);
        if (!project) continue;
        list.push(project);
        if (project.id) byId[project.id] = project;
      }
      const prev = projectsByServer[srv];
      const sig = projectsSignature(list);
      if (!prev || prev.sig !== sig) {
        projectsByServer[srv] = { byId, list, sig };
        changed = true;
      }
    }
    if (changed) {
      stateSignal.Fire();
      syncSpin();
    }
  }

  function scheduleProjectsRefresh(delaySeconds) {
    cancelProjectsRefresh();
    try {
      projectsTimer = task.delay(Math.max(0, delaySeconds), () => {
        projectsTimer = null;
        refreshProjects();
      });
    } catch {
      projectsTimer = null;
    }
  }

  function findProjectFor(server, projectId, directory) {
    const set = projectsByServer[server || "local"];
    if (!set) return null;
    if (typeof projectId === "string" && projectId && set.byId[projectId]) return set.byId[projectId];
    const dir = cleanDirectory(directory);
    if (!dir) return null;
    let best = null;
    let bestLen = -1;
    for (const project of set.list) {
      const projectDir = cleanDirectory(project.directory);
      if (!projectDir) continue;
      if (dir === projectDir || dir.startsWith(`${projectDir}/`)) {
        if (projectDir.length > bestLen) {
          best = project;
          bestLen = projectDir.length;
        }
      }
    }
    return best;
  }

  function avatarInitial(source) {
    const chars = Array.from(String(source || "").trim());
    return chars.length ? chars[0].toUpperCase() : "?";
  }

  function projectAvatar(server, projectId, directory) {
    const project = findProjectFor(server, projectId, directory);
    if (project) {
      const label = project.name || projectLabel(directory);
      return {
        name: label,
        letter: avatarInitial(project.name || projectLabel(project.directory) || label),
        image: project.image,
        color: project.color,
      };
    }
    const label = projectLabel(directory);
    return { name: label, letter: avatarInitial(label), image: "", color: "" };
  }

  function wantsSpin() {
    if (!dialogOpen || lastReducedMotion) return false;
    if (dictation.phase === "starting" || dictation.phase === "finishing") return true;
    if (state.phase === "loading") return true;
    const visible = titleQuery.empty ? recent : titleMatches;
    return state.phase !== "results" && visible.some((session) => sessionState(session) === "working");
  }

  function scheduleSpin() {
    if (spinTimer != null || !wantsSpin()) return;
    try {
      spinTimer = task.delay(SPIN_TICK_S, () => {
        spinTimer = null;
        if (!wantsSpin()) return;
        spinSignal.Fire();
        scheduleSpin();
      });
    } catch {
      spinTimer = null;
    }
  }

  function syncSpin() {
    if (wantsSpin()) scheduleSpin();
    else stopSpin();
  }

  function refreshRecent(resetSelection) {
    let rows = [];
    try {
      if (Sessions && typeof Sessions.List === "function") {
        const listed = Sessions.List({ server: "*" });
        if (Array.isArray(listed)) rows = listed;
      }
    } catch {
      rows = [];
    }
    rows = rows.filter((session) => session && !session.parentId && typeof session.id === "string");
    rows.sort((a, b) => {
      const delta = sessionTimestamp(b) - sessionTimestamp(a);
      if (delta !== 0) return delta;
      const ka = recentKey(a);
      const kb = recentKey(b);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return 0;
    });
    const nextProjectIndex = {};
    for (const session of rows) {
      if (typeof session.projectId === "string" && session.projectId) {
        nextProjectIndex[`${session.serverId || "local"}\u0000${session.id}`] = session.projectId;
      }
    }
    sessionProjectIndex = nextProjectIndex;
    const previousServers = new Set(rootSessions.map((session) => session.serverId || "local"));
    rootSessions = rows;
    recent = rows.slice(0, RECENT_LIMIT);
    refreshTitleMatches();
    const beforeWorking = recentWorking;
    const nextWorking = {};
    for (const session of rows) {
      if (sessionState(session) === "working") nextWorking[recentKey(session)] = true;
    }
    let stoppedWorking = false;
    for (const key of Object.keys(beforeWorking)) {
      if (!nextWorking[key]) stoppedWorking = true;
    }
    recentWorking = nextWorking;
    if (!recent.length) {
      recentActiveKey = null;
    } else if (
      resetSelection ||
      !recentActiveKey ||
      !recent.some((session) => recentKey(session) === recentActiveKey)
    ) {
      recentActiveKey = recentKey(recent[0]);
    }
    syncSpin();
    const addedServer = rows.some((session) => !previousServers.has(session.serverId || "local"));
    if (stoppedWorking || addedServer) scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
    if (addedServer) scheduleProjectsRefresh(UNREAD_DEBOUNCE_S);
    stateSignal.Fire();
  }

  if (Sessions && Sessions.Changed && typeof Sessions.Changed.Connect === "function") {
    Sessions.Changed.Connect(() => refreshRecent(false));
  }
  if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
    Sessions.RoutedChanged.Connect((session) => {
      let active = session;
      if (!active && typeof Sessions.Routed === "function") {
        try {
          active = Sessions.Routed();
        } catch {
          active = null;
        }
      }
      if (active && typeof active.id === "string") {
        if (setUnread(recentKey(active), false)) stateSignal.Fire();
      }
      scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
    });
  }
  if (Servers && Servers.Changed && typeof Servers.Changed.Connect === "function") {
    Servers.Changed.Connect(() => {
      refreshRecent(false);
      scheduleProjectsRefresh(UNREAD_DEBOUNCE_S);
    });
  }
  if (Server && typeof Server.OnEvent === "function") {
    try {
      const sessionEvents = Server.OnEvent("session.", { server: "*" });
      if (sessionEvents && typeof sessionEvents.Connect === "function") {
        sessionEvents.Connect((event) => {
          handleSessionEvent(event);
          refreshRecent(false);
        });
      }
    } catch {}
  }

  function recentActive() {
    return recent.find((session) => recentKey(session) === recentActiveKey);
  }

  function refreshTitleMatches() {
    const { empty, phrases, words } = titleQuery;
    titleMatches = [];
    if (!empty && (phrases.length || words.length)) {
      for (const session of rootSessions) {
        if (typeof session.title !== "string" || !session.title) continue;
        const title = session.title.toLowerCase();
        if (!words.every((word) => title.includes(word))) continue;
        if (phrases.length) {
          const normalized = stripPhraseSeparators(title);
          if (!phrases.every((phrase) => normalized.includes(phrase))) continue;
        }
        titleMatches.push(session);
        if (titleMatches.length === RECENT_LIMIT) break;
      }
    }
    if (titleActiveKey && !titleMatches.some((session) => recentKey(session) === titleActiveKey)) {
      titleActiveKey = null;
    }
  }

  function moveRecent(delta) {
    if (!recent.length) return;
    const currentIndex = recent.findIndex((session) => recentKey(session) === recentActiveKey);
    const current = currentIndex === -1 ? (delta > 0 ? -1 : 0) : currentIndex;
    const next = (current + delta + recent.length) % recent.length;
    recentActiveKey = recentKey(recent[next]);
    stateSignal.Fire();
  }

  // --- Presentation helpers -------------------------------------------------

  function hitTitle(hit) {
    return hit.title || t("search.untitled");
  }

  function projectLabel(directory) {
    const clean = String(directory || "").replace(/\/+$/, "");
    return clean.split("/").pop() || "";
  }

  function monthShort(date) {
    return t(`time.month.${date.getMonth() + 1}`);
  }

  function relativeTime(now, then) {
    const diff = Math.max(0, now - then);
    const s = Math.floor(diff / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (s < 60) return t("time.now");
    if (m < 60) return t("time.minutesAgo", { count: m });
    if (h < 24) return t("time.hoursAgo", { count: h });
    if (d < 7) return t("time.daysAgo", { count: d });
    const date = new Date(then);
    const nowDate = new Date(now);
    const base = { day: date.getDate(), month: monthShort(date) };
    return date.getFullYear() === nowDate.getFullYear()
      ? t("time.shortDate", base)
      : t("time.shortDateWithYear", { ...base, year: date.getFullYear() });
  }

  function fullDate(ms) {
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return t("time.fullDate", {
      day: date.getDate(),
      month: monthShort(date),
      year: date.getFullYear(),
      time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    });
  }

  function radarOpacity(cell, phase) {
    if (cell.ring === 0) return 0.64;
    const count = cell.count;
    const trail = cell.ring === 2 ? 7 : 4;
    const head = phase * count;
    let distance = (head - cell.index) % count;
    if (distance < 0) distance += count;
    if (distance >= trail) return 0.2;
    const t = (trail - distance) / trail;
    return Math.round((0.2 + 0.8 * t * t) * 1000) / 1000;
  }

  function radarNode(now, reduced) {
    const phase = ((now % RADAR_CYCLE_MS) / RADAR_CYCLE_MS + RADAR_PHASE0) % 1;
    const dots = [];
    for (const cell of RADAR_CELLS) {
      const opacity = reduced ? RADAR_STATIC[cell.row * 5 + cell.col] : radarOpacity(cell, phase);
      dots.push(
        ui.box({
          key: `dot-${cell.col}-${cell.row}`,
          pin: { left: RADAR_POS[cell.col], top: RADAR_POS[cell.row] },
          w: RADAR_DOT_SIZE,
          h: RADAR_DOT_SIZE,
          radius: RADAR_DOT_RADIUS,
          fill: "icon-weak",
          opacity,
        }),
      );
    }
    return ui.box({ key: "radar", w: 14, h: 14 }, dots);
  }

  function statusSlot(child, helpDate, label) {
    return ui.box(
      {
        key: "time",
        w: 16,
        h: 16,
        center: true,
        shrink: false,
        role: "status",
        label,
        help: helpDate,
      },
      [child],
    );
  }

  function statusDot(fill) {
    return ui.box({
      key: "status-dot",
      w: 7,
      h: 7,
      radius: 3.5,
      fill,
    });
  }

  function projectTile(avatar, dark) {
    const chosen = !!avatar.color;
    const fill = chosen ? avatar.color : ui.hex(dark ? "#ffffff12" : "#0000000b");
    const border = chosen ? ui.hex(dark ? "#ffffff38" : "#0000002b") : ui.hex(dark ? "#ffffff2e" : "#00000029");
    const ink = chosen ? "avatar-text" : ui.hex(dark ? "#ffffffcc" : "#000000a8");
    return ui.box(
      {
        key: "avatar-tile",
        w: 16,
        h: 16,
        radius: 4,
        center: true,
        fill,
        border,
        borderWidth: 0.5,
      },
      [
        ui.text(avatar.letter, {
          key: "avatar-initial",
          size: 11,
          weight: 560,
          lineHeight: 16,
          color: ink,
        }),
      ],
    );
  }

  function avatarNode(avatar, dark) {
    const tile = projectTile(avatar, dark);
    const face = avatar.image
      ? ui.image(
          {
            key: "avatar-image",
            src: avatar.image,
            w: 16,
            h: 16,
            radius: 4,
            fit: "cover",
            placeholder: ui.hex(dark ? "#ffffff12" : "#0000000b"),
          },
          [tile],
        )
      : tile;
    return ui.box({ key: "avatar", w: 16, h: 16, center: true, shrink: false }, [face]);
  }

  function rowChildren(title, directory, timestamp, mark, avatar, now, reduced, dark) {
    const project = (avatar && avatar.name) || projectLabel(directory);
    const ts = timestamp > 0 ? timestamp : now;
    const children = [
      avatarNode(avatar, dark),
      ui.text(title, {
        key: "title",
        size: 13,
        weight: 440,
        color: "text-strong",
        truncate: true,
        shrink: true,
        minW: 0,
      }),
    ];
    if (project) {
      children.push(
        ui.text(project, {
          key: "project",
          size: 13,
          color: "text-weak",
          truncate: true,
          grow: 1,
          shrink: true,
          minW: 0,
          help: directory,
        }),
      );
    } else {
      children.push(ui.spacer({ key: "spacer", grow: 1 }));
    }
    const helpDate = fullDate(ts);
    if (mark === "working") {
      children.push(statusSlot(radarNode(now, reduced), helpDate, t("status.working")));
    } else if (mark === "attention") {
      children.push(statusSlot(statusDot("status-warning"), helpDate, t("status.attention")));
    } else if (mark === "error") {
      children.push(statusSlot(statusDot("status-danger"), helpDate, t("status.error")));
    } else if (mark === "unread") {
      children.push(statusSlot(statusDot("accent"), helpDate, t("status.unread")));
    } else {
      children.push(
        ui.text(relativeTime(now, ts), {
          key: "time",
          size: 11,
          weight: 440,
          lineHeight: 16,
          tracking: 0.05,
          tabular: true,
          color: "text-weak",
          help: helpDate,
          shrink: false,
        }),
      );
    }
    return children;
  }

  function hitRow(hit, now, dark) {
    const projectId = sessionProjectIndex[`local\u0000${hit.sessionId}`] || "";
    return rowChildren(
      hitTitle(hit),
      hit.directory,
      hit.timeCreated,
      "idle",
      projectAvatar("local", projectId, hit.directory),
      now,
      false,
      dark,
    );
  }

  function recentRow(session, now, reduced, dark) {
    const server = session.serverId || "local";
    return rowChildren(
      session.title || t("search.untitled"),
      session.directory,
      sessionTimestamp(session),
      sessionState(session),
      projectAvatar(server, session.projectId, session.directory),
      now,
      reduced,
      dark,
    );
  }

  // --- Actions --------------------------------------------------------------

  function openSearch() {
    resetDictationState(false);
    generation += 1;
    state = idleState();
    searchEditor.SetText("");
    dialogOpen = true;
    dictationAvailable = false;
    syncDictationGate();
    refreshRecent(true);
    refreshUnread();
    refreshProjects();
    Dialog.Open("search");
    stateSignal.Fire();
    dictationSignal.Fire();
    detectDictationAvailability().finally(scheduleAvailabilityPoll);
  }

  function closeSearch() {
    generation += 1;
    teardownDictationDialog();
    stopSpin();
    state = idleState();
    stateSignal.Fire();
    Dialog.Close();
  }

  function dismissed() {
    generation += 1;
    teardownDictationDialog();
    stopSpin();
    state = idleState();
    stateSignal.Fire();
  }

  function openSession(sessionId, server, fromTitle = false) {
    let tab;
    try {
      tab = Tabs.Open({ server: server || "local", sessionId, focus: true });
    } catch {
      tab = null;
    }
    if (!tab) {
      const message = t("search.openTabFailed");
      if (fromTitle) {
        setState({ titleOpenError: message });
        return;
      }
      setState({
        phase: "open-error",
        hits: [],
        message,
        active: 0,
      });
      return;
    }
    const srv = server || "local";
    if (setUnread(`${srv}\u0000${sessionId}`, false)) stateSignal.Fire();
    scheduleUnreadRefresh(UNREAD_DEBOUNCE_S);
    teardownDictationDialog();
    stopSpin();
    Dialog.Close();
    Tabs.Focus(tab);
    generation += 1;
    state = idleState();
    stateSignal.Fire();
  }

  function openHit(hit) {
    openSession(hit.sessionId, "local");
  }

  function openRecentActive() {
    const session = recentActive();
    if (!session) return;
    openSession(session.id, session.serverId || "local");
  }

  function openTitleSession(session) {
    if (!isDictationActive()) openSession(session.id, session.serverId, true);
  }

  function moveActive(delta) {
    if (state.phase === "loading") return;
    if (titleQuery.empty) {
      moveRecent(delta);
      return;
    }
    if (state.phase === "open-error") return;
    if (state.phase !== "results") {
      if (isDictationActive() || !titleMatches.length) return;
      const count = titleMatches.length;
      const index = titleMatches.findIndex((session) => recentKey(session) === titleActiveKey);
      const current = index < 0 ? (delta > 0 ? -1 : 0) : index;
      titleActiveKey = recentKey(titleMatches[(current + delta + count) % count]);
      stateSignal.Fire();
      return;
    }
    const count = state.hits.length;
    const current = state.active < 0 ? (delta > 0 ? -1 : 0) : state.active;
    const next = (current + delta + count) % count;
    if (next !== state.active) setState({ active: next });
  }

  function contextSubmit() {
    if (state.phase === "loading") return;
    if (titleQuery.empty) {
      openRecentActive();
      return;
    }
    if (state.phase === "results") {
      openHit(state.hits[state.active]);
      return;
    }
    const session = state.phase === "open-error" ? null : titleMatches.find((row) => recentKey(row) === titleActiveKey);
    if (session) openTitleSession(session);
    else submitSearch();
  }

  async function submitSearch() {
    if (titleQuery.empty || isDictationActive() || state.phase === "loading" || state.phase === "results") return;
    const query = searchEditor.Text();
    const mine = ++generation;

    if (query.trimStart().startsWith("-")) {
      setState({
        phase: "error",
        hits: [],
        message: t("search.error.leadingHyphen"),
        active: 0,
        titleOpenError: "",
      });
      return;
    }

    setState({ phase: "loading", hits: [], message: "", active: 0, titleOpenError: "" });
    let result;
    try {
      result = await search(query);
    } catch (error) {
      if (mine !== generation) return;
      setState({
        phase: "error",
        hits: [],
        message: error && error.message ? error.message : t("error.unknown"),
        active: 0,
      });
      return;
    }
    if (mine !== generation) return;

    if (!result.ok) {
      setState({ phase: "error", hits: [], message: result.reason, active: 0 });
      return;
    }
    if (result.hits.length === 0) {
      setState({
        phase: "empty",
        hits: [],
        message: result.notice || "",
        active: 0,
      });
      return;
    }
    setState({ phase: "results", hits: result.hits, message: "", active: 0 });
  }

  // --- Input wiring ---------------------------------------------------------

  function isEnterChange(prev, text) {
    if (text === prev) return -1;
    let caret = -1;
    if (typeof searchEditor.SelectionUtf16 === "function") {
      const selection = searchEditor.SelectionUtf16();
      if (selection && selection.start === selection.stop && typeof selection.start === "number") {
        caret = selection.start;
      }
    }
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] !== "\n") continue;
      if (caret !== -1 && i + 1 !== caret) continue;
      const prefix = text.slice(0, i);
      const suffix = text.slice(i + 1);
      if (prefix.length + suffix.length <= prev.length && prev.startsWith(prefix) && prev.endsWith(suffix)) {
        return i;
      }
    }
    return -1;
  }

  searchEditor.Changed.Connect((text) => {
    if (restoringEnter || text === lastSearchText) return;
    const prev = lastSearchText;
    const enterIndex = isEnterChange(prev, text);
    if (enterIndex !== -1) {
      const selection =
        typeof searchEditor.SelectionUtf16 === "function" ? searchEditor.SelectionUtf16() : null;
      const active = isDictationActive();
      restoringEnter = true;
      try {
        searchEditor.SetText(prev);
      } finally {
        restoringEnter = false;
      }
      if (active && selection && typeof searchEditor.SetSelectionUtf16 === "function") {
        const caret =
          selection.start === selection.stop && selection.start === enterIndex + 1
            ? enterIndex
            : Math.min(selection.start, enterIndex, prev.length);
        searchEditor.SetSelectionUtf16(caret, caret);
      }
      handleEnterKey();
      return;
    }
    lastSearchText = text;
    generation += 1;
    state = idleState();
    titleQuery = parseTitleQuery(text);
    titleActiveKey = null;
    refreshTitleMatches();
    if (titleQuery.empty) recentActiveKey = recent.length ? recentKey(recent[0]) : null;
    syncSpin();
    stateSignal.Fire();
  });

  function handleNavigationKey(key) {
    if (key === "Escape") {
      handleEscapeKey();
      return;
    }
    if (key === "ArrowDown") {
      moveActive(1);
      return;
    }
    if (key === "ArrowUp") moveActive(-1);
  }

  searchEditor.KeyPressed.Connect(handleNavigationKey);

  function onListKey(event) {
    const key = event && (event.keyName || event.key);
    if (key === "Enter") {
      handleEnterKey();
      return;
    }
    handleNavigationKey(key);
  }

  // --- Rendering ------------------------------------------------------------

  function renderSessionList(now, reduced, dark, filtered = false) {
    const kind = filtered ? "title" : "recent";
    const label = filtered ? t("search.titleMatches.header") : t("search.recent.header");
    const rows = filtered ? titleMatches : recent;
    const activeKey = filtered ? titleActiveKey : recentActiveKey;
    const header = ui.text(label, {
      key: `${kind}-header`,
      size: 12,
      color: "text-weak",
      pl: 8,
      pt: 8,
      pb: 4,
    });
    if (!rows.length) {
      return ui.col({ key: `state-${kind}`, w: "full", pb: 6 }, [
        ...(filtered ? [] : [header]),
        ui.col({ key: `${kind}-empty`, w: "full", h: STATE_H, center: true, px: 16 }, [
          ui.text(filtered ? t("search.titleMatches.empty") : t("search.recent.empty"), {
            key: `${kind}-empty-text`,
            size: 13,
            color: "text-weak",
            role: "status",
            textAlign: "center",
          }),
        ]),
      ]);
    }
    return ui.col({ key: `state-${kind}`, w: "full", pb: 6, minH: 0, shrink: true }, [
      header,
      ui.listbox(
        {
          key: `${kind}-list`,
          label,
          scrollY: true,
          w: "full",
          maxH: RECENT_LIST_MAX_H,
          minH: 0,
          shrink: true,
          px: 6,
          pb: 6,
          gap: 2,
          keys: ["ArrowUp", "ArrowDown", "Enter", "Escape"],
          onKey: onListKey,
        },
        rows.map((session) =>
          ui.option(
            {
              key: recentKey(session),
              selected: recentKey(session) === activeKey,
              focusable: true,
              label: session.title || t("search.untitled"),
              direction: "row",
              h: ROW_H,
              w: "full",
              pl: 8,
              pr: 6,
              gap: 8,
              align: "center",
              radius: 6,
              hover: "surface-hover",
              press: "surface-press",
              onPress: () => {
                if (filtered) openTitleSession(session);
                else openSession(session.id, session.serverId);
              },
            },
            recentRow(session, now, reduced, dark),
          ),
        ),
      ),
    ]);
  }

  function renderMessage() {
    return ui.col({ key: "state-message", w: "full", h: STATE_H, center: true, px: 16 }, [
      ui.text(state.message, {
        size: 13,
        color: "text-weak",
        role: "alert",
        wrap: true,
        textAlign: "center",
      }),
    ]);
  }

  function renderTitleFilter(now, reduced, dark, copy) {
    const loading = state.phase === "loading";
    if (loading) {
      const listHeight = titleMatches.length
        ? 24 + Math.min(titleMatches.length * (ROW_H + 2) - 2 + 6, RECENT_LIST_MAX_H) + 6
        : STATE_H + 6;
      return ui.col({ key: "state-loading", w: "full", h: listHeight + 34, center: true }, [
        ui.row({ align: "center", gap: 6 }, [
          ui.box({ key: "loading-spinner", w: 16, h: 16, center: true, shrink: false }, [radarNode(now, reduced)]),
          ui.text(copy.loading, { key: "search-loading", size: 12, color: "text-weak", role: "status" }),
        ]),
      ]);
    }
    const dictating = isDictationActive();
    const disabled = loading || dictating;
    const hint = dictating
      ? t("search.hint.dictation")
      : titleActiveKey
        ? t("search.hint.openSession")
        : loading ? "" : copy.hint;
    const notice = titleMatches.length
      ? t("search.titleMatches.notice", { empty: copy.empty })
      : copy.empty;
    return ui.col({ key: "state-title-filter", w: "full", minH: 0, shrink: true, gap: 4 }, [
      renderSessionList(now, reduced, dark, true),
      ...(state.phase === "empty" ? [
        ui.text(notice, { key: "search-notice", size: 12, color: "text-weak", role: "status", wrap: true, px: 8 }),
        ...(state.message ? [
          ui.text(state.message, { key: "helper-notice", size: 12, color: "text-weak", role: "status", wrap: true, px: 8 }),
        ] : []),
      ] : []),
      ...[state.phase === "error" ? state.message : "", state.titleOpenError].filter(Boolean).map((message, index) =>
        ui.text(message, { key: `search-alert-${index}`, size: 12, color: "text-weak", role: "alert", wrap: true, px: 8 }),
      ),
      ui.row({ key: "search-actions", w: "full", px: 8, pb: 6, gap: 8, align: "center", shrink: false }, [
        ui.row({
          key: "search-action",
          role: "button",
          label: copy.button,
          focusable: !disabled,
          h: 24,
          px: 8,
          center: true,
          radius: 5,
          hover: disabled ? undefined : "surface-hover",
          press: disabled ? undefined : "surface-press",
          onPress: disabled ? undefined : () => {
            searchEditor.Focus();
            submitSearch();
          },
        }, [
          ui.text(copy.button, { size: 12, weight: 500, color: disabled ? "text-weak" : "text-strong" }),
        ]),
        ...(hint ? [
          ui.text(hint, { key: "presubmit-hint", size: 12, color: "text-weak", role: "status" }),
        ] : []),
      ]),
    ]);
  }

  function searchCopy(mode) {
    return {
      button: t(`search.${mode}.button`),
      hint: t(`search.${mode}.hint`),
      loading: t(`search.${mode}.loading`),
      results: t(`search.${mode}.results`),
      empty: t(`search.${mode}.empty`),
    };
  }

  function renderResultsArea(view) {
    const version = `${stateSignal.Version()}:${spinSignal.Version()}:${dictationSignal.Version()}`;
    return view.Memo("results-area", version, () => {
      const reduced = !!(view && view.reducedMotion);
      const dark = !!(view && view.dark);
      const now = Date.now();
      if (state.phase === "open-error") return renderMessage();
      if (titleQuery.empty) return renderSessionList(now, reduced, dark);
      const copy = searchCopy(titleQuery.mode);
      if (state.phase !== "results") return renderTitleFilter(now, reduced, dark, copy);
      return ui.col({ key: "state-results", w: "full", minH: 0, shrink: true }, [
        ui.text(copy.results, { key: "results-header", size: 12, color: "text-weak", pl: 8, pt: 8, pb: 4 }),
        ui.listbox(
          {
            key: "results",
            label: copy.results,
            scrollY: true,
            w: "full",
            shrink: true,
            minH: 0,
            px: 6,
            pb: 6,
            gap: 2,
            keys: ["ArrowUp", "ArrowDown", "Enter", "Escape"],
            onKey: onListKey,
          },
          state.hits.map((hit, index) =>
            ui.option(
              {
                key: hit.sessionId,
                selected: index === state.active,
                focusable: true,
                label: hitTitle(hit),
                direction: "row",
                h: ROW_H,
                w: "full",
                pl: 8,
                pr: 6,
                gap: 8,
                align: "center",
                radius: 6,
                hover: "surface-hover",
                press: "surface-press",
                onPress: () => openHit(hit),
              },
              hitRow(hit, now, dark),
            ),
          ),
        ),
      ]);
    });
  }

  function micButtonNode(now, reduced) {
    const phase = dictation.phase;
    if (phase === "idle" || phase === "failed") {
      const failed = phase === "failed" && !!dictation.error;
      return ui.iconButton({
        key: "mic-button",
        w: 28,
        h: 28,
        shrink: false,
        icon: "mic",
        size: "small",
        variant: "ghost",
        label: t("dictation.mic.label"),
        help: t("dictation.mic.label"),
        keybind: "opencode-find.dictate",
        color: failed ? "status-danger" : "icon-weak",
        onPress: () => pressDictationControl(),
      });
    }
    if (phase === "listening") {
      return ui.box(
        {
          key: "mic-button",
          role: "button",
          label: t("dictation.stop.label"),
          help: t("dictation.stop.label"),
          w: 28,
          h: 28,
          shrink: false,
          radius: 6,
          center: true,
          fill: "surface-2",
          hover: "surface-hover",
          press: "surface-press",
          onPress: () => pressDictationControl(),
        },
        [ui.box({ key: "stop-glyph", w: 10, h: 10, radius: 2, fill: "text-base" })],
      );
    }
    const starting = phase === "starting";
    const label = starting ? t("dictation.starting.label") : t("dictation.finishing.label");
    const props = {
      key: "mic-button",
      role: "button",
      label,
      help: label,
      w: 28,
      h: 28,
      shrink: false,
      radius: 6,
      center: true,
    };
    if (starting) props.onPress = () => pressDictationControl();
    return ui.box(props, [radarNode(now, reduced)]);
  }

  function dictationNoticeNode() {
    if (dictation.phase !== "failed" || !dictation.noticeShown || !dictation.error) return null;
    const error = dictation.error;
    const transient = error.transient === true;
    const children = [
      ui.text(error.message, {
        key: "dictation-notice-text",
        size: 12,
        color: "status-danger",
        wrap: true,
        grow: 1,
        shrink: true,
        minW: 0,
      }),
    ];
    if (error.action === "open-hex" || error.action === "mic-settings") {
      const label = error.action === "open-hex" ? t("dictation.action.openHex") : t("dictation.action.micSettings");
      children.push(
        ui.row(
          {
            key: "dictation-notice-action",
            role: "button",
            label,
            focusable: true,
            h: 24,
            px: 8,
            center: true,
            radius: 5,
            hover: "surface-hover",
            press: "surface-press",
            onPress: () => runDictationAction(error.action),
          },
          [ui.text(label, { key: "dictation-notice-action-text", size: 12, weight: 500, color: "text-strong" })],
        ),
      );
    }
    children.push(
      ui.row(
        {
          key: "dictation-notice-dismiss",
          role: "button",
          label: t("dictation.notice.dismiss"),
          help: t("dictation.notice.dismiss"),
          focusable: true,
          w: 20,
          h: 20,
          center: true,
          radius: 4,
          hover: "surface-hover",
          press: "surface-press",
          onPress: () => {
            hideDictationNotice();
            searchEditor.Focus();
          },
        },
        [
          ui.text("×", {
            key: "dictation-notice-dismiss-text",
            size: 14,
            lineHeight: 16,
            color: "text-weak",
          }),
        ],
      ),
    );
    return ui.row(
      {
        key: "dictation-notice",
        role: transient ? "status" : "alert",
        label: error.message,
        w: "full",
        mt: 6,
        px: 12,
        py: 4,
        gap: 6,
        align: "center",
      },
      children,
    );
  }

  ctx.AddDialog({
    id: "search",
    title: t("search.title"),
    size: "tall",
    onDismiss: dismissed,
    render: (view) => {
      const reduced = !!(view && view.reducedMotion);
      if (reduced !== lastReducedMotion) {
        lastReducedMotion = reduced;
        syncSpin();
      }
      dictationSignal.Version();
      spinSignal.Version();
      const now = Date.now();
      const notice = dictationNoticeNode();
      return ui.col({ w: "full" }, [
        ui.col({ key: "search-area", w: "full", pt: 6, px: 6 }, [
          ui.row({ key: "header", w: "full", h: 28, pl: 6, pr: 6, gap: 6, align: "center" }, [
            ui.box({ key: "search-icon", w: 16, h: 16, center: true, shrink: false }, [
              ui.icon("magnifying-glass", { size: 16, color: "icon-weak" }),
            ]),
            ui.field({
              editor: searchEditor,
              variant: "bare",
              grow: 1,
              shrink: true,
              minW: 0,
              label: t("search.field.label"),
              placeholder: t("search.field.placeholder"),
              keys: ["ArrowUp", "ArrowDown", "Escape"],
              onSubmit: () => handleEnterKey(),
            }),
            ...(micVisible() ? [micButtonNode(now, reduced)] : []),
          ]),
        ]),
        ...(notice ? [notice] : []),
        ui.divider({ key: "divider", color: "border-weak", mt: 6, mb: 2 }),
        renderResultsArea(view),
      ]);
    },
  });

  ctx.AddCommand({
    id: "search",
    title: t("command.search.title"),
    keywords: t("command.search.keywords"),
    group: t("command.search.group"),
    featured: true,
    bind: "mod+alt+f",
    run: openSearch,
  });

  ctx.AddCommand({
    id: "dictate",
    title: t("command.dictate.title"),
    bind: "mod+shift+m",
    editable: true,
    hidden: true,
    enabled: () => (dictationGate ? dictationGate.Get() : dialogOpen && micVisible()),
    run: () => pressDictationControl(),
  });

  if (typeof ctx.AddSlot === "function") {
    ctx.AddSlot({
      id: "sidebar-search",
      at: "sidebar.section",
      order: 50,
      render: (view) =>
        ui.row(
          {
            key: "find-sidebar-search",
            role: "button",
            label: t("sidebar.search.label"),
            w: "full",
            h: 28,
            mt: -7,
            px: 8,
            gap: 8,
            align: "center",
            radius: 6,
            hover: "surface-hover",
            press: "surface-press",
            hoverTransition: "instant",
            onPress: view.Handler(() => openSearch()),
          },
          [
            ui.icon("find", { key: "find-sidebar-icon", size: 16, color: "text-faint" }),
            ui.text(t("sidebar.search.label"), {
              key: "find-sidebar-label",
              size: 13,
              weight: 440,
              lineHeight: 16,
              color: "text-faint",
              truncate: true,
              shrink: true,
              minW: 0,
            }),
          ],
        ),
    });
  }
});
