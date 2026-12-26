const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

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

const ui = createUi();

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

const helperSource = (() => {
  const code = fs.readFileSync(path.join(root, "gui", "find-helper-source.js"), "utf8");
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return mod.exports;
})();

const dictationHelperSource = (() => {
  const code = fs.readFileSync(path.join(root, "gui", "dictation-helper-source.js"), "utf8");
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return mod.exports;
})();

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

function createI18n() {
  const catalogs = {
    ru: JSON.parse(fs.readFileSync(path.join(root, "gui", "locales", "ru.json"), "utf8")),
    en: JSON.parse(fs.readFileSync(path.join(root, "gui", "locales", "en.json"), "utf8")),
  };
  const changed = makeSignal();
  let language = "ru";
  function lookup(catalog, key, params) {
    let value = catalog[key];
    if (value === undefined && params && Object.prototype.hasOwnProperty.call(params, "count")) {
      value = catalog[`${key}.${Number(params.count) === 1 ? "one" : "other"}`];
    }
    return value;
  }
  function T(key, params) {
    let value = lookup(catalogs[language], key, params);
    if (value === undefined) value = lookup(catalogs.en, key, params);
    if (value === undefined) return key;
    return String(value).replace(/\{\{(\w+)\}\}/g, (match, name) =>
      params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    );
  }
  return {
    T,
    Changed: changed,
    Language: () => language,
    SetLanguage(next) {
      if (next === language) return;
      language = next;
      changed.Fire(language);
    },
  };
}

const i18n = createI18n();

function makeEditor() {
  let text = "";
  let version = 0;
  let start = 0;
  let stop = 0;
  let focusCalls = 0;
  const changed = makeSignal();
  const keyPressed = makeSignal();
  const clamp = (value) => Math.max(0, Math.min(text.length, Number(value) || 0));
  return {
    Text: () => text,
    SetText(value) {
      text = String(value);
      version += 1;
      start = text.length;
      stop = text.length;
      changed.Fire(text);
    },
    Version: () => version,
    Focus() {
      focusCalls += 1;
    },
    Blur() {},
    Focused: () => false,
    SelectionUtf16: () => ({ start, stop }),
    SetSelectionUtf16(anchor, focus) {
      start = clamp(anchor);
      stop = clamp(focus);
      version += 1;
      return true;
    },
    Insert(value) {
      const insert = String(value);
      const next = text.slice(0, start) + insert + text.slice(stop);
      start += insert.length;
      stop = start;
      text = next;
      version += 1;
      changed.Fire(text);
    },
    focusCalls: () => focusCalls,
    Changed: changed,
    KeyPressed: keyPressed,
  };
}

const sessionsChanged = makeSignal();
const serversChanged = makeSignal();
const sessionEvents = makeSignal();
const disposing = makeSignal();

const state = {
  dialogs: new Map(),
  open: null,
  command: null,
  commands: [],
  slot: null,
  titlebar: null,
  titlebarAdds: 0,
  editors: [],
  tabsOpened: [],
  tabsFocused: [],
  events: [],
  sessions: [],
  sessionsListArgs: [],
  sessionEventArgs: null,
  probeMode: "ok",
  probeCalls: 0,
  hostOs: "Darwin",
  hexInstalled: true,
  helperWrites: [],
  writeResult: null,
  writeGate: null,
  searchCalls: 0,
  lastSearchArgs: null,
  searchBehavior: null,
  serverSessions: null,
  serverProjects: null,
  serverRequests: [],
  spawned: [],
  openCalls: [],
  tempDir: "/tmp/opencode-find-test",
};

let tabsOpenReturn = "tab-new";

function okOutput(hits, extra) {
  return {
    ok: true,
    code: 0,
    stdout: JSON.stringify({ hits, ...(extra || {}) }),
    stderr: "",
    error: undefined,
    timedOut: false,
  };
}

function probeStdout(node, version) {
  return `__FIND_HOME__=/Users/test\n__FIND_NODE__=${node}\n__FIND_NODE_VERSION__=${version}\n__FIND_OS__=${state.hostOs}\n__FIND_HEX__=${state.hexInstalled ? "1" : "0"}\n`;
}

function createSpawnedHandle(spec) {
  const output = makeSignal();
  const exited = makeSignal();
  const handle = {
    Id: state.spawned.length + 1,
    spec,
    writes: [],
    kills: 0,
    running: true,
    Output: output,
    Exited: exited,
    Running() {
      return handle.running;
    },
    Write(text, close) {
      handle.writes.push({ text, close: close === true });
      return true;
    },
    Kill() {
      handle.kills += 1;
      handle.running = false;
      exited.Fire({ code: null, error: undefined, timedOut: false, killed: true });
    },
    WaitAsync() {
      return Promise.resolve({ code: 0, timedOut: false, killed: false });
    },
    emit(stream, text) {
      output.Fire(stream, text);
    },
    emitEvent(event) {
      output.Fire("stdout", `${typeof event === "string" ? event : JSON.stringify(event)}\n`);
    },
    exit(exit) {
      handle.running = false;
      exited.Fire(exit || { code: 0, error: undefined, timedOut: false, killed: false });
    },
  };
  state.spawned.push(handle);
  return handle;
}

function runAsync(spec) {
  const args = spec.args || [];
  if (spec.program === "/bin/zsh" || spec.program === "/bin/sh") {
    state.probeCalls += 1;
    if (state.probeMode === "fail") {
      return Promise.resolve({ ok: false, code: 1, stdout: "", stderr: "shell failed", error: undefined, timedOut: false });
    }
    if (state.probeMode === "missing") {
      return Promise.resolve({ ok: true, code: 0, stdout: probeStdout("", ""), stderr: "", error: undefined, timedOut: false });
    }
    if (state.probeMode === "old") {
      return Promise.resolve({ ok: true, code: 0, stdout: probeStdout("/usr/bin/node", "v20.11.1"), stderr: "", error: undefined, timedOut: false });
    }
    return Promise.resolve({ ok: true, code: 0, stdout: probeStdout("/usr/bin/node", "v22.13.0"), stderr: "", error: undefined, timedOut: false });
  }
  if (spec.program === "node" && args[0] === "-v") {
    state.probeCalls += 1;
    if (state.probeMode === "missing" || state.probeMode === "fail") {
      return Promise.resolve({ ok: false, code: 1, stdout: "", stderr: "", error: undefined, timedOut: false });
    }
    return Promise.resolve({ ok: true, code: 0, stdout: "v22.13.0\n", stderr: "", error: undefined, timedOut: false });
  }
  if (spec.program === "/usr/bin/node" || spec.program === "node") {
    state.searchCalls += 1;
    state.lastSearchArgs = args;
    if (state.searchBehavior) {
      return typeof state.searchBehavior === "function" ? state.searchBehavior(spec) : Promise.resolve(state.searchBehavior);
    }
    return Promise.resolve(okOutput([]));
  }
  if (spec.program === "open") {
    state.openCalls.push(spec.args || []);
    return Promise.resolve({ ok: true, code: 0, stdout: "", stderr: "", error: undefined, timedOut: false });
  }
  return Promise.resolve({ ok: false, code: 1, stdout: "", stderr: `unexpected program ${spec.program}`, error: undefined, timedOut: false });
}

const ctx = {
  contract: "1.22",
  services: {
    Dialog: {
      Open(id) {
        state.open = id;
      },
      Close() {
        state.events.push("dialog-close");
        state.open = null;
      },
      IsOpen(id) {
        return state.open === id;
      },
    },
    Process: {
      RunAsync: runAsync,
      Spawn(spec) {
        return createSpawnedHandle(spec);
      },
    },
    Tabs: {
      Open(spec) {
        state.events.push("tabs-open");
        state.tabsOpened.push(spec);
        return tabsOpenReturn;
      },
      Focus(tab) {
        state.events.push("tabs-focus");
        state.tabsFocused.push(tab);
      },
    },
    Sessions: {
      List(options) {
        state.sessionsListArgs.push(options);
        return state.sessions.slice();
      },
      Changed: sessionsChanged,
    },
    Servers: { Changed: serversChanged },
    Server: {
      OnEvent(prefix, options) {
        state.sessionEventArgs = [prefix, options];
        return sessionEvents;
      },
      RequestAsync(method, path, body, options) {
        state.serverRequests.push({ method, path, body, options });
        const server = options && options.server ? options.server : "local";
        if (String(path).startsWith("/api/project")) {
          if (!state.serverProjects) {
            return Promise.resolve({ ok: false, status: 0, json: undefined, text: "", error: "not mocked" });
          }
          const rows = state.serverProjects
            .filter((row) => !row.server || row.server === server)
            .map(({ server: _server, ...row }) => row);
          return Promise.resolve({ ok: true, status: 200, json: rows, text: "" });
        }
        if (!state.serverSessions) {
          return Promise.resolve({ ok: false, status: 0, json: undefined, text: "", error: "not mocked" });
        }
        const rows = state.serverSessions.filter((row) => !row.server || row.server === server);
        return Promise.resolve({ ok: true, status: 200, json: { data: rows }, text: "" });
      },
    },
    App: {
      TempDir: () => state.tempDir,
      WriteDataFileAsync(rel, content, options) {
        state.helperWrites.push({ rel, content, options });
        if (state.writeResult) return Promise.resolve(state.writeResult);
        if (state.writeGate) return state.writeGate;
        return Promise.resolve({ ok: true });
      },
    },
    Store: {
      Memory(name, initial) {
        let value = initial;
        const changed = makeSignal();
        return {
          Get: () => value,
          Set(next) {
            if (value === next) return;
            value = next;
            changed.Fire(next);
          },
          Version: () => changed.Version(),
          Changed: changed,
        };
      },
    },
  },
  GetService(name) {
    if (name === "I18n") return i18n;
    return ctx.services[name] || null;
  },
  Disposing: disposing,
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
  AddSlot(spec) {
    state.slot = spec;
    return { Withdraw() {}, Refresh() {} };
  },
  AddTitlebarItem(spec) {
    state.titlebar = spec;
    state.titlebarAdds += 1;
    return { Withdraw() {}, Refresh() {} };
  },
};

const plugin = loadCjs(path.join(root, "gui", "init.js"), {
  "@opencode/plugin": { contract: "1.22", defineWindow: (setup) => ({ setup }) },
  "@opencode/ui": ui,
  "./find-helper-source.js": helperSource,
  "./dictation-helper-source.js": dictationHelperSource,
});
plugin.setup(ctx);

const view = { Memo: (key, version, build) => build(), Handler: (fn) => fn, reducedMotion: false, dark: true };

function render() {
  const spec = state.dialogs.get("search");
  assert.ok(spec, "search dialog registered");
  return spec.render(view, { data: undefined });
}

function walk(node, visit) {
  if (!node) return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  visit(node);
  (node.children || []).forEach((child) => walk(child, visit));
}

function findAll(node, type) {
  const out = [];
  walk(node, (n) => {
    if (n.type === type) out.push(n);
  });
  return out;
}

function findKey(node, key) {
  let found = null;
  walk(node, (n) => {
    if (n.props && n.props.key === key) found = n;
  });
  return found;
}

function editor() {
  return state.editors[0];
}

function field() {
  return findAll(render(), "field")[0];
}

function submit() {
  return field().props.onSubmit();
}

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 120; i += 1) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const NOW = Date.now();

function makeSession(overrides) {
  const base = {
    id: "s",
    serverId: "local",
    directory: "/Users/test/Projects/demo",
    title: "Session",
    busy: false,
    updated: NOW,
    created: NOW - 100000,
  };
  return { ...base, ...overrides };
}

function setFixtures() {
  state.sessions = [];
  const statusById = {
    "local-1": { status: "waiting-permission", busy: true },
    "local-2": { status: "busy", busy: true },
    "local-3": { status: "waiting-question", busy: true },
    "local-4": { status: "error", busy: false },
  };
  for (let i = 0; i < 12; i += 1) {
    const extra = statusById[`local-${i}`] || {};
    state.sessions.push(
      makeSession({
        id: `local-${i}`,
        serverId: "local",
        title: `Local ${i}`,
        directory: i % 2 ? "/Users/test/Work/Alpha" : "/Users/test/Projects/Beta",
        updated: NOW - (i + 1) * 60000,
        created: NOW - 500000 - i,
        busy: extra.busy === true,
        status: extra.status || "idle",
      }),
    );
  }
  for (let i = 0; i < 40; i += 1) {
    state.sessions.push(
      makeSession({
        id: `old-${i}`,
        serverId: "local",
        title: `Old ${i}`,
        directory: "/Users/test/Archive/Project",
        updated: NOW - 800000 - i * 60000,
        created: NOW - 900000 - i,
        status: "idle",
      }),
    );
  }
  state.sessions.push(
    makeSession({
      id: "subagent",
      serverId: "local",
      title: "Subagent child",
      parentId: "local-0",
      updated: NOW + 5000,
      status: "idle",
    }),
  );
  state.sessions.push(
    makeSession({
      id: "peer-1",
      serverId: "peer-key",
      title: "Peer session",
      directory: "/Users/test/Work/Peer",
      updated: NOW - 150000,
      created: NOW - 4000000,
      busy: true,
      status: "busy",
    }),
  );
  state.sessions.push(
    makeSession({
      id: "peer-2",
      serverId: "peer-key",
      title: "Peer newest",
      directory: "/Users/test/Work/Peer",
      updated: NOW - 10000,
      created: NOW - 20000,
      status: "idle",
    }),
  );
}

function optionLabels() {
  return findAll(render(), "option").map((o) => o.props.label);
}

function optionNode(label) {
  return findAll(render(), "option").find((o) => o.props.label === label);
}

function selectedIndex() {
  return findAll(render(), "option").findIndex((o) => o.props.selected);
}

function textOf(node, key) {
  const found = findKey(node, key);
  if (!found) return undefined;
  if (found.props && typeof found.props.content === "string") return found.props.content;
  const text = findAll(found, "text")[0];
  return text && text.props.content;
}

async function main() {
  setFixtures();

  // --- Entry points and shell ---
  assert.equal(state.dialogs.size, 1, "one dialog registered");
  const spec = state.dialogs.get("search");
  assert.equal(spec.title, "Поиск сессий");
  assert.equal(spec.size, "tall");
  assert.equal(typeof spec.onDismiss, "function");

  assert.equal(state.command.id, "search");
  assert.equal(state.command.title, "Поиск по содержанию");
  assert.equal(state.command.description, undefined, "no helper description line in the palette");
  assert.equal(state.command.bind, "mod+alt+f");
  assert.equal(state.command.featured, true);
  assert.equal(state.command.slash, undefined);
  assert.equal(typeof state.command.keywords, "string");
  assert.ok(state.command.keywords.includes("opencode-find"));
  assert.ok(state.command.keywords.includes("история сессий"));
  assert.ok(state.command.keywords.includes("поиск по содержанию"));
  assert.ok(state.command.keywords.includes("semantic search"));

  assert.equal(state.titlebarAdds, 0, "no titlebar icon/pill registered");
  assert.equal(state.titlebar, null);
  assert.deepEqual(state.sessionEventArgs, ["session.", { server: "*" }]);

  assert.ok(state.slot, "left sidebar slot registered");
  assert.equal(state.slot.id, "sidebar-search");
  assert.equal(state.slot.at, "sidebar.section");
  const slotTree = state.slot.render(view, { server: "local" });
  assert.equal(slotTree.type, "row");
  assert.equal(slotTree.props.role, "button");
  assert.equal(slotTree.props.label, "Поиск по содержанию");
  assert.equal(slotTree.props.w, "full");
  assert.equal(slotTree.props.h, 28);
  assert.equal(slotTree.props.mt, -7, "compensates the 10pt plugin-sidebar-sections gap down to the 3pt action gap");
  assert.equal(slotTree.props.px, 8);
  assert.equal(slotTree.props.gap, 8);
  assert.equal(slotTree.props.radius, 6);
  assert.equal(slotTree.props.hover, "surface-hover");
  assert.equal(findAll(slotTree, "icon")[0].props.name, "find");
  assert.equal(findAll(slotTree, "text")[0].props.content, "Поиск по содержанию");
  slotTree.props.onPress();
  assert.equal(state.open, "search", "sidebar item opens search dialog");

  state.command.run();
  assert.equal(state.open, "search", "command opens search dialog");
  assert.equal(editor().Text(), "", "editor cleared on open");
  let tree = render();
  const searchArea = findKey(tree, "search-area");
  assert.equal(searchArea.type, "col");
  assert.equal(searchArea.props.pt, 6);
  assert.equal(searchArea.props.px, 6);
  const header = findKey(tree, "header");
  assert.equal(header.props.h, 28);
  assert.equal(header.props.pl, 6);
  assert.equal(header.props.pr, 6);
  assert.equal(header.props.gap, 6);
  assert.equal(header.props.align, "center");
  const icon = findAll(tree, "icon")[0];
  assert.equal(icon.props.name, "magnifying-glass");
  assert.equal(icon.props.size, 16);
  const fieldNode = field();
  assert.equal(fieldNode.props.variant, "bare");
  assert.equal(fieldNode.props.label, "Поиск сессий");
  assert.equal(fieldNode.props.placeholder, "Поиск сессий");
  assert.deepEqual(fieldNode.props.keys, ["ArrowUp", "ArrowDown", "Escape"]);
  const divider = findKey(tree, "divider");
  assert.equal(divider.props.color, "border-weak");
  assert.equal(divider.props.mt, 6);
  assert.equal(divider.props.mb, 2);
  assert.ok(state.sessionsListArgs.some((o) => o.server === "*"), "Sessions.List uses all servers");

  // --- Recent list idle state ---
  assert.equal(findKey(tree, "state-recent").type, "col");
  assert.equal(textOf(tree, "recent-header"), "Недавние сессии");
  let recentOptions = findAll(tree, "option");
  assert.equal(recentOptions.length, 50, "recent list caps at 50");
  const recentListBox = findKey(tree, "recent-list");
  assert.equal(recentListBox.props.scrollY, true, "recent list scrolls vertically");
  assert.equal(recentListBox.props.maxH, 344, "recent list viewport stays 10 rows tall");
  assert.equal(recentListBox.props.minH, 0, "recent list can shrink inside the dialog");
  assert.equal(optionLabels()[0], "Peer newest", "newest updated first");
  assert.equal(optionLabels()[1], "Local 0");
  assert.ok(!optionLabels().includes("Subagent child"), "subagent child excluded");
  assert.ok(optionLabels().includes("Local 11"), "sessions past the old 10-row cap are visible");
  assert.ok(optionLabels().includes("Old 35"), "last row within the 50-session cap is present");
  assert.ok(!optionLabels().includes("Old 36"), "truncated to 50");
  const recentLastIndex = recentOptions.length - 1;
  assert.equal(selectedIndex(), 0, "first recent row selected");

  const row = recentOptions[0];
  assert.equal(row.props.direction, "row");
  assert.equal(row.props.h, 32);
  assert.equal(row.props.pl, 8);
  assert.equal(row.props.pr, 6);
  assert.equal(row.props.gap, 8);
  assert.equal(row.props.align, "center");
  const titleNode = row.children.find((c) => c.props && c.props.key === "title");
  assert.equal(titleNode.props.content, "Peer newest");
  const projectNode = row.children.find((c) => c.props && c.props.key === "project");
  assert.equal(projectNode.props.content, "Peer");
  const avatarNode = row.children.find((c) => c.props && c.props.key === "avatar");
  assert.equal(avatarNode.props.w, 16);
  const avatarTile = findKey(avatarNode, "avatar-tile");
  assert.ok(avatarTile, "letter avatar tile");
  assert.equal(avatarTile.props.fill, "#ffffff12", "neutral desktop tile, not a random accent color");
  assert.equal(avatarTile.props.radius, 4);
  assert.equal(avatarTile.props.borderWidth, 0.5);
  assert.equal(findKey(avatarTile, "avatar-initial").props.content, "P");
  assert.equal(findKey(avatarTile, "avatar-initial").props.color, "#ffffffcc");
  assert.equal(findKey(avatarTile, "avatar-initial").props.size, 11);
  assert.equal(findKey(avatarTile, "avatar-initial").props.weight, 560);

  const idleTime = row.children.find((c) => c.props && c.props.key === "time");
  assert.equal(idleTime.type, "text");
  assert.equal(idleTime.props.content, "Только что");

  const markOf = (label) => {
    const option = findAll(render(), "option").find((o) => o.props.label === label);
    assert.ok(option, `row ${label} present`);
    return option.children.find((c) => c.props && c.props.key === "time");
  };

  // Working sessions use the original 5x5 Soft Radar square dot grid instead of ui.loader.
  const busyIndex = optionLabels().indexOf("Local 2");
  assert.ok(busyIndex >= 0, "Local 2 present");
  const busyTime = markOf("Local 2");
  assert.equal(busyTime.type, "box");
  assert.equal(busyTime.props.role, "status");
  assert.equal(busyTime.props.label, "Выполняется");
  assert.ok(String(busyTime.props.help).includes("г."), "busy tooltip keeps full date");
  const radar = findKey(busyTime, "radar");
  assert.ok(radar, "radar grid rendered");
  assert.equal(radar.props.w, 14);
  assert.equal(radar.props.h, 14);
  assert.equal(radar.children.length, 25, "5x5 dot matrix");
  for (const dot of radar.children) {
    assert.equal(dot.type, "box");
    assert.equal(dot.props.w, 1.75);
    assert.equal(dot.props.h, 1.75);
    assert.equal(dot.props.radius, 0.42);
    assert.equal(dot.props.fill, "icon-weak");
    assert.ok(dot.props.opacity >= 0.2 && dot.props.opacity <= 1, "dot opacity in radar range");
    assert.ok(dot.props.pin && Number.isFinite(dot.props.pin.left) && Number.isFinite(dot.props.pin.top), "dot pinned in grid");
  }
  assert.equal(findKey(radar, "dot-2-2").props.opacity, 0.64, "centre dot steady");
  assert.equal(findAll(render(), "loader").length, 0, "no round ui.loader in recent list");

  // Waiting for permission/question is a yellow dot even while the session reports busy.
  for (const label of ["Local 1", "Local 3"]) {
    const waitingMark = markOf(label);
    assert.equal(waitingMark.type, "box");
    assert.equal(waitingMark.props.role, "status");
    assert.equal(waitingMark.props.label, "Ожидает действия");
    assert.equal(findKey(waitingMark, "radar"), null, `${label} is not a spinner`);
    const dot = waitingMark.children[0];
    assert.equal(dot.props.fill, "status-warning");
    assert.equal(dot.props.w, 7);
    assert.equal(dot.props.radius, 3.5);
  }

  // Failed session shows the red dot.
  const errorMark = markOf("Local 4");
  assert.equal(errorMark.props.label, "Ошибка");
  assert.equal(errorMark.children[0].props.fill, "status-danger");

  // Busy peer row is in top 50 and shows the radar too.
  const peerMark = markOf("Peer session");
  assert.equal(peerMark.type, "box");
  assert.equal(peerMark.props.label, "Выполняется");
  assert.equal(findKey(peerMark, "radar").children.length, 25);

  // Completed but unread session (server time.idle > time.viewed) gets the blue dot.
  state.serverSessions = [
    { server: "local", id: "local-5", time: { idle: NOW - 40000, viewed: NOW - 60000 } },
    { server: "local", id: "local-6", time: { idle: NOW - 40000, viewed: NOW - 30000 } },
  ];
  state.serverRequests.length = 0;
  state.command.run();
  await waitFor(() => {
    const mark = markOf("Local 5");
    return mark && mark.type === "box" && mark.children[0] && mark.children[0].props.fill === "accent";
  }, "unread blue dot");
  assert.ok(
    state.serverRequests.some(
      (r) => r.method === "GET" && String(r.path).startsWith("/api/session?") && r.options && r.options.server === "local",
    ),
    "server read-state fetched for recent server",
  );
  const unreadMark = markOf("Local 5");
  assert.equal(unreadMark.props.label, "Не просмотрена");
  assert.equal(unreadMark.children[0].props.fill, "accent");
  assert.equal(findKey(unreadMark, "radar"), null, "unread session is not a spinner");
  assert.equal(markOf("Local 6").type, "text", "viewed session shows relative time");
  state.serverSessions = null;

  // Project avatars follow the app's Desktop tiles: neutral monograms, chosen colours,
  // server-discovered project images, and project names from /api/project.
  state.serverProjects = [
    { server: "local", id: "proj-alpha", worktree: "/Users/test/Work/Alpha", name: "Альфа", icon: { color: "orange" } },
    { server: "local", id: "proj-beta", worktree: "/Users/test/Projects/Beta", name: "Бета", icon: {} },
    {
      server: "local",
      id: "proj-image",
      worktree: "/Users/test/Projects/ImageProj",
      name: "С картинкой",
      icon: { url: "data:image/png;base64,AAAA" },
    },
  ];
  state.sessions = state.sessions.map((s) =>
    s.id === "local-0" ? { ...s, directory: "/Users/test/Projects/ImageProj" } : s,
  );
  state.serverRequests.length = 0;
  state.command.run();
  await waitFor(() => {
    const tile = findKey(optionNode("Local 1"), "avatar-tile");
    return tile && tile.props.fill === "avatar-orange";
  }, "project avatars fetched");
  assert.ok(
    state.serverRequests.some(
      (r) => r.method === "GET" && r.path === "/api/project" && r.options && r.options.server === "local",
    ),
    "projects fetched for the server",
  );

  const alphaRow = optionNode("Local 1");
  const alphaTile = findKey(alphaRow, "avatar-tile");
  assert.equal(alphaTile.props.fill, "avatar-orange", "chosen project colour");
  assert.equal(findKey(alphaTile, "avatar-initial").props.content, "А", "uppercase project initial");
  assert.equal(findKey(alphaTile, "avatar-initial").props.color, "avatar-text");
  assert.equal(alphaRow.children.find((c) => c.props && c.props.key === "project").props.content, "Альфа");

  const betaRow = optionNode("Local 2");
  const betaTile = findKey(betaRow, "avatar-tile");
  assert.equal(betaTile.props.fill, "#ffffff12", "neutral tile when the project has no chosen colour");
  assert.equal(findKey(betaTile, "avatar-initial").props.content, "Б");
  assert.equal(findKey(betaTile, "avatar-initial").props.color, "#ffffffcc");

  const imageRow = optionNode("Local 0");
  const imageNode = findKey(imageRow, "avatar-image");
  assert.ok(imageNode, "project image avatar rendered");
  assert.equal(imageNode.props.src, "data:image/png;base64,AAAA");
  assert.equal(imageNode.props.w, 16);
  assert.equal(imageNode.props.h, 16);
  assert.equal(imageNode.props.radius, 4);
  assert.equal(imageNode.props.fit, "cover");
  assert.equal(findKey(imageNode, "avatar-initial").props.content, "С", "image has its letter fallback");

  const peerAvatarTile = findKey(optionNode("Peer newest"), "avatar-tile");
  assert.equal(peerAvatarTile.props.fill, "#ffffff12", "unknown project falls back to a neutral tile");
  state.serverProjects = null;

  // Clearing/arrow selection
  editor().KeyPressed.Fire("ArrowDown");
  assert.equal(selectedIndex(), 1);
  editor().KeyPressed.Fire("ArrowUp");
  assert.equal(selectedIndex(), 0);
  editor().KeyPressed.Fire("ArrowUp");
  assert.equal(selectedIndex(), recentLastIndex, "wraps to last");
  findAll(render(), "listbox")[0].props.onKey({ keyName: "ArrowDown" });
  assert.equal(selectedIndex(), 0, "listbox ArrowDown wraps to first");
  findAll(render(), "listbox")[0].props.onKey({ keyName: "ArrowUp" });
  assert.equal(selectedIndex(), recentLastIndex);
  findAll(render(), "listbox")[0].props.onKey({ keyName: "ArrowDown" });

  // Selection anchored across live reorder and removed selected
  editor().KeyPressed.Fire("ArrowDown");
  assert.equal(optionLabels()[selectedIndex()], "Local 0");
  state.sessions = state.sessions.map((s) => (s.id === "local-0" ? { ...s, updated: NOW - 1000 } : s));
  sessionsChanged.Fire();
  assert.equal(optionLabels()[selectedIndex()], "Local 0", "selection follows session across reorder");
  state.sessions = state.sessions.filter((s) => s.id !== "local-0");
  sessionsChanged.Fire();
  assert.equal(selectedIndex(), 0, "selection falls to first when selected leaves top 50");
  assert.equal(optionLabels()[0], "Peer newest");

  // Peer session event refresh
  state.sessions = state.sessions.map((s) => (s.id === "peer-1" ? { ...s, busy: false, status: "idle" } : s));
  sessionEvents.Fire({ type: "session.updated" });
  const refreshedPeer = findAll(render(), "option").find((o) => o.props.label === "Peer session");
  assert.ok(refreshedPeer);
  const refreshedTime = refreshedPeer.children.find((c) => c.props && c.props.key === "time");
  assert.equal(refreshedTime.type, "text", "peer idle returns relative time after event");

  // Click recent row opens peer session on its server
  state.events.length = 0;
  state.tabsOpened.length = 0;
  tabsOpenReturn = "tab-peer";
  findAll(render(), "option")[0].props.onPress();
  assert.equal(state.tabsOpened[0].server, "peer-key");
  assert.equal(state.tabsOpened[0].sessionId, "peer-2");
  assert.equal(state.tabsOpened[0].focus, true);
  assert.deepEqual(state.events, ["tabs-open", "dialog-close", "tabs-focus"]);
  assert.equal(state.open, null);

  // Open failure on stale peer row stays open with inline alert
  state.command.run();
  tabsOpenReturn = null;
  state.events.length = 0;
  findAll(render(), "option")[0].props.onPress();
  assert.equal(state.open, "search", "dialog stays open when tabs open fails");
  assert.equal(state.events.includes("dialog-close"), false);
  let alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert && alert.props.content.includes("Не удалось открыть вкладку"));
  tabsOpenReturn = "tab-new";

  // Zero-session state
  state.sessions = [];
  state.command.run();
  tree = render();
  assert.equal(textOf(tree, "recent-empty-text"), "Недавних сессий нет");
  assert.equal(findAll(tree, "option").length, 0);
  const listboxesZero = findAll(tree, "listbox");
  assert.equal(listboxesZero.length, 0);
  editor().KeyPressed.Fire("ArrowDown");
  assert.equal(findAll(render(), "option").length, 0);
  assert.ok(findAll(render(), "field").length === 1, "field remains focused/available");

  // Enter on empty field with no recent is inert
  submit();

  // --- Semantic search states and helper/runtime failures ---
  setFixtures();
  state.sessions.push(
    makeSession({ id: "old-title", serverId: "peer-key", title: "Release-Notes demo", updated: NOW - 9000000, busy: true }),
    makeSession({ id: "local-title", title: "Release Notes demo", updated: NOW - 2000000 }),
    makeSession({ id: "apostrophe", title: "O'Reilly Guide", updated: NOW - 3000000 }),
  );
  state.command.run();
  const beforeFilter = state.searchCalls;
  const beforeList = state.sessionsListArgs.length;
  assert.ok(!optionLabels().includes("Release-Notes demo"), "old match is outside recent sessions");
  editor().SetText("notes release");
  assert.equal(textOf(render(), "title-header"), "Совпадения по названию");
  assert.deepEqual(optionLabels(), ["Release Notes demo", "Release-Notes demo"]);
  assert.equal(selectedIndex(), -1);
  const titleList = findKey(render(), "title-list");
  assert.equal(titleList.props.scrollY, true);
  assert.equal(titleList.props.maxH, 344);
  assert.ok(findKey(optionNode("Release-Notes demo"), "radar"), "old working match renders radar");
  editor().KeyPressed.Fire("ArrowDown");
  assert.equal(selectedIndex(), 0);
  editor().KeyPressed.Fire("ArrowUp");
  assert.equal(selectedIndex(), 1, "title selection wraps");
  assert.equal(textOf(render(), "presubmit-hint"), "Enter — открыть сессию");
  tabsOpenReturn = null;
  editor().SetText("notes release\n");
  assert.equal(editor().Text(), "notes release");
  assert.equal(selectedIndex(), 1, "newline Enter preserves explicit selection");
  assert.match(findAll(render(), "text").find((node) => node.props.role === "alert").props.content, /открыть вкладку/);
  assert.equal(state.tabsOpened.at(-1).server, "peer-key");
  tabsOpenReturn = "tab-new";
  submit();
  assert.equal(state.tabsOpened.at(-1).sessionId, "old-title");
  assert.equal(state.open, null);
  assert.equal(state.searchCalls, beforeFilter, "typing and opening title rows do not spawn helper");
  assert.equal(state.sessionsListArgs.length, beforeList, "typing uses the existing session snapshot");

  state.command.run();
  editor().SetText("notes release");
  optionNode("Release-Notes demo").props.onPress();
  assert.equal(state.tabsOpened.at(-1).server, "peer-key");
  assert.equal(state.tabsOpened.at(-1).sessionId, "old-title");
  assert.equal(state.searchCalls, beforeFilter, "clicking an old peer title does not spawn helper");

  const unreadTime = { idle: NOW - 40000, viewed: NOW - 60000 };
  state.sessions.push(
    makeSession({ id: "older-mark", serverId: "peer-key", title: "Older metadata", updated: NOW - 10000000 }),
    makeSession({ id: "covered-mark", serverId: "peer-key", title: "Covered metadata" }),
  );
  state.serverSessions = [{ server: "peer-key", id: "covered-mark", time: unreadTime }];
  sessionEvents.Fire({ type: "session.updated", server: "peer-key", data: { id: "older-mark", time: unreadTime } });
  state.command.run();
  editor().SetText("metadata");
  await waitFor(() => markOf("Covered metadata").props.label === "Не просмотрена", "queried unread mark");
  assert.equal(markOf("Older metadata").props.label, "Не просмотрена", "capped response preserves an event-derived badge");
  state.serverSessions = null;

  state.command.run();
  for (const query of ['"Release Notes"', "'Release Notes'", "«Release Notes»", "“Release Notes”", "‘Release Notes’", '"Release Notes" demo']) {
    editor().SetText(query);
    assert.deepEqual(optionLabels(), ["Release Notes demo", "Release-Notes demo"], query);
  }
  editor().SetText('"Release Notes" missing');
  assert.deepEqual(optionLabels(), []);
  editor().SetText("O'Reilly");
  assert.deepEqual(optionLabels(), ["O'Reilly Guide"]);
  editor().SetText('"O Reilly');
  assert.deepEqual(optionLabels(), ["O'Reilly Guide"]);
  for (const query of ["Subagent", "Project", "..."]) {
    editor().SetText(query);
    assert.deepEqual(optionLabels(), [], query);
  }
  const beforeBulk = state.sessions.length;
  for (let i = 0; i < 55; i += 1) {
    state.sessions.push(makeSession({ id: `bulk-${i}`, title: `Bulk ${i}`, updated: NOW - i * 60000 }));
  }
  sessionsChanged.Fire();
  editor().SetText("bulk");
  assert.deepEqual(optionLabels(), Array.from({ length: 50 }, (_, i) => `Bulk ${i}`));
  state.sessions.length = beforeBulk;
  sessionsChanged.Fire();

  // Helper write failure surfaces inline and does not spawn
  state.writeResult = { ok: false, error: "quota" };
  const searchesBefore = state.searchCalls;
  editor().SetText("q-write");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert"), "helper write error");
  alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert.props.content.includes("helper"));
  assert.ok(alert.props.content.includes("quota"));
  assert.equal(state.searchCalls, searchesBefore, "write failure does not spawn");
  state.writeResult = null;
  state.helperWrites.length = 0;

  // Missing Node
  state.probeMode = "missing";
  editor().SetText("q-missing-node");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert" && t.props.content.includes("Node.js")), "node missing error");
  alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert.props.content.includes("22.13"));
  assert.equal(state.helperWrites.length, 1, "helper written before runtime probe");
  const firstWrite = state.helperWrites[0];
  assert.equal(firstWrite.rel, "find.mjs");
  assert.equal(firstWrite.content, helperSource);
  assert.deepEqual(firstWrite.options, { temp: true });

  // Old Node
  state.probeMode = "old";
  editor().SetText("q-old-node");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert" && t.props.content.includes("22.13")), "node old error");
  alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert.props.content.includes("v20.11.1"));

  // Successful probe + cached helper + results
  state.probeMode = "ok";
  // The button confirms even with a row selected; empty results keep the title list.
  state.searchBehavior = okOutput([], { notice: "Ollama недоступна" });
  editor().SetText("«Release Notes» demo");
  editor().KeyPressed.Fire("ArrowUp");
  const focusBeforeSearch = editor().focusCalls();
  findKey(render(), "search-action").props.onPress();
  assert.ok(editor().focusCalls() > focusBeforeSearch);
  assert.equal(textOf(render(), "search-loading"), "Ищу по фразе и содержанию…");
  assert.equal(findKey(render(), "search-action"), null);
  assert.equal(findAll(render(), "option").length, 0, "title matches hidden while loading");
  assert.equal(findKey(render(), "state-loading").props.center, true);
  const openedBeforeLoadingKeys = state.tabsOpened.length;
  editor().KeyPressed.Fire("ArrowDown");
  submit();
  assert.equal(state.tabsOpened.length, openedBeforeLoadingKeys, "Enter cannot open a hidden title during loading");
  assert.equal(state.open, "search", "dialog remains open during loading");
  await waitFor(() => Boolean(findKey(render(), "search-notice")), "title matches retained after empty search");
  assert.deepEqual(optionLabels(), ["Release Notes demo", "Release-Notes demo"]);
  assert.equal(selectedIndex(), 1, "arrow keys do not change the hidden title selection during loading");
  assert.equal(textOf(render(), "search-notice"), "По фразе и содержанию ничего не найдено — показаны совпадения по названию");
  assert.equal(textOf(render(), "helper-notice"), "Ollama недоступна");
  assert.equal(state.lastSearchArgs.at(-1), "«Release Notes» demo");
  state.searchBehavior = { ok: false, stdout: "", stderr: "search failed" };
  findKey(render(), "search-action").props.onPress();
  await waitFor(() => findAll(render(), "text").some((node) => node.props.role === "alert"), "retry error");
  assert.deepEqual(optionLabels(), ["Release Notes demo", "Release-Notes demo"]);
  assert.equal(findKey(render(), "search-action").props.focusable, true);
  sessionsChanged.Fire();
  assert.equal(selectedIndex(), 1, "refresh retains title selection by key");
  setFixtures();
  sessionsChanged.Fire();
  assert.equal(selectedIndex(), -1, "removed title match clears selection");

  const FIXTURE_HITS = [
    { sessionId: "h1", sessionTitle: "Темы Telegram", timeCreated: NOW - 30000, directory: "/Users/test/Work/demo_robot", score: 9 },
    { sessionId: "h2", sessionTitle: "GUI-плагин поиска", timeCreated: NOW - 5 * 60000, directory: "/Users/test/Projects/demo", score: 8 },
    { sessionId: "h3", sessionTitle: "", timeCreated: NOW - 3 * 3600000, directory: "/Users/test/Work/Обучение", score: 7 },
    { sessionId: "h4", sessionTitle: "Old session", timeCreated: NOW - 2 * 24 * 3600000, directory: "/tmp", score: 3 },
    { sessionId: "h5", sessionTitle: "Very old", timeCreated: Date.UTC(2023, 0, 15, 10, 30), directory: "/Users/test/Archive/old", score: 1 },
  ];

  // Title filtering and confirmation before Enter
  editor().SetText("q-results");
  tree = render();
  assert.equal(findAll(tree, "listbox").length, 0, "no listbox for unsubmitted hint");
  const hint = findAll(tree, "text").find((t) => t.props.key === "presubmit-hint");
  assert.ok(hint, "pre-submit hint shown");
  assert.equal(hint.props.content, "Enter — искать по содержанию");
  assert.equal(textOf(tree, "title-empty-text"), "По названию ничего не найдено");
  assert.equal(findKey(tree, "search-action").props.label, "Искать по содержанию");
  assert.equal(hint.props.role, "status");

  state.searchBehavior = okOutput(FIXTURE_HITS);
  submit();
  tree = render();
  const loadingSpinner = findKey(tree, "loading-spinner");
  assert.ok(loadingSpinner, "loading radar spinner immediately shown");
  assert.equal(findKey(tree, "search-action"), null, "search action hidden while loading");
  assert.equal(findKey(tree, "state-loading").props.h, 160, "loading preserves empty title-filter height");
  assert.equal(findKey(loadingSpinner, "radar").children.length, 25, "loading spinner is the 5x5 radar");
  assert.equal(findAll(tree, "loader").length, 0, "loading uses square radar, not round loader");
  await waitFor(() => findAll(render(), "listbox").length === 1, "results after loading");
  assert.equal(state.helperWrites.length, 1, "helper written once and reused");
  assert.equal(state.lastSearchArgs[0], "/tmp/opencode-find-test/find.mjs");
  assert.equal(state.lastSearchArgs[1], "--json");
  assert.equal(state.lastSearchArgs[2], "-n");
  assert.equal(state.lastSearchArgs[3], "10");
  assert.equal(state.lastSearchArgs[4], "--sync");
  assert.equal(state.lastSearchArgs[5], "q-results");
  assert.equal(state.lastSearchArgs.length, 6, "query is one argv entry");

  // Results rows/metadata
  recentOptions = findAll(render(), "option");
  assert.equal(recentOptions.length, 5);
  const resListbox = findAll(render(), "listbox")[0];
  assert.equal(resListbox.props.label, "Результаты по содержанию");
  assert.equal(resListbox.props.scrollY, true);
  assert.equal(resListbox.props.px, 6);
  assert.equal(resListbox.props.pb, 6);
  assert.equal(resListbox.props.gap, 2);
  assert.equal(resListbox.props.shrink, true);
  assert.equal(recentOptions[0].props.direction, "row");
  assert.equal(recentOptions[0].props.h, 32);
  assert.equal(recentOptions[0].props.selected, true);
  assert.equal(recentOptions[2].props.label, "(без названия)");
  const firstChildren = recentOptions[0].children;
  assert.equal(firstChildren.find((c) => c.props && c.props.key === "title").props.content, "Темы Telegram");
  assert.equal(firstChildren.find((c) => c.props && c.props.key === "project").props.content, "demo_robot");
  const timeNode = firstChildren.find((c) => c.props && c.props.key === "time");
  assert.equal(timeNode.props.content, "Только что");
  assert.ok(String(timeNode.props.help).includes("г."));
  const oldTime = recentOptions[4].children.find((c) => c.props && c.props.key === "time");
  assert.ok(String(oldTime.props.content).includes("2023 г."));

  // Helper reused on second search
  const writesAfterFirst = state.helperWrites.length;
  state.searchBehavior = okOutput([FIXTURE_HITS[0]]);
  editor().SetText("q-second");
  submit();
  await waitFor(() => optionLabels().length === 1, "second results");
  assert.equal(state.helperWrites.length, writesAfterFirst, "helper not rewritten");

  // Editing discards confirmed results, even when restoring the original text.
  editor().SetText("q-second-edited");
  assert.equal(selectedIndex(), -1, "edited query clears highlight");
  editor().SetText("q-second");
  assert.equal(selectedIndex(), -1, "matching query does not restore highlight");
  assert.equal(optionLabels().length, 0, "results do not stay visible while editing");
  submit();
  await waitFor(() => Boolean(findKey(render(), "results")), "results retrieved again");

  // Enter unchanged opens hit; Enter after edit starts new search
  editor().KeyPressed.Fire("ArrowDown"); // no-op single row wraps to 0
  state.tabsOpened.length = 0;
  state.events.length = 0;
  tabsOpenReturn = "tab-hit";
  editor().SetText("q-second\n");
  assert.equal(state.tabsOpened[0].sessionId, "h1");
  assert.equal(state.tabsOpened[0].server, "local");
  assert.equal(state.open, null);

  // Editing during loading invalidates stale responses and prevents duplicate submits.
  state.command.run();
  let resolveStale;
  state.searchBehavior = () => new Promise((resolve) => { resolveStale = resolve; });
  editor().SetText("q-stale");
  submit();
  await waitFor(() => Boolean(findKey(render(), "loading-spinner")) && typeof resolveStale === "function", "loading before clear");
  const pendingSearchCalls = state.searchCalls;
  submit();
  editor().SetText("q-new");
  assert.equal(textOf(render(), "title-empty-text"), "По названию ничего не найдено");
  resolveStale(okOutput([FIXTURE_HITS[0]]));
  await wait(30);
  assert.equal(state.searchCalls, pendingSearchCalls, "duplicate confirmation did not spawn");
  assert.deepEqual(optionLabels(), [], "stale reply cannot replace title filter");
  resolveStale = undefined;
  submit();
  await waitFor(() => typeof resolveStale === "function", "second request pending before clear");
  editor().SetText("");
  assert.equal(textOf(render(), "recent-header"), "Недавние сессии", "clear restores recents before the helper finishes");
  resolveStale(okOutput([FIXTURE_HITS[0]]));
  await wait(30);
  tree = render();
  assert.equal(textOf(tree, "recent-header"), "Недавние сессии", "stale loading result ignored after clear");
  assert.equal(findAll(tree, "option").some((o) => o.props.label === "Темы Telegram"), false);
  editor().SetText("q-new");
  assert.ok(findAll(render(), "text").some((t) => t.props.key === "presubmit-hint"), "fresh typed query is pre-submit, not stale results");

  // Structured helper errors, timeout, invalid JSON, shape
  state.searchBehavior = {
    ok: false,
    code: 1,
    stdout: JSON.stringify({ ok: false, error: { code: "runtime", message: "Не найден пакет opencode-recall.", hint: "opencode plugin add @josxa/opencode-recall" } }),
    stderr: "",
    error: undefined,
    timedOut: false,
  };
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert"), "structured runtime error");
  alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert.props.content.includes("opencode plugin add @josxa/opencode-recall"));

  state.searchBehavior = { ok: false, code: 1, stdout: "", stderr: "boom", error: undefined, timedOut: true };
  editor().SetText("q-timeout");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert" && t.props.content.includes("180")), "timeout error");
  alert = findAll(render(), "text").find((t) => t.props.role === "alert");
  assert.ok(alert.props.content.includes("180"));

  state.searchBehavior = { ok: true, code: 0, stdout: "not json", stderr: "", error: undefined, timedOut: false };
  editor().SetText("q-json");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert" && t.props.content.includes("не JSON")), "json parse error");

  state.searchBehavior = { ok: true, code: 0, stdout: JSON.stringify({ hits: [{ sessionId: "x" }] }), stderr: "", error: undefined, timedOut: false };
  editor().SetText("q-shape");
  submit();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.role === "alert" && t.props.content.includes("ожидаемой форме")), "shape error");

  // Leading hyphen error is synchronous and never spawns
  const callsBeforeHyphen = state.searchCalls;
  editor().SetText("-bad");
  submit();
  tree = render();
  alert = findAll(tree, "text").find((t) => t.props.role === "alert");
  assert.ok(alert && alert.props.content.includes("дефис"));
  assert.equal(state.searchCalls, callsBeforeHyphen, "hyphen does not spawn helper");

  // Empty/no-results and notice handling
  state.searchBehavior = okOutput([]);
  editor().SetText("q-empty");
  submit();
  await waitFor(() => Boolean(findKey(render(), "search-notice")), "no results message");
  const noResultText = findKey(render(), "search-notice");
  assert.equal(noResultText.props.content, "По содержанию ничего не найдено");
  assert.equal(noResultText.props.role, "status");

  state.searchBehavior = okOutput([], { notice: "Ollama недоступна" });
  findKey(render(), "search-action").props.onPress();
  await waitFor(() => findAll(render(), "text").some((t) => t.props.content === "Ollama недоступна"), "notice message");

  state.searchBehavior = okOutput([FIXTURE_HITS[0]], { notice: "частично" });
  editor().SetText("q-hits-notice");
  submit();
  await waitFor(() => findAll(render(), "option").some((o) => o.props.label === "Темы Telegram"), "hits with notice");
  assert.ok(!findAll(render(), "text").some((t) => String(t.props.content).includes("частично")), "hits ignore notice");

  // Quoted queries pass verbatim as one argv entry; effective-empty quote queries behave like an empty field.
  state.command.run();
  state.searchBehavior = okOutput([FIXTURE_HITS[0]]);
  const callsBeforeQuoted = state.searchCalls;
  editor().SetText('"Release Notes" дайджест');
  submit();
  await waitFor(() => state.searchCalls === callsBeforeQuoted + 1 && findAll(render(), "option").length === 1, "quoted query search");
  assert.equal(state.lastSearchArgs.length, 6, "quoted query is one argv entry");
  assert.equal(state.lastSearchArgs[5], '"Release Notes" дайджест', "quotes reach the helper unchanged");

  state.command.run();
  const callsBeforeUnclosed = state.searchCalls;
  editor().SetText('"Release Notes');
  submit();
  await waitFor(() => state.searchCalls === callsBeforeUnclosed + 1 && findAll(render(), "option").length === 1, "unclosed quote search");
  assert.equal(state.lastSearchArgs[5], '"Release Notes', "unclosed quote still goes to semantic search");

  for (const emptyQuote of ['""', '"..."', "‘’"]) {
    state.command.run();
    const callsBeforeEmptyQuote = state.searchCalls;
    const tabsBeforeEmptyQuote = state.tabsOpened.length;
    editor().SetText(emptyQuote);
    submit();
    assert.equal(state.searchCalls, callsBeforeEmptyQuote, `effective-empty query ${emptyQuote} does not spawn helper`);
    assert.equal(state.tabsOpened.length, tabsBeforeEmptyQuote + 1, `effective-empty query ${emptyQuote} opens active recent`);
    assert.equal(state.open, null, `effective-empty query ${emptyQuote} follows empty-field path`);
  }

  // Reopen / dismiss reset and Escape
  state.command.run();
  assert.equal(editor().Text(), "");
  assert.ok(findKey(render(), "state-recent"));
  editor().SetText("q-random");
  assert.ok(findAll(render(), "text").some((t) => t.props.key === "presubmit-hint"));
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, null, "Escape closes dialog");
  state.command.run();
  assert.equal(editor().Text(), "");

  // onDismiss reset behavior
  spec.onDismiss();
  assert.equal(editor().Text(), "");
  assert.ok(findKey(render(), "state-recent"));

  // --- Voice dictation: availability, lifecycle, input ownership, failures, shortcut ---
  const dictateCommand = state.commands.find((c) => c.id === "dictate");
  assert.ok(dictateCommand, "hidden dictate command registered");

  async function openWithMic(options = {}) {
    state.probeMode = options.probeMode || "ok";
    state.hostOs = options.hostOs || "Darwin";
    state.hexInstalled = options.hexInstalled !== undefined ? options.hexInstalled : true;
    state.command.run();
    await waitFor(() => {
      const node = findKey(render(), "mic-button");
      return node && node.props.label === "Голосовой ввод";
    }, "microphone visible");
  }

  async function beginStarting() {
    const before = state.spawned.length;
    findKey(render(), "mic-button").props.onPress();
    await waitFor(() => state.spawned.length === before + 1, "dictation helper spawned");
    return state.spawned[state.spawned.length - 1];
  }

  async function beginListening() {
    const handle = await beginStarting();
    handle.emitEvent({ type: "ready" });
    assert.equal(findKey(render(), "mic-button").props.label, "Остановить запись");
    return handle;
  }

  // Availability detection: Linux and absent Hex hide the microphone without a placeholder.
  state.probeMode = "ok";
  state.hostOs = "Linux";
  state.hexInstalled = true;
  state.command.run();
  await wait(30);
  assert.equal(findKey(render(), "mic-button"), null, "Linux hides the microphone");
  assert.equal(findKey(render(), "header").children.length, 2, "no placeholder on Linux");

  state.hostOs = "Darwin";
  state.hexInstalled = false;
  state.command.run();
  await wait(30);
  assert.equal(findKey(render(), "mic-button"), null, "missing Hex hides the microphone");
  assert.equal(findKey(render(), "header").children.length, 2, "no placeholder without Hex");

  state.hostOs = "Darwin";
  state.hexInstalled = true;
  const availabilityDelay = taskStub.delay;
  taskStub.delay = (seconds, cb, ...args) => availabilityDelay(seconds === 2 ? 0.02 : seconds, cb, ...args);
  await openWithMic();
  let mic = findKey(render(), "mic-button");
  assert.equal(mic.type, "iconButton");
  assert.equal(mic.props.icon, "mic");
  assert.equal(mic.props.label, "Голосовой ввод");
  assert.equal(mic.props.help, "Голосовой ввод");
  assert.equal(mic.props.keybind, "opencode-find.dictate");
  assert.equal(mic.props.color, "icon-weak");
  assert.equal(mic.props.w, 28);
  assert.equal(mic.props.h, 28);

  // Follow Hex presence like the composer: the mic hides while Hex is not running and returns when it runs.
  state.hexInstalled = false;
  await waitFor(() => !findKey(render(), "mic-button"), "stopped Hex hides the microphone");
  state.hexInstalled = true;
  await waitFor(() => Boolean(findKey(render(), "mic-button")), "running Hex shows the microphone");
  taskStub.delay = availabilityDelay;

  // Start -> listening -> finishing -> result insertion with normalized whitespace and selection replacement.
  editor().SetText("старые слова");
  editor().SetSelectionUtf16(7, 12);
  const helperWritesBefore = state.helperWrites.length;
  const spawnedBefore = state.spawned.length;
  const focusBefore = editor().focusCalls();
  findKey(render(), "mic-button").props.onPress();
  let starting = findKey(render(), "mic-button");
  assert.equal(starting.type, "box");
  assert.equal(starting.props.label, "Запуск Hex");
  assert.equal(starting.props.role, "button");
  assert.equal(starting.props.w, 28);
  assert.equal(starting.props.h, 28);
  assert.ok(findKey(starting, "radar"), "launch busy state uses the radar spinner");
  assert.equal(findKey(starting, "stop-glyph"), null, "launch state does not show stop glyph");
  await waitFor(() => state.spawned.length === spawnedBefore + 1, "helper spawned");
  const helper = state.spawned[state.spawned.length - 1];
  assert.equal(helper.spec.program, "/usr/bin/node");
  assert.deepEqual(helper.spec.args, ["/tmp/opencode-find-test/dictation.mjs"]);
  assert.equal(helper.spec.keepStdin, true);
  assert.equal("timeout" in helper.spec, false, "no host process timeout for long recordings");
  const dictWrite = state.helperWrites.slice(helperWritesBefore).find((w) => w.rel === "dictation.mjs");
  assert.ok(dictWrite, "dictation helper written to temp dir");
  assert.equal(dictWrite.content, dictationHelperSource);
  assert.deepEqual(dictWrite.options, { temp: true });
  helper.emit("stderr", "diagnostic only\n");
  helper.emit("stdout", JSON.stringify({ type: "ready" }) + "\n");
  let listening = findKey(render(), "mic-button");
  assert.equal(listening.type, "box");
  assert.equal(listening.props.label, "Остановить запись");
  assert.equal(listening.props.fill, "surface-2");
  const stopGlyph = findKey(listening, "stop-glyph");
  assert.equal(stopGlyph.props.w, 10);
  assert.equal(stopGlyph.props.h, 10);
  assert.equal(stopGlyph.props.radius, 2);
  assert.equal(stopGlyph.props.fill, "text-base");
  // User edits while recording are preserved; the selection current at delivery is replaced.
  editor().SetText("черновик вопроса");
  editor().SetSelectionUtf16(9, 16);
  const searchBeforeDictation = state.searchCalls;
  const buttonDuringDictation = findKey(render(), "search-action");
  assert.equal(buttonDuringDictation.props.focusable, false);
  assert.equal(buttonDuringDictation.props.onPress, undefined);
  assert.equal(textOf(render(), "presubmit-hint"), "Enter — управление диктовкой");
  listening.props.onPress();
  assert.equal(helper.writes[helper.writes.length - 1].text, '{"cmd":"stop"}\n');
  let finishing = findKey(render(), "mic-button");
  assert.equal(finishing.props.label, "Распознавание…");
  assert.ok(findKey(finishing, "radar"), "finishing spinner shown");
  assert.equal(finishing.props.onPress, undefined, "finishing control ignores input");
  helper.emitEvent({ type: "result", text: "  план\n\nпроекта  " });
  assert.equal(editor().Text(), "черновик план проекта");
  assert.ok(editor().focusCalls() > focusBefore, "focus restored after insertion");
  assert.equal(state.searchCalls, searchBeforeDictation, "result does not submit a search");
  assert.ok(findKey(render(), "presubmit-hint"), "inserted transcript is pre-submit field text");
  const idle = findKey(render(), "mic-button");
  assert.equal(idle.type, "iconButton");
  assert.equal(idle.props.label, "Голосовой ввод");
  helper.exit({ code: 0 });
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод", "normal exit after result is inert");

  // Enter matrix: recording stops, starting cancels, finishing ignores.
  await openWithMic();
  editor().SetText("запрос");
  const enterHelper = await beginListening();
  const searchesBeforeEnter = state.searchCalls;
  field().props.onSubmit();
  assert.equal(enterHelper.writes[enterHelper.writes.length - 1].text, '{"cmd":"stop"}\n');
  assert.equal(findKey(render(), "mic-button").props.label, "Распознавание…");
  assert.equal(state.searchCalls, searchesBeforeEnter, "Enter during recording does not search");
  enterHelper.emitEvent({ type: "result", text: "добавка" });
  assert.equal(editor().Text(), "запросдобавка");

  await openWithMic();
  editor().SetText("исходный");
  const cancelStart = await beginStarting();
  assert.equal(findKey(render(), "mic-button").props.label, "Запуск Hex");
  field().props.onSubmit();
  assert.equal(cancelStart.writes[cancelStart.writes.length - 1].text, '{"cmd":"cancel"}\n');
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");
  assert.equal(findKey(render(), "mic-button").props.color, "icon-weak");
  assert.equal(findKey(render(), "dictation-notice"), null);
  cancelStart.emitEvent({ type: "ready" });
  cancelStart.emitEvent({ type: "result", text: "поздно" });
  assert.equal(editor().Text(), "исходный", "late events after launch cancel are ignored");

  await openWithMic();
  editor().SetText("запрос");
  const newlineHelper = await beginListening();
  editor().SetText("запрос\n");
  assert.equal(editor().Text(), "запрос", "newline Enter is removed from the field");
  assert.equal(newlineHelper.writes[newlineHelper.writes.length - 1].text, '{"cmd":"stop"}\n');
  assert.equal(findKey(render(), "mic-button").props.label, "Распознавание…");
  newlineHelper.emitEvent({ type: "result", text: "хвост" });
  assert.equal(editor().Text(), "запросхвост", "caret remains at the end after newline Enter during dictation");

  await openWithMic();
  editor().SetText("исходный");
  const finishingEnter = await beginListening();
  findKey(render(), "mic-button").props.onPress();
  editor().SetText("правка пока распознаёт ");
  const searchesBeforeFinishingEnter = state.searchCalls;
  const tabsBeforeFinishingEnter = state.tabsOpened.length;
  submit();
  assert.equal(state.searchCalls, searchesBeforeFinishingEnter, "Enter while transcribing does not search");
  assert.equal(state.tabsOpened.length, tabsBeforeFinishingEnter, "Enter while transcribing opens nothing");
  assert.equal(state.open, "search");
  assert.equal(findKey(render(), "mic-button").props.label, "Распознавание…");
  finishingEnter.emitEvent({ type: "result", text: "итог" });
  assert.equal(editor().Text(), "правка пока распознаёт итог");

  // Esc routing across KeyPressed, list handlers, dismiss/close, session open, re-entry, and disposal.
  await openWithMic();
  editor().SetText("не менять");
  const keyEsc = await beginStarting();
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, "search", "Esc during launch keeps the dialog open");
  assert.equal(keyEsc.writes[keyEsc.writes.length - 1].text, '{"cmd":"cancel"}\n');
  assert.equal(editor().Text(), "не менять");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");

  await openWithMic();
  const listEsc = await beginListening();
  findAll(render(), "listbox")[0].props.onKey({ key: "Escape" });
  assert.equal(state.open, "search", "list Escape during dictation keeps dialog open");
  assert.equal(listEsc.writes[listEsc.writes.length - 1].text, '{"cmd":"cancel"}\n');

  await openWithMic();
  const failEsc = await beginListening();
  failEsc.emitEvent({
    type: "error",
    code: "connection",
    message: "Связь с Hex потеряна. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  });
  assert.equal(findKey(render(), "dictation-notice").props.role, "alert");
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, "search", "first Esc dismisses the notice");
  assert.equal(findKey(render(), "dictation-notice"), null);
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger", "error color remains after notice dismissal");
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, null, "next Esc closes the dialog from a hidden error");
  assert.equal(findKey(render(), "mic-button"), null, "dialog closed hides the microphone");

  await openWithMic();
  const dismissedHelper = await beginListening();
  spec.onDismiss();
  assert.equal(dismissedHelper.writes[dismissedHelper.writes.length - 1].text, '{"cmd":"cancel"}\n');
  await openWithMic();
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");

  const oldSessionHelper = await beginListening();
  const tabsBeforeSession = state.tabsOpened.length;
  findAll(render(), "option")[0].props.onPress();
  assert.equal(state.tabsOpened.length, tabsBeforeSession + 1);
  assert.equal(oldSessionHelper.writes[oldSessionHelper.writes.length - 1].text, '{"cmd":"cancel"}\n');
  assert.equal(state.open, null);

  await openWithMic();
  const reentryHelper = await beginListening();
  state.command.run();
  assert.equal(reentryHelper.writes[reentryHelper.writes.length - 1].text, '{"cmd":"cancel"}\n');
  assert.equal(editor().Text(), "", "re-opened dialog starts from idle");
  await waitFor(() => !!findKey(render(), "mic-button"), "microphone after re-entry");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");
  reentryHelper.emitEvent({ type: "result", text: "старый ответ" });
  assert.equal(editor().Text(), "", "stale result ignored after re-entry");

  await openWithMic();
  const disposeHelper = await beginListening();
  disposing.Fire();
  assert.equal(disposeHelper.writes[disposeHelper.writes.length - 1].text, '{"cmd":"cancel"}\n');
  state.open = null;

  // Failures, actions, dismiss control, focus restoration, and runtime notice.
  await openWithMic();
  const actionHelper = await beginListening();
  actionHelper.emitEvent({
    type: "error",
    code: "connection",
    message: "Связь с Hex потеряна. Откройте Hex и повторите попытку.",
    action: "open-hex",
    transient: false,
  });
  let notice = findKey(render(), "dictation-notice");
  assert.ok(notice, "persistent notice rendered");
  assert.equal(notice.props.role, "alert");
  assert.ok(textOf(render(), "recent-header") === "Недавние сессии", "recent content remains behind notice");
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger");
  const actionButton = findKey(notice, "dictation-notice-action");
  assert.equal(actionButton.props.role, "button");
  assert.equal(actionButton.props.label, "Открыть Hex");
  assert.equal(actionButton.props.focusable, true);
  const dismissButton = findKey(notice, "dictation-notice-dismiss");
  assert.equal(dismissButton.props.role, "button");
  assert.equal(dismissButton.props.label, "Скрыть уведомление");
  assert.equal(dismissButton.props.focusable, true);
  const focusBeforeAction = editor().focusCalls();
  actionButton.props.onPress();
  assert.ok(state.openCalls.some((args) => args[0] === "-a" && args[1] === "Hex"), "Open Hex action opens the app");
  assert.equal(findKey(render(), "dictation-notice"), null, "action hides the notice");
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger", "error color remains until retry");
  assert.ok(editor().focusCalls() > focusBeforeAction, "focus returns to the field after action");
  const retryBefore = state.spawned.length;
  findKey(render(), "mic-button").props.onPress();
  assert.equal(findKey(render(), "mic-button").props.label, "Запуск Hex");
  assert.equal(findKey(render(), "mic-button").props.color, undefined, "new attempt clears error color");
  await waitFor(() => state.spawned.length === retryBefore + 1, "retry helper spawned");
  const retryHelper = state.spawned[state.spawned.length - 1];
  retryHelper.emitEvent({ type: "ready" });
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, "search");

  await openWithMic();
  const settingsHelper = await beginListening();
  settingsHelper.emitEvent({ type: "error", message: "macOS не разрешает Hex доступ к микрофону.", action: "mic-settings", transient: false });
  notice = findKey(render(), "dictation-notice");
  const settingsButton = findKey(notice, "dictation-notice-action");
  assert.equal(settingsButton.props.label, "Настройки микрофона");
  settingsButton.props.onPress();
  assert.ok(
    state.openCalls.some((args) => String(args[0]).includes("Privacy_Microphone")),
    "microphone settings action opens the macOS privacy page",
  );
  editor().KeyPressed.Fire("Escape");

  // Missing Node runtime: microphone stays visible, no helper spawns, dismiss control works.
  disposing.Fire();
  state.open = null;
  state.hexInstalled = true;
  state.hostOs = "Darwin";
  await openWithMic({ probeMode: "missing" });
  const spawnsBeforeNodeError = state.spawned.length;
  const focusBeforeNodeError = editor().focusCalls();
  findKey(render(), "mic-button").props.onPress();
  await waitFor(() => !!findKey(render(), "dictation-notice"), "node runtime notice");
  assert.equal(state.spawned.length, spawnsBeforeNodeError, "no helper spawns without Node");
  notice = findKey(render(), "dictation-notice");
  assert.equal(notice.props.role, "alert");
  const nodeNoticeText = findKey(notice, "dictation-notice-text").props.content;
  assert.ok(nodeNoticeText.includes("Node.js"));
  assert.ok(nodeNoticeText.includes("22.13"));
  assert.ok(nodeNoticeText.includes("повторите попытку"));
  assert.equal(findKey(notice, "dictation-notice-action"), null, "runtime failure has no app action");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод", "microphone remains visible");
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger");
  findKey(notice, "dictation-notice-dismiss").props.onPress();
  assert.equal(findKey(render(), "dictation-notice"), null, "pointer dismiss hides persistent notice");
  assert.equal(state.open, "search");
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger");
  assert.ok(editor().focusCalls() > focusBeforeNodeError, "focus restored after dismiss");
  state.probeMode = "ok";

  // Transient error clears its notice after the timer while retaining error color until retry.
  disposing.Fire();
  state.open = null;
  await openWithMic();
  const originalDelay = taskStub.delay;
  taskStub.delay = (seconds, cb, ...args) => originalDelay(seconds === 5 ? 0.03 : seconds, cb, ...args);
  const transientHelper = await beginListening();
  transientHelper.emitEvent({ type: "error", code: "busy", message: "Hex уже записывает.", action: null, transient: true });
  notice = findKey(render(), "dictation-notice");
  assert.equal(notice.props.role, "status");
  assert.equal(notice.props.label, "Hex уже записывает.");
  await wait(80);
  assert.equal(findKey(render(), "dictation-notice"), null, "transient notice clears on timer");
  assert.equal(findKey(render(), "mic-button").props.color, "status-danger", "error color persists after timer");
  taskStub.delay = originalDelay;

  // Silence is a normal completion: keep the query and return the microphone to idle.
  await openWithMic();
  editor().SetText("сохранённый запрос");
  const silentHelper = await beginListening();
  findKey(render(), "mic-button").props.onPress();
  silentHelper.emitEvent({ type: "error", code: "empty", message: "Hex ничего не услышал", action: null, transient: true });
  assert.equal(findKey(render(), "dictation-notice"), null, "silence shows no error");
  assert.notEqual(findKey(render(), "mic-button").props.color, "status-danger", "silence does not turn the microphone red");
  assert.equal(editor().Text(), "сохранённый запрос", "silence preserves existing query");

  const emptyResultHelper = await beginListening();
  findKey(render(), "mic-button").props.onPress();
  emptyResultHelper.emitEvent({ type: "result", text: " \n " });
  assert.equal(findKey(render(), "dictation-notice"), null, "empty result shows no error");
  assert.notEqual(findKey(render(), "mic-button").props.color, "status-danger", "empty result leaves microphone idle");
  assert.equal(editor().Text(), "сохранённый запрос", "empty result does not insert text");

  // Early exit and malformed helper stdout become a persistent connection failure.
  await openWithMic();
  const brokenHelper = await beginStarting();
  brokenHelper.emit("stdout", "not json\n");
  assert.equal(findKey(render(), "dictation-notice"), null, "malformed helper output ignored");
  brokenHelper.exit({ code: 1, error: "boom" });
  notice = findKey(render(), "dictation-notice");
  assert.ok(notice, "early helper exit shows notice");
  assert.equal(notice.props.role, "alert");
  assert.ok(findKey(notice, "dictation-notice-text").props.content.includes("boom"));
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");

  // Hidden ⇧⌘M command gating and toggling.
  disposing.Fire();
  state.open = null;
  assert.equal(dictateCommand.id, "dictate");
  assert.equal(dictateCommand.title, "Голосовой ввод в opencode-find");
  assert.equal(dictateCommand.bind, "mod+shift+m");
  assert.equal(dictateCommand.editable, true);
  assert.equal(dictateCommand.hidden, true);
  assert.equal(dictateCommand.enabled(), false, "shortcut disabled outside opencode-find");
  await openWithMic();
  assert.equal(dictateCommand.enabled(), true, "shortcut enabled in opencode-find with microphone");
  const cmdSpawnBefore = state.spawned.length;
  dictateCommand.run();
  await waitFor(() => state.spawned.length === cmdSpawnBefore + 1, "shortcut helper spawned");
  const cmdHelper = state.spawned[state.spawned.length - 1];
  cmdHelper.emitEvent({ type: "ready" });
  assert.equal(findKey(render(), "mic-button").props.label, "Остановить запись");
  dictateCommand.run();
  assert.equal(cmdHelper.writes[cmdHelper.writes.length - 1].text, '{"cmd":"stop"}\n');
  assert.equal(findKey(render(), "mic-button").props.label, "Распознавание…");
  const writesOnFinishing = cmdHelper.writes.length;
  dictateCommand.run();
  assert.equal(cmdHelper.writes.length, writesOnFinishing, "shortcut does nothing while transcribing");
  cmdHelper.emitEvent({ type: "result", text: "команда" });
  assert.equal(editor().Text(), "команда");
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, null);
  assert.equal(dictateCommand.enabled(), false, "shortcut disabled after opencode-find closes");
  state.hexInstalled = false;
  state.command.run();
  await wait(30);
  assert.equal(dictateCommand.enabled(), false, "shortcut disabled without microphone");
  editor().KeyPressed.Fire("Escape");
  state.hexInstalled = true;

  // Reduced-motion spinner stays static; control structure stays intact.
  await openWithMic();
  view.reducedMotion = true;
  const reducedBefore = state.spawned.length;
  findKey(render(), "mic-button").props.onPress();
  const reducedStart = findKey(render(), "mic-button");
  assert.equal(reducedStart.props.label, "Запуск Hex");
  const reducedDots = findKey(reducedStart, "radar").children.map((dot) => dot.props.opacity);
  assert.equal(reducedDots.length, 25);
  await wait(70);
  const laterDots = findKey(render(), "mic-button")
    .children.find((child) => child.props && child.props.key === "radar")
    .children.map((dot) => dot.props.opacity);
  assert.deepEqual(laterDots, reducedDots, "reduced-motion radar opacities stay static");
  view.reducedMotion = false;
  await waitFor(() => state.spawned.length === reducedBefore + 1, "reduced motion helper");
  // Cancel this helper cleanly.
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, "search");

  // Helper materialization failure keeps the mic visible and shows an actionable error.
  disposing.Fire();
  state.open = null;
  state.helperWrites.length = 0;
  state.writeResult = { ok: false, error: "disk full" };
  await openWithMic();
  const spawnsBeforeWriteFailure = state.spawned.length;
  findKey(render(), "mic-button").props.onPress();
  await waitFor(() => !!findKey(render(), "dictation-notice"), "helper write failure notice");
  assert.ok(findKey(render(), "dictation-notice-text").props.content.includes("disk full"));
  assert.equal(state.spawned.length, spawnsBeforeWriteFailure, "no helper spawned after materialization failure");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");
  state.writeResult = null;

  // Cancelling while the helper is still being materialized stays idle and spawns nothing.
  disposing.Fire();
  state.open = null;
  await openWithMic();
  let resolveWrite;
  state.writeGate = new Promise((resolve) => {
    resolveWrite = resolve;
  });
  const spawnsBeforePendingCancel = state.spawned.length;
  findKey(render(), "mic-button").props.onPress();
  assert.equal(findKey(render(), "mic-button").props.label, "Запуск Hex");
  editor().KeyPressed.Fire("Escape");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");
  resolveWrite({ ok: true });
  state.writeGate = null;
  await wait(30);
  assert.equal(state.spawned.length, spawnsBeforePendingCancel, "cancel before spawn prevents launch");

  // Cancelling during transcription writes cancel, keeps the dialog, and ignores a late result.
  disposing.Fire();
  state.open = null;
  await openWithMic();
  editor().SetText("исходный");
  const finishingCancel = await beginListening();
  findKey(render(), "mic-button").props.onPress();
  assert.equal(findKey(render(), "mic-button").props.label, "Распознавание…");
  editor().KeyPressed.Fire("Escape");
  assert.equal(state.open, "search");
  assert.equal(finishingCancel.writes[finishingCancel.writes.length - 1].text, '{"cmd":"cancel"}\n');
  finishingCancel.emitEvent({ type: "result", text: "поздно" });
  assert.equal(editor().Text(), "исходный", "late result ignored after cancel while finishing");
  assert.equal(findKey(render(), "mic-button").props.label, "Голосовой ввод");

  // Recent-list Enter during dictation stops/ignores instead of opening a recent session.
  await openWithMic();
  const listDictation = await beginListening();
  const tabsBeforeListEnter = state.tabsOpened.length;
  findAll(render(), "listbox")[0].props.onKey({ key: "Enter" });
  assert.equal(listDictation.writes[listDictation.writes.length - 1].text, '{"cmd":"stop"}\n');
  assert.equal(state.tabsOpened.length, tabsBeforeListEnter, "list Enter while listening does not open a recent session");
  findAll(render(), "listbox")[0].props.onKey({ key: "Enter" });
  assert.equal(state.tabsOpened.length, tabsBeforeListEnter, "list Enter while finishing is ignored");
  listDictation.emitEvent({ type: "result", text: "список" });
  assert.equal(editor().Text(), "список");

  // Cancel grace kill: late helper is killed after the grace; an exiting helper is not killed.
  await openWithMic();
  const graceOriginalDelay = taskStub.delay;
  taskStub.delay = (seconds, cb, ...args) => graceOriginalDelay(seconds === 16 ? 0.03 : seconds, cb, ...args);
  const stuckHelper = await beginListening();
  editor().KeyPressed.Fire("Escape");
  assert.equal(stuckHelper.kills, 0);
  await wait(70);
  assert.equal(stuckHelper.kills, 1, "helper refusing to exit after cancel is killed");
  const exitingHelper = await beginListening();
  editor().KeyPressed.Fire("Escape");
  exitingHelper.exit({ code: 0 });
  await wait(70);
  assert.equal(exitingHelper.kills, 0, "helper exiting within grace is not killed");
  taskStub.delay = graceOriginalDelay;

  // Split stdout chunks are buffered into complete events.
  disposing.Fire();
  state.open = null;
  await openWithMic();
  findKey(render(), "mic-button").props.onPress();
  const splitBefore = state.spawned.length;
  await waitFor(() => state.spawned.length === splitBefore + 1, "split helper spawned");
  const splitHelper = state.spawned[state.spawned.length - 1];
  splitHelper.emit("stdout", '{"type":"re');
  splitHelper.emit("stdout", 'ady"}\n');
  assert.equal(findKey(render(), "mic-button").props.label, "Остановить запись");
  splitHelper.emitEvent({ type: "error", message: "стоп", action: null, transient: true });
  assert.equal(findKey(render(), "dictation-notice").props.label, "стоп");

  // English catalog run: switching the stub language fires I18n.Changed and re-renders.
  i18n.SetLanguage("en");
  state.command.run();
  tree = render();
  assert.equal(textOf(tree, "recent-header"), "Recent sessions", "English recent header");
  editor().SetText("q-english");
  tree = render();
  assert.equal(findKey(tree, "search-action").props.label, "Search by content", "English search button");
  assert.equal(textOf(tree, "presubmit-hint"), "Enter to search content", "English pre-submit hint");
  state.searchBehavior = okOutput([FIXTURE_HITS[0]]);
  submit();
  await waitFor(() => Boolean(findKey(render(), "results-header")), "English results");
  assert.equal(textOf(render(), "results-header"), "Content results", "English results header");
  i18n.SetLanguage("ru");

  console.log("all checks passed");
}

main().catch((error) => {
  console.error("FAILED:", error);
  process.exit(1);
});
