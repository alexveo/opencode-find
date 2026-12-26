const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const helper = path.join(root, "src", "dictation-helper.mjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opencode-find-dictation-"));
}

function writeEndpoint(dir, port, token = "tok-test") {
  fs.writeFileSync(
    path.join(dir, "local-api.json"),
    JSON.stringify({ port, token, apiVersion: "2" }),
    "utf8",
  );
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function makeFakeHex(options = {}) {
  const state = {
    requests: [],
    heartbeats: 0,
    starts: 0,
    finishes: 0,
    cancels: 0,
    transcript: options.transcript === undefined ? "план проекта" : options.transcript,
    startCodes: options.startCodes ? [...options.startCodes] : [],
    heartbeatCodes: options.heartbeatCodes ? [...options.heartbeatCodes] : [],
    startDelayMs: options.startDelayMs || 0,
    finishNeverResponds: Boolean(options.finishNeverResponds),
    finishInvalid: Boolean(options.finishInvalid),
    serviceCapture: options.serviceCapture !== false,
    onRequest: options.onRequest || null,
  };
  let server;
  let port;
  const ready = listen((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (state.onRequest) state.onRequest(req, res, state);
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (req.method === "GET" && req.url === "/capabilities") {
        return send(200, { serviceCapture: state.serviceCapture, dictationPartials: false });
      }
      if (req.method === "POST" && req.url === "/dictations") {
        state.starts += 1;
        const code = state.startCodes.shift();
        const answer = () => {
          if (code) return send(409, { code });
          return send(200, { id: 7, ownerToken: "owner-7" });
        };
        if (state.startDelayMs > 0) setTimeout(answer, state.startDelayMs);
        else answer();
        return;
      }
      if (req.method === "POST" && req.url === "/dictations/7/heartbeat") {
        state.heartbeats += 1;
        const code = state.heartbeatCodes.shift();
        if (code) return send(409, { code });
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "POST" && req.url === "/dictations/7/finish") {
        state.finishes += 1;
        if (state.finishNeverResponds) return;
        if (state.finishInvalid) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{not json");
          return;
        }
        return send(200, { transcript: state.transcript });
      }
      if (req.method === "POST" && req.url === "/dictations/7/cancel") {
        state.cancels += 1;
        res.writeHead(204);
        return res.end();
      }
      send(404, { code: "not_found" });
    });
  }).then((started) => {
    server = started.server;
    port = started.port;
  });
  return {
    state,
    ready: ready.then(() => ({ port })),
    get port() {
      return port;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function startHelper({ supportDir, env = {} }) {
  const child = spawn(process.execPath, [helper], {
    env: {
      ...process.env,
      HEX_APPLICATION_SUPPORT_DIR: supportDir,
      OPENCODE_FIND_DICTATION_READY_MS: "1500",
      OPENCODE_FIND_DICTATION_HEARTBEAT_MS: "60",
      OPENCODE_FIND_DICTATION_TAIL_MS: "15",
      OPENCODE_FIND_DICTATION_FINISH_MS: "500",
      OPENCODE_FIND_DICTATION_POLL_MS: "20",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const waiters = [];
  let stdoutBuf = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        event = { type: "invalid", line, error: String(error) };
      }
      events.push(event);
      for (const waiter of waiters.slice()) waiter();
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  function waitFor(predicate, label, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (predicate(events)) return true;
        return false;
      };
      if (check()) return resolve(events);
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onChange);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timeout waiting for ${label}; events=${JSON.stringify(events)} stderr=${stderr}`));
      }, timeoutMs);
      function onChange() {
        if (check()) {
          clearTimeout(timer);
          const idx = waiters.indexOf(onChange);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(events);
        }
      }
      waiters.push(onChange);
    });
  }
  return {
    child,
    events,
    exited,
    waitFor,
    stderr: () => stderr,
    send(command) {
      child.stdin.write(`${JSON.stringify(command)}\n`);
    },
  };
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makeOpenStub(dir, mode) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(dir, "open.log");
  const file = path.join(binDir, "open");
  const script =
    mode === "write-endpoint"
      ? `#!/bin/sh
printf '%s\\n' "$@" > "$OPEN_LOG"
printf '{"port":%s,"token":"%s","apiVersion":"2"}\\n' "$FAKE_PORT" "$FAKE_TOKEN" > "$HEX_APPLICATION_SUPPORT_DIR/local-api.json"
`
      : `#!/bin/sh
printf '%s\\n' "$@" > "$OPEN_LOG"
`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return { binDir, log };
}

async function main() {
  const cleanup = [];
  try {
    // 1. Happy path: capabilities, capture, heartbeats, stop, tail, finish, result.
    {
      const fake = makeFakeHex({ transcript: "план проекта" });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready");
      const startReq = fake.state.requests.find((r) => r.url === "/dictations" && r.method === "POST");
      assert.ok(startReq, "POST /dictations sent");
      assert.equal(startReq.headers.authorization, "Bearer tok-test");
      assert.deepEqual(JSON.parse(startReq.body), { source: "opencode-find", partials: false });
      await new Promise((r) => setTimeout(r, 180));
      assert.ok(fake.state.heartbeats >= 2, "heartbeats sent while listening");
      const hbReq = fake.state.requests.find((r) => r.url.endsWith("/heartbeat"));
      assert.equal(hbReq.headers["x-hex-dictation-token"], "owner-7", "owner token header on heartbeat");
      const stoppedAt = Date.now();
      h.send({ cmd: "stop" });
      await h.waitFor((ev) => ev.some((e) => e.type === "result" || e.type === "error"), "result");
      const result = h.events.find((e) => e.type === "result");
      assert.ok(result, "result event emitted");
      assert.equal(result.text, "план проекта");
      const finishReq = fake.state.requests.find((r) => r.url.endsWith("/finish"));
      assert.ok(finishReq, "finish sent");
      assert.equal(finishReq.headers["x-hex-dictation-token"], "owner-7");
      assert.equal(finishReq.body, "", "finish has an empty body");
      assert.ok(Date.now() - stoppedAt >= 15, "stop tail waited before finish");
      const exit = await withTimeout(h.exited, 1000, "happy exit");
      assert.equal(exit.code, 0);
      assert.equal(h.events.some((e) => e.type === "invalid"), false, "stdout is JSON lines only");
    }

    // 2. Empty transcript -> transient empty error, no result.
    {
      const fake = makeFakeHex({ transcript: "  \n\t " });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready empty");
      h.send({ cmd: "stop" });
      await h.waitFor((ev) => ev.some((e) => e.type === "error" || e.type === "result"), "empty error");
      assert.equal(h.events.some((e) => e.type === "result"), false, "no result on empty transcript");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "empty");
      assert.equal(err.transient, true);
      assert.match(err.message, /Hex ничего не услышал/);
      await withTimeout(h.exited, 1000, "empty exit");
    }

    // 3. Error taxonomy mapping.
    {
      const cases = [
        { startCodes: ["dictation-busy"], expect: { code: "busy", transient: true, action: null }, needle: /уже запис/ },
        { startCodes: ["service-capture-unavailable"], expect: { code: "no-engine", transient: false, action: "open-hex" }, needle: /Hex/ },
        { startCodes: ["model-not-loaded"], expect: { code: "no-model", transient: false, action: "open-hex" }, needle: /модел/ },
        { startCodes: ["not_found"], expect: { code: "outdated", transient: false, action: "open-hex" }, needle: /Обнов/ },
        { startCodes: ["microphone-denied"], expect: { code: "permission", transient: false, action: "mic-settings" }, needle: /микрофон/ },
        { serviceCapture: false, expect: { code: "outdated", transient: false, action: "open-hex" }, needle: /Hex/ },
      ];
      for (const scenario of cases) {
        const fake = makeFakeHex({
          startCodes: scenario.startCodes,
          serviceCapture: scenario.serviceCapture !== false,
        });
        cleanup.push(() => fake.close());
        await fake.ready;
        const dir = tempDir();
        cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        writeEndpoint(dir, fake.port);
        const h = startHelper({ supportDir: dir });
        cleanup.push(() => h.child.kill("SIGKILL"));
        await h.waitFor((ev) => ev.some((e) => e.type === "error"), "error mapping");
        const err = h.events.find((e) => e.type === "error");
        assert.equal(err.code, scenario.expect.code);
        assert.equal(err.transient, scenario.expect.transient);
        assert.equal(err.action, scenario.expect.action);
        assert.match(err.message, scenario.needle);
        assert.equal(h.events.some((e) => e.type === "ready"), false);
        await withTimeout(h.exited, 1000, "error mapping exit");
      }
    }

    // 4. Connection lost during listening (heartbeats fail) -> persistent open-hex error.
    {
      const fake = makeFakeHex({ heartbeatCodes: ["service-capture-unavailable", "service-capture-unavailable", "service-capture-unavailable"] });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir, env: { OPENCODE_FIND_DICTATION_HEARTBEAT_MS: "25" } });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready heartbeat loss");
      await h.waitFor((ev) => ev.some((e) => e.type === "error"), "heartbeat error");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "connection");
      assert.equal(err.transient, false);
      assert.equal(err.action, "open-hex");
      assert.match(err.message, /Связь с Hex потеряна/);
      await withTimeout(h.exited, 1000, "heartbeat loss exit");
    }

    // 5. Hex ends capture on its side -> transient stopped error.
    {
      const fake = makeFakeHex({ heartbeatCodes: ["dictation-not-active"] });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir, env: { OPENCODE_FIND_DICTATION_HEARTBEAT_MS: "25" } });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready stopped");
      await h.waitFor((ev) => ev.some((e) => e.type === "error"), "stopped error");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "stopped");
      assert.equal(err.transient, true);
      assert.equal(err.action, null);
      assert.match(err.message, /Hex остановил запись/);
      await withTimeout(h.exited, 1000, "stopped exit");
    }

    // 6. Cancel while listening posts /cancel and exits with no result.
    {
      const fake = makeFakeHex();
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready cancel");
      h.send({ cmd: "cancel" });
      await withTimeout(h.exited, 1000, "cancel exit");
      assert.equal(fake.state.cancels, 1, "cancel endpoint called once");
      const cancelReq = fake.state.requests.find((r) => r.url.endsWith("/cancel"));
      assert.equal(cancelReq.headers["x-hex-dictation-token"], "owner-7");
      assert.equal(h.events.some((e) => e.type === "result" || e.type === "error"), false);
    }

    // 7. Cancel racing an in-flight /dictations request still cancels the accepted capture.
    {
      const fake = makeFakeHex({ startDelayMs: 120 });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      const raceDeadline = Date.now() + 2000;
      while (fake.state.starts < 1 && Date.now() < raceDeadline) await new Promise((r) => setTimeout(r, 5));
      assert.equal(fake.state.starts, 1, "delayed /dictations request reached fake Hex");
      h.send({ cmd: "cancel" });
      await withTimeout(h.exited, 1500, "cancel race exit");
      assert.equal(fake.state.cancels, 1, "late capture cancelled");
      assert.equal(h.events.some((e) => e.type === "ready" || e.type === "result" || e.type === "error"), false);
    }

    // 8. Finish timeout -> persistent open-hex error.
    {
      const fake = makeFakeHex({ finishNeverResponds: true });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir, env: { OPENCODE_FIND_DICTATION_FINISH_MS: "80" } });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready finish timeout");
      h.send({ cmd: "stop" });
      await h.waitFor((ev) => ev.some((e) => e.type === "error" || e.type === "result"), "finish timeout");
      const err = h.events.find((e) => e.type === "error");
      assert.ok(err, "finish timeout error");
      assert.equal(err.code, "finish-timeout");
      assert.equal(err.transient, false);
      assert.equal(err.action, "open-hex");
      assert.match(err.message, /распознать/);
      assert.equal(h.events.some((e) => e.type === "result"), false);
      await withTimeout(h.exited, 1000, "finish timeout exit");
    }

    // 8b. Finish returns invalid JSON -> persistent finish-failed error, not an empty transcript.
    {
      const fake = makeFakeHex({ finishInvalid: true });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready finish invalid");
      h.send({ cmd: "stop" });
      await h.waitFor((ev) => ev.some((e) => e.type === "error" || e.type === "result"), "finish invalid error");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "finish-failed");
      assert.equal(err.transient, false);
      assert.equal(err.action, "open-hex");
      await withTimeout(h.exited, 1000, "finish invalid exit");
    }

    // 8c. Cancel during the stop tail cancels capture without sending /finish.
    {
      const fake = makeFakeHex();
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir, env: { OPENCODE_FIND_DICTATION_TAIL_MS: "600" } });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "ready tail cancel");
      h.send({ cmd: "stop" });
      await new Promise((r) => setTimeout(r, 30));
      h.send({ cmd: "cancel" });
      await withTimeout(h.exited, 1000, "tail cancel exit");
      assert.equal(fake.state.finishes, 0, "finish not requested after cancel in tail");
      assert.equal(fake.state.cancels, 1, "cancel sent during tail");
      assert.equal(h.events.some((e) => e.type === "result" || e.type === "error"), false);
    }

    // 9. Stdin close and SIGTERM both cancel a listening capture.
    for (const mode of ["stdin-close", "sigterm"]) {
      const fake = makeFakeHex();
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeEndpoint(dir, fake.port);
      const h = startHelper({ supportDir: dir });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), `ready ${mode}`);
      if (mode === "stdin-close") h.child.stdin.end();
      else h.child.kill("SIGTERM");
      await withTimeout(h.exited, 1500, `${mode} exit`);
      assert.equal(fake.state.cancels, 1, `${mode} cancels capture`);
      assert.equal(h.events.some((e) => e.type === "result" || e.type === "error"), false);
    }

    // 10. Stopped Hex launches hidden via `open -g -a Hex`, retries warming capture, then ready.
    {
      const fake = makeFakeHex({ startCodes: ["service-capture-unavailable"] });
      cleanup.push(() => fake.close());
      await fake.ready;
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const { binDir, log } = makeOpenStub(dir, "write-endpoint");
      const h = startHelper({
        supportDir: dir,
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          OPEN_LOG: log,
          FAKE_PORT: String(fake.port),
          FAKE_TOKEN: "tok-launch",
          OPENCODE_FIND_DICTATION_READY_MS: "1000",
          OPENCODE_FIND_DICTATION_POLL_MS: "15",
        },
      });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "ready"), "launch ready");
      assert.equal(fake.state.starts, 2, "retried warming capture once");
      const openArgs = fs.readFileSync(log, "utf8").trim().split("\n");
      assert.deepEqual(openArgs, ["-g", "-a", "Hex"]);
      const startReq = fake.state.requests.find((r) => r.url === "/dictations");
      assert.equal(startReq.headers.authorization, "Bearer tok-launch");
      h.send({ cmd: "cancel" });
      await withTimeout(h.exited, 1000, "launch exit");
    }

    // 11. Launch readiness timeout with no endpoint -> persistent open-hex error.
    {
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const { binDir, log } = makeOpenStub(dir, "noop");
      const h = startHelper({
        supportDir: dir,
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          OPEN_LOG: log,
          OPENCODE_FIND_DICTATION_READY_MS: "80",
          OPENCODE_FIND_DICTATION_POLL_MS: "10",
        },
      });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "error"), "launch timeout");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "launch-timeout");
      assert.equal(err.transient, false);
      assert.equal(err.action, "open-hex");
      assert.match(err.message, /Hex/);
      await withTimeout(h.exited, 1000, "launch timeout exit");
    }

    // 11b. A failing `open` command reports launch-failed without waiting for the readiness budget.
    {
      const dir = tempDir();
      cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const binDir = path.join(dir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, "open"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const started = Date.now();
      const h = startHelper({
        supportDir: dir,
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          OPENCODE_FIND_DICTATION_READY_MS: "2000",
          OPENCODE_FIND_DICTATION_POLL_MS: "10",
        },
      });
      cleanup.push(() => h.child.kill("SIGKILL"));
      await h.waitFor((ev) => ev.some((e) => e.type === "error"), "launch command failure");
      const err = h.events.find((e) => e.type === "error");
      assert.equal(err.code, "launch-failed");
      assert.equal(err.action, "open-hex");
      assert.ok(Date.now() - started < 1000, "launch failure does not wait for full budget");
      await withTimeout(h.exited, 1000, "launch failure exit");
    }

    console.log("dictation helper checks passed");
  } finally {
    for (const fn of cleanup.reverse()) {
      try {
        await fn();
      } catch {}
    }
  }
}

main().catch((error) => {
  console.error("FAILED:", error);
  process.exit(1);
});
