const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const root = path.resolve(__dirname, "..");
const helperPath = path.join(root, "src", "find.mjs");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-find-phrase-test-"));
let runSeq = 0;

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function createFakeRuntime(dir, options = {}) {
  const pkgDir = path.join(dir, "node_modules/@josxa/opencode-recall");
  const srcDir = path.join(pkgDir, "dist/src");
  writeFile(
    path.join(srcDir, "sdk.js"),
    `import fs from 'node:fs';
const logPath = process.env.FAKE_RUNTIME_LOG;
function log(entry) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
}
export async function searchHistory(query, options = {}) {
  log({ fn: 'searchHistory', query, options });
  const hits = JSON.parse(process.env.FAKE_SEARCH_HITS || '[]');
  return { hits };
}
export class OpenCodeRecall {
  async syncLexical() {
    log({ fn: 'syncLexical' });
    if (process.env.FAKE_SYNC_THROW === '1') throw new Error('sync failed');
    return { elapsedMs: 1, indexedRows: 0, deletedRows: 0, lockAcquired: true };
  }
  close() {
    log({ fn: 'runtime-close' });
  }
}
export class OllamaEmbeddingProvider {
  constructor() {
    this.model = 'fake-embed';
    log({ fn: 'provider-init' });
  }
  async embed(texts) {
    log({ fn: 'embed', texts });
    if (process.env.FAKE_OLLAMA_DOWN === '1') throw new Error('ollama down');
    return texts.map(() => new Float32Array([1, 0]));
  }
  close() {
    log({ fn: 'provider-close' });
  }
}
`,
  );
  if (options.includeSources !== false) {
    writeFile(
      path.join(srcDir, "sources.js"),
      `export function resolveSources() {
  return [{ id: 'default', path: process.env.OPENCODE_DB_PATH, indexPath: process.env.OPENCODE_RECALL_DB_PATH }];
}
`,
    );
  }
  if (options.includeHistorySources !== false) {
    writeFile(
      path.join(srcDir, "history-sources.js"),
      `import fs from 'node:fs';
const logPath = process.env.FAKE_RUNTIME_LOG;
function log(entry) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
}
export class HistorySources {
  constructor(options) {
    log({ fn: 'history-init', options: options || null });
  }
  async search(query, options, features, provider) {
    log({ fn: 'history-search', query, options, features, hasProvider: Boolean(provider) });
    if (process.env.FAKE_HISTORY_THROW) throw new Error(process.env.FAKE_HISTORY_THROW);
    if (process.env.FAKE_HISTORY_STALL === '1') return new Promise(() => {});
    const rows = JSON.parse(process.env.FAKE_HISTORY_ROWS || '[]');
    const notice = process.env.FAKE_HISTORY_NOTICE || undefined;
    return { rows, ...(notice ? { notice } : {}) };
  }
  close() {
    log({ fn: 'history-close' });
  }
}
`,
    );
  }
  return pkgDir;
}

function createV2Fixture(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "opencode.db");
  const indexPath = path.join(dir, "opencode-opencode-find-test.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table session_v2 (
      id text primary key,
      title text,
      directory text,
      parent_id text,
      agent text,
      time_created integer,
      time_updated integer
    );
    create table session_message (
      id text primary key,
      session_id text not null,
      type text not null,
      seq integer,
      time_created integer,
      time_updated integer,
      data text not null
    );
    create table session_part (
      message_id text not null,
      session_id text not null,
      ordinal integer not null,
      type text not null,
      call_id text,
      time_created integer,
      time_updated integer,
      data text not null
    );
  `);

  const insertSession = db.prepare(
    "insert into session_v2 (id, title, directory, parent_id, agent, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertMessage = db.prepare(
    "insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertPart = db.prepare(
    "insert into session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?, ?)",
  );

  const sessions = [
    ["s1", "Рабочая", "/proj/a", null, null, 1000, 5000],
    ["s2", "GitHub ник", "/proj/a", null, null, 1100, 3100],
    ["s3", "Release Notes Archive title", "/proj/b", null, null, 1200, 1200],
    ["s4", "Split", "/proj/a", null, null, 1250, 2300],
    ["s5", "DB raw title", "/proj/a", null, null, 1500, 2600],
    ["s6", "Резервные", "/proj/a", null, null, 1550, 2800],
    ["s7", "Subagent child", "/proj/a", "s1", null, 1300, 2900],
    ["s8", "Service session", "/proj/a", null, "recall", 1400, 3000],
    ["s10", "Two phrases", "/proj/a", null, null, 1600, 3200],
    ["s11", "Only Telegram", "/proj/a", null, null, 1700, 3300],
    ["s12", "Digest phrase", "/proj/a", null, null, 1800, 3400],
    ["s13", "Digest no phrase", "/proj/a", null, null, 1900, 3500],
    ["s14", "Phrase no digest", "/proj/a", null, null, 1950, 3600],
    ["s15", "Tool only", "/proj/a", null, null, 2000, 3800],
    ["s16", "Assistant part", "/proj/a", null, null, 2100, 3810],
    ["s17", "Directory only", "/projects/Release Notes/hidden", null, null, 2200, 3900],
    ["s18", "Old", "/proj/a", null, null, 900, 900],
    ["s19", "Newest", "/proj/a", null, null, 2300, 5000],
    ["s20", "Tie B", "/proj/a", null, null, 2400, 4000],
    ["s21", "Tie A", "/proj/a", null, null, 2400, 4000],
    ["s23", "Old inline assistant", "/proj/a", null, null, 2450, 3700],
  ];
  for (const row of sessions) insertSession.run(...row);

  const messages = [
    ["m1", "s1", "user", 1, 2000, 2000, JSON.stringify({ text: "Привет Release Notes!" })],
    ["m2", "s2", "user", 1, 2100, 2100, JSON.stringify({ text: "Хочу на Github изменить ник, имя alex" })],
    ["m4", "s4", "user", 1, 2200, 2200, JSON.stringify({ text: "конец Release" })],
    ["m5", "s4", "user", 2, 2300, 2300, JSON.stringify({ text: "Notes начало" })],
    ["m5b", "s5", "user", 1, 2500, 2500, JSON.stringify({ text: "Текст про Release Notes" })],
    ["m6a", "s6", "user", 1, 2700, 2700, JSON.stringify({ text: "настройка резервных копий" })],
    ["m6b", "s6", "user", 2, 2800, 2800, JSON.stringify({ text: "настройки резервных" })],
    ["m7", "s7", "user", 1, 2900, 2900, JSON.stringify({ text: "Release Notes subagent" })],
    ["m8", "s8", "user", 1, 3000, 3000, JSON.stringify({ text: "Release Notes service" })],
    ["m10", "s10", "user", 1, 3100, 3100, JSON.stringify({ text: "Release Notes" })],
    ["m11", "s11", "user", 1, 3300, 3300, JSON.stringify({ text: "Telegram" })],
    ["m12", "s12", "user", 1, 3400, 3400, JSON.stringify({ text: "Release Notes и дайджест" })],
    ["m13", "s13", "user", 1, 3500, 3500, JSON.stringify({ text: "Обсуждаем дайджест" })],
    ["m14", "s14", "user", 1, 3600, 3600, JSON.stringify({ text: "Только Release Notes" })],
    ["m15", "s15", "user", 1, 3700, 3700, JSON.stringify({ text: "обычный вопрос" })],
    ["m16", "s16", "user", 1, 3750, 3750, JSON.stringify({ text: "вопрос" })],
    ["m17", "s17", "user", 1, 3900, 3900, JSON.stringify({ text: "нет фраз" })],
    ["m18", "s18", "user", 1, 900, 900, JSON.stringify({ text: "Release Notes old" })],
    ["m19", "s19", "user", 1, 5000, 5000, JSON.stringify({ text: "Release Notes newest" })],
    ["m20", "s20", "user", 1, 4000, 4000, JSON.stringify({ text: "Release Notes tie" })],
    ["m21", "s21", "user", 1, 4000, 4000, JSON.stringify({ text: "Release Notes tie a" })],
    ["m23", "s23", "assistant", 1, 3700, 3700, JSON.stringify({ content: [{ type: "text", text: "inline Release Notes" }, { type: "text", text: "без совпадения" }] })],
  ];
  for (const row of messages) insertMessage.run(...row);

  const parts = [
    ["m1", "s1", 1, "text", null, 3000, 3000, JSON.stringify({ text: "ReleaseNotes в ответе" })],
    ["m1", "s1", 2, "tool", "call1", 4000, 4000, JSON.stringify({ name: "shell", state: { input: { command: "echo Release Notes" }, content: [{ type: "text", text: "вывод: Release, Notes" }] } })],
    ["m1", "s1", 3, "reasoning", "call1", 4500, 4500, JSON.stringify({ text: "Release Notes reasoning не должен совпадать" })],
    ["m2", "s2", 1, "tool", "call2", 2200, 2200, JSON.stringify({ name: "shell", state: { input: { command: "echo Release Notes" }, content: [{ type: "text", text: "nothing" }] } })],
    ["m5b", "s5", 1, "text", null, 2600, 2600, JSON.stringify({ text: "RELEASE-NOTES снова" })],
    ["m10", "s10", 1, "text", null, 3200, 3200, JSON.stringify({ text: "Telegram канал" })],
    ["m15", "s15", 1, "tool", "call15", 3800, 3800, JSON.stringify({ name: "shell", state: { content: [{ type: "text", text: "инструмент вернул Release Notes" }] } })],
    ["m16", "s16", 1, "text", null, 3810, 3810, JSON.stringify({ text: "ответ Release Notes" })],
  ];
  for (const row of parts) insertPart.run(...row);
  db.close();

  const sidecar = new DatabaseSync(indexPath);
  sidecar.exec("create table lex_session_meta (session_id text primary key, session_title text, directory text, time_created integer)");
  const insertTitle = sidecar.prepare("insert into lex_session_meta (session_id, session_title, directory, time_created) values (?, ?, ?, ?)");
  const titles = [
    ["s1", "Рабочая", "/proj/a", 1000],
    ["s2", "GitHub ник", "/proj/a", 1100],
    ["s4", "Split", "/proj/a", 1250],
    ["s5", "Release Notes session", "/proj/a", 1500],
    ["s10", "Two phrases", "/proj/a", 1600],
    ["s12", "Digest phrase", "/proj/a", 1800],
    ["s13", "Digest no phrase", "/proj/a", 1900],
    ["s14", "Phrase no digest", "/proj/a", 1950],
  ];
  for (const row of titles) insertTitle.run(...row);
  sidecar.close();

  return { dbPath, indexPath, dir };
}

function createLegacyFixture(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "opencode.db");
  const indexPath = path.join(dir, "opencode-opencode-find-test.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table session (id text primary key, title text, directory text, time_created integer);
    create table message (id text primary key, session_id text not null, data text not null, time_created integer, time_updated integer);
    create table part (id text primary key, message_id text not null, session_id text not null, data text not null, time_updated integer);
  `);
  const insSession = db.prepare("insert into session (id, title, directory, time_created) values (?, ?, ?, ?)");
  const insMessage = db.prepare("insert into message (id, session_id, data, time_created, time_updated) values (?, ?, ?, ?, ?)");
  const insPart = db.prepare("insert into part (id, message_id, session_id, data, time_updated) values (?, ?, ?, ?, ?)");
  insSession.run("legacy1", "Legacy title", "/legacy", 1000);
  insSession.run("legacy2", "Legacy GitHub", "/legacy", 1100);
  insMessage.run("lm1", "legacy1", JSON.stringify({ role: "user" }), 2000, 2000);
  insMessage.run("lm2", "legacy2", JSON.stringify({ role: "user" }), 2100, 2100);
  insPart.run("lp1", "lm1", "legacy1", JSON.stringify({ type: "text", text: "старый Release Notes текст" }), 2500);
  insPart.run("lp2", "lm1", "legacy1", JSON.stringify({ type: "tool", state: { input: { command: "echo Release Notes" }, output: "Legacy tool ReleaseNotes output" } }), 2600);
  insPart.run("lp3", "lm2", "legacy2", JSON.stringify({ type: "text", text: "github only" }), 2700);
  db.close();
  const sidecar = new DatabaseSync(indexPath);
  sidecar.exec("create table lex_session_meta (session_id text primary key, session_title text, directory text, time_created integer)");
  sidecar.close();
  return { dbPath, indexPath, dir };
}

function runHelper({ fakePkg, fixture, query, args = [], env = {} }) {
  runSeq += 1;
  const logPath = path.join(tempRoot, `runtime-${runSeq}.log`);
  const home = path.join(tempRoot, `home-${runSeq}`);
  fs.mkdirSync(home, { recursive: true });
  const res = spawnSync(process.execPath, [helperPath, ...args, "--json", query], {
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      HOME: home,
      OPENCODE_FIND_PKG: fakePkg,
      OPENCODE_DB_PATH: fixture.dbPath,
      OPENCODE_RECALL_DB_PATH: fixture.indexPath,
      FAKE_RUNTIME_LOG: logPath,
      ...env,
    },
  });
  let json = null;
  try {
    json = JSON.parse(String(res.stdout || ""));
  } catch {}
  let log = [];
  if (fs.existsSync(logPath)) {
    log = fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json, log };
}

function idsOf(json) {
  return (json?.hits || []).map((hit) => hit.sessionId);
}

async function main() {
  const helper = await import(`file://${helperPath}`);
  const { parseQuery, classifyQuery, normalizeForPhrase } = helper;

  assert.equal(normalizeForPhrase("Настройка-Резервных"), "настройкарезервных");
  assert.equal(normalizeForPhrase("RELEASE notes!"), "releasenotes");
  assert.equal(parseQuery('"Release Notes"').phrases[0], "releasenotes");
  assert.equal(parseQuery("'Release Notes'").phrases[0], "releasenotes");
  assert.equal(parseQuery("«Release Notes»").phrases[0], "releasenotes");
  assert.equal(parseQuery("“Release Notes”").phrases[0], "releasenotes");
  assert.equal(parseQuery("‘Release Notes’").phrases[0], "releasenotes");
  assert.deepEqual(parseQuery("«Release Notes» 'Telegram'").phrases, ["releasenotes", "telegram"]);
  assert.equal(parseQuery("don't stop").phrases.length, 0);
  assert.equal(classifyQuery("don't stop").mode, "legacy");
  assert.equal(classifyQuery("«» дайджест").mode, "legacy");
  assert.equal(classifyQuery("«» дайджест").searchQuery, "дайджест");
  assert.equal(classifyQuery('""').mode, "empty");
  assert.equal(classifyQuery("'...'").mode, "empty");
  assert.equal(classifyQuery('"Release Notes" ->').mode, "phrase");
  assert.equal(classifyQuery('"Release Notes" дайджест').mode, "mixed");
  assert.equal(classifyQuery('"Release Notes" дайджест').searchQuery, "дайджест");
  assert.equal(classifyQuery('"Release Notes').mode, "legacy");
  assert.equal(classifyQuery("'don't'").phrases[0], "dont");
  assert.equal(parseQuery('"Release Notes" "Telegram').phrases.length, 1);
  assert.equal(parseQuery('"Release Notes" "Telegram').semanticQuery, '"Telegram');

  const fakePkg = createFakeRuntime(path.join(tempRoot, "runtime-full"));
  const fixture = createV2Fixture(path.join(tempRoot, "fixture-v2"));

  let res = runHelper({ fakePkg, fixture, query: '"Release Notes"', args: ["-n", "20", "--sync"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(
    idsOf(res.json),
    ["s19", "s1", "s20", "s21", "s16", "s15", "s23", "s14", "s12", "s10", "s5", "s3", "s18"],
    "phrase hits: all matches, newest first, deterministic tie-break",
  );
  assert.equal(res.json.notice, undefined, "phrase-only search has no semantic notice");
  const s5 = res.json.hits.find((hit) => hit.sessionId === "s5");
  assert.equal(s5.sessionTitle, "Release Notes session", "title comes from runtime index");
  assert.equal(s5.timeCreated, 2600, "match time is newest matching fragment even with title match");
  assert.equal(s5.source, "session-title", "title is the representative when present");
  const s3 = res.json.hits.find((hit) => hit.sessionId === "s3");
  assert.equal(s3.timeCreated, 1200, "title-only match uses session creation time");
  assert.equal(s3.sessionTitle, "Release Notes Archive title", "title falls back to local history");
  assert.ok(!idsOf(res.json).includes("s2"), "GitHub session without phrase excluded");
  assert.ok(!idsOf(res.json).includes("s4"), "phrase split across messages excluded");
  assert.ok(!idsOf(res.json).includes("s7"), "subagent excluded by default");
  assert.ok(!idsOf(res.json).includes("s8"), "service session excluded by default");
  assert.ok(!idsOf(res.json).includes("s17"), "directory path excluded");
  assert.ok(idsOf(res.json).includes("s15"), "tool output matched");
  assert.ok(idsOf(res.json).includes("s16"), "session_part assistant text matched");
  assert.ok(idsOf(res.json).includes("s23"), "old inline assistant content matched");
  assert.ok(
    res.log.some((entry) => entry.fn === "syncLexical") &&
      !res.log.some((entry) => entry.fn === "searchHistory" || entry.fn === "history-search" || entry.fn === "provider-init"),
    "phrase-only --sync calls only lexical sync and bypasses semantic search",
  );

  res = runHelper({ fakePkg, fixture, query: '"Release Notes"', args: ["-n", "20", "--all", "--include-service"] });
  assert.ok(idsOf(res.json).includes("s7"), "--all includes subagents");
  assert.ok(idsOf(res.json).includes("s8"), "--include-service includes service sessions");
  assert.ok(!res.log.some((entry) => entry.fn === "syncLexical"), "no sync without --sync");

  res = runHelper({ fakePkg, fixture, query: '"Release Notes"', args: ["-n", "20", "--dir", "/proj/a"] });
  assert.ok(idsOf(res.json).every((id) => !["s3", "s6", "s17"].includes(id)), "--dir filters sessions");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes"',
    args: ["-n", "20", "--after", new Date(3600).toISOString()],
  });
  assert.deepEqual(idsOf(res.json), ["s19", "s1", "s20", "s21", "s16", "s15", "s23", "s14"]);
  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes"',
    args: ["-n", "20", "--before", new Date(2600).toISOString()],
  });
  assert.deepEqual(idsOf(res.json), ["s5", "s1", "s3", "s18"], "--before filters by match time");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes"',
    args: ["-n", "20", "--after", "not-a-date"],
  });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, "usage", "invalid phrase date bound is a usage error");
  assert.equal(res.log.length, 0, "invalid date fails before runtime calls");

  res = runHelper({
    fakePkg,
    fixture,
    query: "Release Notes",
    args: ["--before", "not-a-date"],
  });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "usage", "invalid legacy date bound is a usage error");
  assert.equal(res.log.length, 0, "invalid legacy date fails before searchHistory");

  res = runHelper({ fakePkg, fixture, query: '"Настройка-Резервных"', args: ["-n", "20"] });
  assert.deepEqual(idsOf(res.json), ["s6"]);
  assert.equal(res.status, 0, "phrase matching ignores separators and case");

  res = runHelper({ fakePkg, fixture, query: "'Release Notes'", args: ["-n", "20"] });
  assert.equal(res.status, 0, "single quotes recognised");
  assert.ok(idsOf(res.json).includes("s1"));
  res = runHelper({ fakePkg, fixture, query: "«Release Notes»", args: ["-n", "20"] });
  assert.equal(res.status, 0, "guillemets recognised");
  assert.ok(idsOf(res.json).includes("s1"));
  res = runHelper({ fakePkg, fixture, query: "“Release Notes”", args: ["-n", "20"] });
  assert.equal(res.status, 0, "curly double quotes recognised");
  assert.ok(idsOf(res.json).includes("s1"));
  res = runHelper({ fakePkg, fixture, query: "‘Release Notes’", args: ["-n", "20"] });
  assert.equal(res.status, 0, "curly single quotes recognised");
  assert.ok(idsOf(res.json).includes("s1"));

  res = runHelper({ fakePkg, fixture, query: '"Release Notes" "Telegram"', args: ["-n", "20"] });
  assert.deepEqual(idsOf(res.json), ["s10"], "all phrases are required");

  res = runHelper({ fakePkg, fixture, query: '"Release Notes" ->', args: ["-n", "20"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(idsOf(res.json).includes("s1"), "punctuation outside quotes does not force mixed mode");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes"',
    args: ["-n", "2", "--threads"],
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.hits.length, 2, "--threads applies limit to fragments");
  assert.equal(res.json.hits[0].sessionId, "s19");
  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes"',
    args: ["-n", "50", "--threads"],
  });
  const threadHits = res.json.hits;
  const s5Hits = threadHits.filter((hit) => hit.sessionId === "s5");
  assert.ok(s5Hits.some((hit) => hit.source === "session-title" && hit.timeCreated === 1500), "title hit for title match");
  assert.ok(s5Hits.some((hit) => hit.source === "text" && hit.timeCreated === 2600), "fragment hit for fragment match");
  for (let i = 1; i < threadHits.length; i += 1) {
    assert.ok(threadHits[i - 1].timeCreated >= threadHits[i].timeCreated, "thread hits sorted newest first");
  }
  const s1ThreadTimes = threadHits.filter((hit) => hit.sessionId === "s1").map((hit) => hit.timeCreated);
  assert.deepEqual(s1ThreadTimes, [4000, 3000, 2000], "reasoning fragment is excluded");

  res = runHelper({ fakePkg, fixture, query: "-- не запрос", args: [] });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "usage");

  res = runHelper({ fakePkg, fixture, query: '""', args: [] });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "usage");
  assert.equal(res.log.length, 0, "effectively empty query does not touch runtime");

  res = runHelper({ fakePkg, fixture, query: '"..."', args: [] });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "usage");

  res = runHelper({
    fakePkg,
    fixture,
    query: "Release Notes",
    env: {
      FAKE_SEARCH_HITS: JSON.stringify([
        { sessionId: "s1", sessionTitle: "Рабочая", timeCreated: 2000, directory: "/proj/a", score: 2 },
      ]),
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(idsOf(res.json), ["s1"], "quote-free query uses legacy searchHistory");
  assert.ok(res.log.some((entry) => entry.fn === "searchHistory" && entry.query === "Release Notes"));

  const legacyFixture = createLegacyFixture(path.join(tempRoot, "fixture-legacy"));
  res = runHelper({ fakePkg, fixture: legacyFixture, query: '"Release Notes"', args: ["-n", "20"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(idsOf(res.json), ["legacy1"], "legacy schema text and tool output are searched");
  assert.deepEqual(idsOf(res.json).slice(1), []);

  // Mixed query: fake runtime returns s12, s14, and a non-phrase session s13.
  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: [
      "-n",
      "10",
      "--sync",
      "--dir",
      "/proj/a",
      "--after",
      new Date(1000).toISOString(),
      "--before",
      new Date(5000).toISOString(),
    ],
    env: {
      FAKE_HISTORY_ROWS: JSON.stringify([
        { sessionId: "s12", sessionTitle: "ignored", directory: "/proj/a", messageId: "m12", partId: "m12:0", role: "user", timeCreated: 3400, text: "Release Notes и дайджест", score: 0.91, source: "text" },
        { sessionId: "s14", sessionTitle: "ignored", directory: "/proj/a", messageId: "m14", partId: "m14:0", role: "user", timeCreated: 3600, text: "Только Release Notes", score: 0.8, source: "text" },
        { sessionId: "s13", sessionTitle: "ignored", directory: "/proj/a", messageId: "m13", partId: "m13:0", role: "user", timeCreated: 3500, text: "Обсуждаем дайджест", score: 0.99, source: "text" },
      ]),
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(idsOf(res.json), ["s12", "s14"], "mixed query keeps phrase-qualified semantic hits in score order");
  const mixedCall = res.log.find((entry) => entry.fn === "history-search");
  assert.ok(mixedCall, "mixed query calls HistorySources.search");
  assert.equal(mixedCall.query, "дайджест");
  assert.equal(mixedCall.options.excludeSubagents, false);
  assert.equal(mixedCall.options.limit, 30);
  assert.ok(Number.isFinite(mixedCall.options.limit), "finite search limit passed");
  assert.equal(mixedCall.options.directory, "/proj/a", "mixed query forwards --dir");
  assert.equal(mixedCall.options.after, 1000, "mixed query forwards --after");
  assert.equal(mixedCall.options.before, 5000, "mixed query forwards --before");
  assert.ok(mixedCall.options.sessionIds.includes("s12"));
  assert.ok(mixedCall.options.sessionIds.includes("s14"));
  assert.ok(!mixedCall.options.sessionIds.includes("s13"), "semantic allowlist excludes sessions without phrase");
  assert.deepEqual(mixedCall.features, { semantic: true, lexical: true, sync: true });
  assert.equal(mixedCall.hasProvider, true);
  assert.ok(res.log.some((entry) => entry.fn === "syncLexical"), "mixed --sync refreshes titles first");
  assert.ok(res.log.some((entry) => entry.fn === "history-close"));
  assert.ok(res.log.some((entry) => entry.fn === "provider-close"));
  assert.ok(!res.log.some((entry) => entry.fn === "searchHistory"), "mixed query does not use public searchHistory");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "10"],
    env: {
      FAKE_HISTORY_ROWS: JSON.stringify([
        { sessionId: "s12", sessionTitle: "ignored", directory: "/proj/a", messageId: "m12", partId: "m12:0", role: "user", timeCreated: 3400, text: "Release Notes и дайджест", score: 0.91, source: "text" },
        { sessionId: "s3", sessionTitle: "ignored", directory: "/proj/b", messageId: "", partId: "", role: "user", timeCreated: 1200, text: "Release Notes Archive title", score: 0.7, source: "semantic-rescue" },
      ]),
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(idsOf(res.json), ["s12", "s3"], "mixed query keeps title-only phrase candidates");
  const mixedS3 = res.json.hits.find((hit) => hit.sessionId === "s3");
  assert.equal(mixedS3.source, "session-title", "mixed hit keeps phrase representative source metadata");
  assert.equal(mixedS3.timeCreated, 1200, "title-only phrase representative keeps session creation time");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "1", "--threads"],
    env: {
      FAKE_HISTORY_ROWS: JSON.stringify([
        { sessionId: "s12", sessionTitle: "ignored", directory: "/proj/a", messageId: "m12", partId: "m12:0", role: "user", timeCreated: 3400, text: "fragment one", score: 0.91, source: "text" },
        { sessionId: "s14", sessionTitle: "ignored", directory: "/proj/a", messageId: "m14", partId: "m14:0", role: "user", timeCreated: 3600, text: "fragment two", score: 0.8, source: "text" },
      ]),
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.hits.length, 1, "mixed --threads applies limit to fragments");
  assert.equal(res.json.hits[0].sessionId, "s12");
  assert.equal(res.json.hits[0].text, "fragment one");
  assert.equal(res.json.hits[0].sessionTitle, "Digest phrase");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "10"],
    env: {
      FAKE_HISTORY_ROWS: JSON.stringify([
        { sessionId: "s12", sessionTitle: "x", directory: "/proj/a", messageId: "m12", partId: "m12:0", role: "user", timeCreated: 3400, text: "x", score: 0.9 },
      ]),
      FAKE_HISTORY_NOTICE: "Semantic search unavailable; showing lexical results only.",
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.notice, "Semantic search unavailable; showing lexical results only.");
  assert.deepEqual(idsOf(res.json), ["s12"], "lexical fallback notice is passed through");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "10"],
    env: { FAKE_HISTORY_ROWS: JSON.stringify([]) },
  });
  assert.equal(res.status, 0);
  assert.deepEqual(res.json.hits, [], "no semantic hit returns empty without phrase fallback");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Нет такой фразы" дайджест',
    args: ["-n", "10"],
  });
  assert.equal(res.status, 0);
  assert.deepEqual(res.json.hits, []);
  assert.equal(res.json.notice, undefined);
  assert.ok(!res.log.some((entry) => entry.fn === "history-search" || entry.fn === "provider-init"), "no phrase candidates skip semantic runtime");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "10"],
    env: { FAKE_HISTORY_THROW: "boom" },
  });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.ok(res.log.some((entry) => entry.fn === "history-close"), "history closed on error");
  assert.ok(res.log.some((entry) => entry.fn === "provider-close"), "provider closed on error");

  res = runHelper({
    fakePkg,
    fixture,
    query: '"Release Notes" дайджест',
    args: ["-n", "10"],
    env: {
      FAKE_HISTORY_ROWS: JSON.stringify([
        { sessionId: "s12", sessionTitle: "x", directory: "/proj/a", messageId: "m12", partId: "m12:0", role: "user", timeCreated: 3400, text: "x", score: 0.9 },
      ]),
      FAKE_HISTORY_STALL: "1",
      OPENCODE_FIND_MIXED_SEARCH_TIMEOUT_MS: "80",
    },
  });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, "backend", "stalled semantic search fails with backend error");
  assert.match(res.json.error.message, /таймаут/i, "timeout message reported");
  assert.ok(res.log.some((entry) => entry.fn === "history-close"), "history closed on timeout");
  assert.ok(res.log.some((entry) => entry.fn === "provider-close"), "provider closed on timeout");

  const fakePkgNoHistory = createFakeRuntime(path.join(tempRoot, "runtime-no-history"), { includeHistorySources: false });
  res = runHelper({ fakePkg: fakePkgNoHistory, fixture, query: '"Release Notes"', args: ["-n", "1"] });
  assert.equal(res.status, 0, "phrase-only works without internal history-sources module");
  res = runHelper({ fakePkg: fakePkgNoHistory, fixture, query: '"Release Notes" дайджест', args: ["-n", "10"] });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, "runtime");

  const fakePkgNoSources = createFakeRuntime(path.join(tempRoot, "runtime-no-sources"), { includeSources: false });
  res = runHelper({
    fakePkg: fakePkgNoSources,
    fixture,
    query: "Release Notes",
    env: {
      FAKE_SEARCH_HITS: JSON.stringify([
        { sessionId: "s1", sessionTitle: "Рабочая", timeCreated: 2000, directory: "/proj/a", score: 2 },
      ]),
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(idsOf(res.json), ["s1"], "quote-free query works without internal sources module");
  res = runHelper({ fakePkg: fakePkgNoSources, fixture, query: '"Release Notes"', args: ["-n", "1"] });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, "runtime");

  const corrupt = createV2Fixture(path.join(tempRoot, "fixture-corrupt"));
  const cdb = new DatabaseSync(corrupt.dbPath);
  cdb.prepare("update session_part set data = ? where message_id = 'm1' and ordinal = 1").run("{broken");
  cdb.close();
  res = runHelper({ fakePkg, fixture: corrupt, query: '"Release Notes"' });
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, "storage");
  res = runHelper({
    fakePkg,
    fixture: corrupt,
    query: '"Release Notes"',
    args: ["-n", "20", "--before", new Date(2600).toISOString()],
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(
    idsOf(res.json),
    ["s5", "s1", "s3", "s18"],
    "date-bounded phrase scan skips out-of-range rows before JSON parsing",
  );

  const unsupportedDir = path.join(tempRoot, "fixture-unsupported");
  fs.mkdirSync(unsupportedDir, { recursive: true });
  const unsupportedPath = path.join(unsupportedDir, "opencode.db");
  const udb = new DatabaseSync(unsupportedPath);
  udb.exec("create table unrelated (id text)");
  udb.close();
  res = runHelper({ fakePkg, fixture: { dbPath: unsupportedPath, indexPath: path.join(unsupportedDir, "none.db") }, query: '"Release Notes"' });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "storage");

  res = runHelper({
    fakePkg,
    fixture: { dbPath: path.join(tempRoot, "missing.db"), indexPath: path.join(tempRoot, "missing-index.db") },
    query: '"Release Notes"',
  });
  assert.equal(res.status, 1);
  assert.equal(res.json.error.code, "storage");

  console.log("helper phrase tests passed");
}

main()
  .catch((error) => {
    console.error("FAILED:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
