const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");

function createUi() {
  function node(type, props, children) {
    return { type, props: props || {}, children: children || [] };
  }
  return {
    box: (props, children) => node("box", props, children),
    row: (props, children) => node("row", props, children),
    col: (props, children) => node("col", props, children),
    text: (content, props) => node("text", { ...(props || {}), content }),
    icon: (name, props) => node("icon", { ...(props || {}), name }),
    iconButton: (props) => node("iconButton", props),
    image: (props, fallback) =>
      node("image", props, fallback == null ? [] : Array.isArray(fallback) ? fallback : [fallback]),
    hex: (value) => value,
    field: (props) => node("field", props),
    divider: (props) => node("divider", props),
    loader: (props) => node("loader", props),
    listbox: (props, children) => node("listbox", props, children),
    option: (props, children) => node("option", props, children),
    spacer: (props) => node("spacer", props),
    button: (props) => node("button", props),
  };
}

const taskStub = {
  delay(seconds, cb, ...args) {
    const handle = setTimeout(() => cb(...args), Math.max(0, Number(seconds) * 1000));
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  },
  cancel(handle) {
    if (handle != null) clearTimeout(handle);
  },
  defer(cb, ...args) {
    const handle = setTimeout(() => cb(...args), 0);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  },
  spawn(cb, ...args) {
    return cb(...args);
  },
};

function loadCjs(file, intercept) {
  const code = fs.readFileSync(file, "utf8");
  const mod = { exports: {} };
  const req = (id) => {
    if (intercept && Object.prototype.hasOwnProperty.call(intercept, id)) return intercept[id];
    return require(id);
  };
  const fn = new Function("require", "module", "exports", "__filename", "__dirname", "task", code);
  fn(req, mod, mod.exports, file, path.dirname(file), taskStub);
  return mod.exports;
}

function loadGeneratedExport(relativePath) {
  const code = fs.readFileSync(path.join(root, relativePath), "utf8");
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return mod.exports;
}

const helperSource = loadGeneratedExport("gui/find-helper-source.js");
const dictationHelperSource = loadGeneratedExport("gui/dictation-helper-source.js");

function makeSignal() {
  const cbs = [];
  let version = 0;
  return {
    Version: () => version,
    Fire(...args) {
      version += 1;
      for (const cb of cbs.slice()) cb(...args);
    },
    Connect(cb) {
      cbs.push(cb);
      return { Connected: true, Disconnect() {} };
    },
    Once() {
      return { Connected: true, Disconnect() {} };
    },
    Wait() {
      return new Promise(() => {});
    },
  };
}

function makeEditor() {
  let text = "";
  const changed = makeSignal();
  const keyPressed = makeSignal();
  return {
    Text: () => text,
    SetText(value) {
      text = value;
      changed.Fire(text);
    },
    Version: () => 0,
    Focus() {},
    Blur() {},
    Focused: () => false,
    Changed: changed,
    KeyPressed: keyPressed,
  };
}

function runAsync(spec) {
  return new Promise((resolve) => {
    execFile(
      spec.program,
      spec.args || [],
      { timeout: (spec.timeout || 0) * 1000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...(spec.env || {}) } },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error && typeof error.code === "number" ? error.code : undefined,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: error && typeof error.code !== "number" ? String(error.message) : undefined,
          timedOut: Boolean(error && error.killed),
        });
      },
    );
  });
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-find-real-"));
const state = { dialogs: new Map(), open: null, command: null, commands: [], titlebar: null, editors: [], tabs: [], writes: [] };
const smokeQuery = "дайджест скиллов из интернета";
const smokeTitle = "Дайджест скиллов из интернета — проверка названия";

const ctx = {
  contract: "1.22",
  services: {
    Dialog: {
      Open(id) {
        state.open = id;
      },
      Close() {
        state.open = null;
      },
      IsOpen(id) {
        return state.open === id;
      },
    },
    Process: { RunAsync: runAsync },
    Tabs: {
      Open(spec) {
        state.tabs.push(spec);
        return "tab-real";
      },
      Focus() {},
    },
    Sessions: {
      List() {
        return [{ id: "title-smoke-fixture", serverId: "local", title: smokeTitle, updated: Date.now() }];
      },
      Changed: makeSignal(),
    },
    Servers: { Changed: makeSignal() },
    Server: { OnEvent() { return makeSignal(); } },
    App: {
      TempDir: () => tempDir,
      WriteDataFileAsync(rel, content, options) {
        state.writes.push({ rel, content, options });
        fs.writeFileSync(path.join(tempDir, rel), content, "utf8");
        return Promise.resolve({ ok: true });
      },
    },
    Store: {
      Memory(name, initial) {
        let value = initial;
        return {
          Get: () => value,
          Set(next) {
            value = next;
          },
          Version: () => 0,
          Changed: makeSignal(),
        };
      },
    },
  },
  Disposing: makeSignal(),
  CreateEditor() {
    const editor = makeEditor();
    state.editors.push(editor);
    return editor;
  },
  CreateSignal: makeSignal,
  AddDialog(spec) {
    state.dialogs.set(spec.id, spec);
    return { Withdraw() {}, Refresh() {} };
  },
  AddCommand(spec) {
    state.commands.push(spec);
    if (spec.id === "search") state.command = spec;
    return { Withdraw() {}, Refresh() {} };
  },
  AddTitlebarItem(spec) {
    state.titlebar = spec;
    return { Withdraw() {}, Refresh() {} };
  },
};

const plugin = loadCjs(path.join(root, "gui", "init.js"), {
  "@opencode/plugin": { contract: "1.22", defineWindow: (setup) => ({ setup }) },
  "@opencode/ui": createUi(),
  "./find-helper-source.js": helperSource,
  "./dictation-helper-source.js": dictationHelperSource,
});
plugin.setup(ctx);

const view = { Memo: (key, version, build) => build(), Handler: (fn) => fn, reducedMotion: false, dark: true };
const render = () => state.dialogs.get("search").render(view, {});

function findAll(node, type) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (n.type === type) out.push(n);
    (n.children || []).forEach(walk);
  };
  walk(node);
  return out;
}

function findRuntimePackage() {
  if (process.env.OPENCODE_FIND_PKG && fs.existsSync(path.join(process.env.OPENCODE_FIND_PKG, "dist/src/sdk.js"))) {
    return process.env.OPENCODE_FIND_PKG;
  }
  const roots = [];
  if (process.env.XDG_CACHE_HOME) roots.push(path.join(process.env.XDG_CACHE_HOME, "opencode", "npm"));
  roots.push(path.join(os.homedir(), ".cache", "opencode", "npm"));
  roots.push(path.join(os.homedir(), "Library", "Caches", "opencode", "npm"));
  const candidates = [];
  for (const cache of [...new Set(roots)]) {
    try {
      const scopeDir = path.join(cache, "@josxa");
      for (const entry of fs.readdirSync(scopeDir)) {
        if (!entry.startsWith("opencode-recall@")) continue;
        const versionDir = path.join(scopeDir, entry);
        for (const build of fs.readdirSync(versionDir)) {
          const root = path.join(versionDir, build, "node_modules/@josxa/opencode-recall");
          if (!fs.existsSync(path.join(root, "dist/src/sdk.js"))) continue;
          candidates.push({ root, preferred: entry.includes("opencode-v2") ? 1 : 0 });
        }
      }
    } catch {}
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.preferred - b.preferred || a.root.localeCompare(b.root));
  return candidates[candidates.length - 1].root;
}

function pickQuotePair(text) {
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ["«", "»"],
    ["“", "”"],
    ["‘", "’"],
  ];
  return pairs.find(([open, close]) => !text.includes(open) && !text.includes(close));
}

async function main() {
  async function submitAndWait(query, expectedTitles) {
    state.command.run();
    assert.equal(state.open, "search");
    state.editors[0].SetText(query);
    if (expectedTitles) {
      assert.deepEqual(findAll(render(), "option").map((row) => row.props.label), expectedTitles);
    }
    findAll(render(), "field")[0].props.onSubmit();
    for (let i = 0; i < 760; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const tree = render();
      const list = findAll(tree, "listbox").find((node) => node.props.key === "results");
      const texts = findAll(tree, "text");
      const alert = texts.find((node) => node.props.role === "alert");
      assert.equal(alert, undefined, `unexpected alert: ${alert && alert.props.content}`);
      const notice = texts.find((node) => node.props.key === "search-notice");
      if (list || notice) {
        return { options: list ? findAll(list, "option") : [], notice: notice && notice.props.content };
      }
    }
    assert.fail(`no confirmed search result for ${query}`);
  }

  state.command.run();
  state.editors[0].SetText(smokeQuery);
  assert.deepEqual(findAll(render(), "option").map((row) => row.props.label), [smokeTitle]);
  assert.equal(state.writes.length, 0, "title filtering does not materialize the helper");
  const { options } = await submitAndWait(smokeQuery, [smokeTitle]);
  assert.equal(state.writes.length, 1, "helper written once to temp dir");
  assert.equal(state.writes[0].rel, "find.mjs");
  assert.ok(fs.existsSync(path.join(tempDir, "find.mjs")), "materialized helper exists");
  console.log("real find rows:", options.length);
  if (options.length) {
    console.log("first row label:", options[0].props.label);
    options[0].props.onPress();
    assert.equal(state.tabs.length, 1);
    assert.equal(state.open, null);
  }

  const noMatchPhrase = `"__find_phrase_smoke_no_match_${randomUUID()}__"`;
  const result = await submitAndWait(noMatchPhrase, []);
  assert.equal(result.options.length, 0, "no-match quoted phrase returns no rows");
  assert.equal(result.notice, "По фразе ничего не найдено", "no-match quoted phrase shows empty state");
  assert.equal(state.writes.length, 1, "helper reused for quoted phrase search");

  const firstTitle = options[0]?.props.label;
  if (firstTitle && firstTitle !== "(без названия)") {
    const pair = pickQuotePair(firstTitle);
    if (pair) {
      const mixedQuery = `${pair[0]}${firstTitle}${pair[1]} дайджест`;
      const result = await submitAndWait(mixedQuery);
      assert.ok(
        result.options.length > 0 || /^По фразе и содержанию ничего не найдено(?: — показаны совпадения по названию)?$/.test(result.notice),
        "mixed query ends in results or empty state",
      );
    }
  }

  const runtimePkg = findRuntimePackage();
  assert.ok(runtimePkg, "runtime package resolved for contract smoke");
  const sdk = await import(pathToFileURL(path.join(runtimePkg, "dist/src/sdk.js")).href);
  const historyModule = await import(pathToFileURL(path.join(runtimePkg, "dist/src/history-sources.js")).href);
  assert.equal(typeof historyModule.HistorySources, "function", "HistorySources internal export present");
  assert.equal(typeof sdk.OllamaEmbeddingProvider, "function", "OllamaEmbeddingProvider export present");
  const history = new historyModule.HistorySources();
  try {
    const contractResult = await history.search(
      "service",
      { limit: 10, excludeSubagents: false, sessionIds: ["__find_contract_probe__"] },
      { semantic: false, lexical: true, sync: false },
    );
    assert.deepEqual(contractResult.rows, [], "HistorySources.search filters lexical rows by sessionIds allowlist");
  } finally {
    history.close();
  }
  console.log("real flow ok");
}

main()
  .finally(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  })
  .catch((error) => {
    console.error("FAILED:", error);
    process.exit(1);
  });
