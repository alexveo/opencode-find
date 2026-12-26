#!/usr/bin/env node
// Семантический поиск по истории сессий OpenCode без запуска новой сессии.
// Использует индекс плагина opencode-recall (эмбеддинги + патч).
//
//   node find.mjs "дайджест скиллов из интернета"
//   node find.mjs -n 10 -d ~/Documents "настройка резервных копий"
//   node find.mjs --after 2026-12-01 --json "Punto Switcher"
//   node find.mjs --sync "новый запрос"   # сначала доиндексировать

import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

const HOME = homedir();
const RUNTIME_SPEC = '@josxa/opencode-recall@2.7.0';
const RUNTIME_HINT = `Установите рантайм: opencode plugin add ${RUNTIME_SPEC}. Для Ollama запустите ollama serve и выполните ollama pull all-minilm (или модель из recall.jsonc).`;
const require = createRequire(import.meta.url);

const QUOTE_OPEN_TO_CLOSE = new Map([
  ['"', '"'],
  ["'", "'"],
  ['«', '»'],
  ['“', '”'],
  ['‘', '’'],
]);
const SINGLE_QUOTE_OPENERS = new Set(["'", '‘']);
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const WHITESPACE_RUN = /\s+/gu;
const PHRASE_REMOVE = /[^\p{L}\p{N}]+/gu;

function fail(code, message, hint) {
  console.log(JSON.stringify({ ok: false, error: { code, message, hint: hint || undefined } }));
  process.exit(1);
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isAlnumChar(value) {
  return typeof value === 'string' && value.length > 0 && LETTER_OR_DIGIT.test(value);
}

export function normalizeForPhrase(value) {
  return String(value ?? '').toLowerCase().replace(PHRASE_REMOVE, '');
}

function hasSearchableText(value) {
  return LETTER_OR_DIGIT.test(String(value ?? ''));
}

function findQuoteClose(text, opener, closer, start) {
  for (let j = start; j < text.length; j += 1) {
    if (text[j] !== closer) continue;
    if (SINGLE_QUOTE_OPENERS.has(opener)) {
      const insidePrev = j > 0 ? text[j - 1] : '';
      const insideNext = j + 1 < text.length ? text[j + 1] : '';
      if (isAlnumChar(insidePrev) && isAlnumChar(insideNext)) continue;
    }
    return j;
  }
  return -1;
}

export function parseQuery(raw) {
  const text = String(raw ?? '');
  const phrases = [];
  const seen = new Set();
  let semantic = '';
  let hasQuoteSyntax = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const closer = QUOTE_OPEN_TO_CLOSE.get(ch);
    if (closer === undefined) {
      semantic += ch;
      i += 1;
      continue;
    }
    const prev = i > 0 ? text[i - 1] : '';
    const next = i + 1 < text.length ? text[i + 1] : '';
    if (ch === "'" && isAlnumChar(prev) && isAlnumChar(next)) {
      semantic += ch;
      i += 1;
      continue;
    }
    hasQuoteSyntax = true;
    const closed = findQuoteClose(text, ch, closer, i + 1);
    if (closed === -1) {
      semantic += text.slice(i);
      break;
    }
    const normalized = normalizeForPhrase(text.slice(i + 1, closed));
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      phrases.push(normalized);
    }
    semantic += ' ';
    i = closed + 1;
  }
  const semanticQuery = semantic.replace(WHITESPACE_RUN, ' ').trim();
  return {
    raw: text,
    phrases,
    semanticQuery,
    hasQuoteSyntax,
    wordsOutside: hasSearchableText(semanticQuery),
  };
}

export function classifyQuery(raw) {
  const parsed = parseQuery(raw);
  if (!parsed.hasQuoteSyntax) {
    return { ...parsed, mode: 'legacy', searchQuery: parsed.raw };
  }
  if (parsed.phrases.length === 0) {
    if (parsed.wordsOutside) {
      return { ...parsed, mode: 'legacy', searchQuery: parsed.semanticQuery };
    }
    return { ...parsed, mode: 'empty', searchQuery: '' };
  }
  if (parsed.wordsOutside) {
    return { ...parsed, mode: 'mixed', searchQuery: parsed.semanticQuery };
  }
  return { ...parsed, mode: 'phrase', searchQuery: '' };
}

function cacheRoots() {
  const roots = [];
  if (process.env.XDG_CACHE_HOME) roots.push(join(process.env.XDG_CACHE_HOME, 'opencode', 'npm'));
  roots.push(join(HOME, '.cache', 'opencode', 'npm'));
  roots.push(join(HOME, 'Library', 'Caches', 'opencode', 'npm'));
  return [...new Set(roots)];
}

function findPackage() {
  const override = process.env.OPENCODE_FIND_PKG;
  if (override && existsSync(join(override, 'dist/src/sdk.js'))) return override;

  const candidates = [];
  for (const cache of cacheRoots()) {
    try {
      const scopeDir = join(cache, '@josxa');
      for (const entry of readdirSync(scopeDir)) {
        if (!entry.startsWith('opencode-recall@')) continue;
        const versionDir = join(scopeDir, entry);
        for (const build of readdirSync(versionDir)) {
          const root = join(versionDir, build, 'node_modules/@josxa/opencode-recall');
          if (!existsSync(join(root, 'dist/src/sdk.js'))) continue;
          candidates.push({ root, preferred: entry.includes('opencode-v2') ? 1 : 0 });
        }
      }
    } catch {}
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.preferred - b.preferred || a.root.localeCompare(b.root));
  return candidates[candidates.length - 1].root;
}

function defaultEmbeddingModel() {
  try {
    const raw = require('node:fs').readFileSync(join(HOME, '.config/opencode/recall.jsonc'), 'utf8');
    const match = /"model"\s*:\s*"([^"]+)"/.exec(raw);
    if (match && match[1]) return match[1];
  } catch {}
  return 'all-minilm';
}

function formatErrorDetail(error, maxLength = 500) {
  return String(error && error.message ? error.message : error).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function failBackend(error) {
  const detail = formatErrorDetail(error, 500);
  const model = defaultEmbeddingModel();
  fail(
    'backend',
    detail || 'Смысловой поиск недоступен.',
    `Проверьте Ollama: запустите ollama serve и выполните ollama pull ${model}. ${RUNTIME_HINT}`,
  );
}

function semanticSearchLimit(opts) {
  return opts.threads ? Math.max(opts.limit * 4, 20) : Math.max(opts.limit * 3, 24);
}

const DEFAULT_MIXED_SEARCH_TIMEOUT_MS = 120_000;

function mixedSearchTimeoutMs() {
  const override = Number(process.env.OPENCODE_FIND_MIXED_SEARCH_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_MIXED_SEARCH_TIMEOUT_MS;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function usageText() {
  return `usage: find [options] <запрос>

  -n, --limit N     сколько сессий показать (по умолчанию 8)
  -d, --dir PATH    только сессии из каталога
      --after DATE  не раньше даты (2026-12-01)
      --before DATE не позже даты
      --all         включать подсессии субагентов
      --include-service  включать служебные сессии внешнего рантайма
      --threads     показать отдельные фрагменты, а не сессии
      --full        печатать текст совпадения
      --sync        сначала доиндексировать новые сообщения
      --json        машиночитаемый вывод

Фразы в кавычках "…", '…', «…», “…” и ‘…’ ищутся точно, слова вне кавычек — по смыслу.`;
}

function parseCli(argv) {
  const opts = { limit: 8, json: false, sync: false, subagents: false, threads: false, full: false, includeService: false };
  const words = [];
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-n' || a === '--limit') opts.limit = Number(argv[++i]);
    else if (a === '-d' || a === '--dir') opts.directory = String(argv[++i] ?? '').replace(/^~/, HOME);
    else if (a === '--after') opts.after = argv[++i];
    else if (a === '--before') opts.before = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--sync') opts.sync = true;
    else if (a === '--all') opts.subagents = true;
    else if (a === '--include-service') opts.includeService = true;
    else if (a === '--threads') opts.threads = true;
    else if (a === '--full') opts.full = true;
    else if (a === '-h' || a === '--help') help = true;
    else if (a === '--') {
      words.push(...argv.slice(i + 1));
      break;
    } else if (a.startsWith('-')) {
      fail('usage', `неизвестный флаг: ${a}`);
    } else words.push(a);
  }
  return { opts, words, help };
}

function parseDateBound(value, flag) {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    fail('usage', `Не удалось разобрать дату для ${flag}: ${value}`, 'Укажите дату, например 2026-12-01.');
  }
  return ms;
}

function toTimeValue(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function makeSnippet(text) {
  const normalized = String(text ?? '').replace(WHITESPACE_RUN, ' ').trim();
  if (normalized.length <= 280) return normalized;
  return `${normalized.slice(0, 280)}...`;
}

function sqlTableNames(db) {
  return new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name));
}

function sqlTableColumns(db, table) {
  return new Set(db.prepare(`pragma table_info(${table})`).all().map((row) => row.name));
}

function* iterateRows(statement, ...params) {
  if (typeof statement.iterate === 'function') {
    yield* statement.iterate(...params);
    return;
  }
  for (const row of statement.all(...params)) yield row;
}

function parseJsonValue(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    const error = new Error(`Повреждённые данные в истории OpenCode (${label}).`);
    error.code = 'corrupt-history';
    throw error;
  }
}

function toolOutputText(data) {
  if (!data || typeof data !== 'object') return '';
  const state = data.state && typeof data.state === 'object' ? data.state : undefined;
  if (!state) return '';
  const parts = Array.isArray(state.content) ? state.content : Array.isArray(state.output) ? state.output : undefined;
  let output = '';
  if (parts) {
    output = parts
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  } else if (typeof state.output === 'string') {
    output = state.output;
  }
  if (!output && state.error !== undefined) {
    output = typeof state.error === 'string' ? state.error : JSON.stringify(state.error);
  }
  return output;
}

function tryReadIndexTitles(indexPath) {
  const titles = new Map();
  if (!indexPath) return titles;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(indexPath, { readOnly: true });
    const tables = sqlTableNames(db);
    let rows = [];
    if (tables.has('lex_session_meta')) {
      rows = db.prepare('select session_id as id, session_title as title from lex_session_meta').all();
    } else if (tables.has('lex_part_meta')) {
      rows = db.prepare('select distinct session_id as id, session_title as title from lex_part_meta').all();
    }
    for (const row of rows) {
      if (typeof row.id === 'string' && typeof row.title === 'string') titles.set(row.id, row.title);
    }
  } catch {
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return titles;
}

function parseToolRole(messageData) {
  if (messageData === null || messageData === undefined) return 'user';
  const parsed = parseJsonValue(messageData, 'message');
  return typeof parsed?.role === 'string' ? parsed.role : 'user';
}

function createSessionState(row, titles, phrases, opts) {
  const sessionId = row.id;
  if (typeof sessionId !== 'string') return null;
  const directory = typeof row.directory === 'string' ? row.directory : '';
  if (opts.directory !== undefined && directory !== opts.directory) return null;
  if (!opts.subagents && row.parent_id !== null && row.parent_id !== undefined) return null;
  if (!opts.includeService && row.agent === 'recall') return null;
  const indexTitle = titles.get(sessionId);
  const fallbackTitle = typeof row.title === 'string' ? row.title : '';
  const title = typeof indexTitle === 'string' && indexTitle.length > 0 ? indexTitle : fallbackTitle;
  const rawCreated = row.time_created ?? row.time_updated;
  const creationTimeCandidate = rawCreated === null || rawCreated === undefined ? undefined : Number(rawCreated);
  const creationTime = Number.isFinite(creationTimeCandidate) ? creationTimeCandidate : undefined;
  const normalizedTitle = normalizeForPhrase(title);
  const titleMatches = phrases.map((phrase) => {
    const found = normalizedTitle.includes(phrase);
    if (!found) return false;
    if (opts.afterMs !== undefined && creationTime !== undefined && creationTime < opts.afterMs) return false;
    if (opts.beforeMs !== undefined && creationTime !== undefined && creationTime > opts.beforeMs) return false;
    return true;
  });
  return {
    sessionId,
    title,
    directory,
    creationTime,
    titleMatches,
    phraseFragTime: phrases.map(() => undefined),
    bestFragment: undefined,
    matchingFragments: [],
    minMatchTime: undefined,
  };
}

function processFragment(state, phrases, opts, fragment) {
  if (!state) return;
  const time = toTimeValue(fragment.timeCreated);
  if (opts.afterMs !== undefined && time < opts.afterMs) return;
  if (opts.beforeMs !== undefined && time > opts.beforeMs) return;
  const text = typeof fragment.text === 'string' ? fragment.text : '';
  if (!text) return;
  const normalized = normalizeForPhrase(text);
  if (!normalized) return;
  let matched = false;
  for (let i = 0; i < phrases.length; i += 1) {
    if (!normalized.includes(phrases[i])) continue;
    matched = true;
    const current = state.phraseFragTime[i];
    if (current === undefined || time > current) state.phraseFragTime[i] = time;
  }
  if (!matched) return;
  if (state.minMatchTime === undefined || time < state.minMatchTime) state.minMatchTime = time;
  const isBest =
    !state.bestFragment ||
    time > state.bestFragment.timeCreated ||
    (time === state.bestFragment.timeCreated && fragment.key < state.bestFragment.key);
  if (!opts.threads && !isBest) return;
  const entry = {
    key: fragment.key,
    messageId: fragment.messageId ?? '',
    partId: fragment.partId ?? '',
    role: fragment.role ?? 'user',
    timeCreated: time,
    text: makeSnippet(text),
  };
  if (opts.threads) state.matchingFragments.push(entry);
  if (isBest) state.bestFragment = entry;
}

function finalizeSessionMatches(sessions, phrases) {
  const output = [];
  for (const state of sessions.values()) {
    let eligible = true;
    let matchTime = -Infinity;
    let titleRepresentative = false;
    for (let i = 0; i < phrases.length; i += 1) {
      const hasFragment = state.phraseFragTime[i] !== undefined;
      const hasTitle = state.titleMatches[i];
      if (!hasFragment && !hasTitle) {
        eligible = false;
        break;
      }
      if (hasTitle) titleRepresentative = true;
      const phraseTime = hasFragment
        ? state.phraseFragTime[i]
        : state.creationTime ?? state.minMatchTime ?? 0;
      if (phraseTime > matchTime) matchTime = phraseTime;
    }
    if (!eligible) continue;
    if (!Number.isFinite(matchTime)) matchTime = state.creationTime ?? state.minMatchTime ?? 0;
    const creationTime = state.creationTime ?? state.minMatchTime ?? 0;
    output.push({
      sessionId: state.sessionId,
      sessionTitle: state.title,
      directory: state.directory,
      matchTime,
      creationTime,
      titleMatchedAny: state.titleMatches.some(Boolean),
      titleRepresentative,
      representativeFragment: state.bestFragment,
      matchingFragments: state.matchingFragments,
    });
  }
  return output;
}

function loadSessionStates(db, table, titles, phrases, opts, excludeIds, allSessionIds) {
  const columns = sqlTableColumns(db, table);
  const select = [
    'id',
    "coalesce(title, '') as title",
    "coalesce(directory, '') as directory",
    columns.has('parent_id') ? 'parent_id' : 'null as parent_id',
    columns.has('agent') ? 'agent' : 'null as agent',
    columns.has('time_created') ? 'time_created' : 'null as time_created',
    columns.has('time_updated') ? 'time_updated' : 'null as time_updated',
  ];
  const sessions = new Map();
  for (const row of db.prepare(`select ${select.join(', ')} from ${table}`).all()) {
    if (allSessionIds && typeof row.id === 'string') allSessionIds.add(row.id);
    if (excludeIds && excludeIds.has(row.id)) continue;
    const state = createSessionState(row, titles, phrases, opts);
    if (state) sessions.set(state.sessionId, state);
  }
  return sessions;
}

const TEXT_MESSAGE_ROLES = { user: 'user', system: 'system', synthetic: 'user' };

function timeRangeFilter(column, opts) {
  let sql = '';
  const params = [];
  if (opts.afterMs !== undefined) {
    sql += ` and coalesce(${column}, 0) >= ?`;
    params.push(opts.afterMs);
  }
  if (opts.beforeMs !== undefined) {
    sql += ` and coalesce(${column}, 0) <= ?`;
    params.push(opts.beforeMs);
  }
  return { sql, params };
}

function scanV2(db, tables, titles, phrases, opts, excludeIds, allSessionIds) {
  const sessions = loadSessionStates(db, 'session_v2', titles, phrases, opts, excludeIds, allSessionIds);
  if (sessions.size === 0) return [];
  const sessionIdsJson = JSON.stringify([...sessions.keys()]);

  if (tables.has('session_message')) {
    const partMessageIds = new Set();
    if (tables.has('session_part')) {
      const rows = db
        .prepare(
          "select distinct message_id from session_part where type in ('text', 'tool') and session_id in (select value from json_each(?))",
        )
        .all(sessionIdsJson);
      for (const row of rows) {
        if (typeof row.message_id === 'string') partMessageIds.add(row.message_id);
      }
    }
    const messageRange = timeRangeFilter('time_created', opts);
    const statement = db.prepare(
      `select id, session_id, type, data, time_created from session_message where type in ('user', 'assistant', 'system', 'synthetic', 'shell') and session_id in (select value from json_each(?))${messageRange.sql}`,
    );
    for (const row of iterateRows(statement, sessionIdsJson, ...messageRange.params)) {
      const state = sessions.get(row.session_id);
      if (!state) continue;
      const data = parseJsonValue(row.data, 'session_message');
      const time = row.time_created;
      if (row.type === 'assistant') {
        if (partMessageIds.has(row.id) || !Array.isArray(data?.content)) continue;
        for (let index = 0; index < data.content.length; index += 1) {
          const part = data.content[index];
          if (part?.type === 'text' && typeof part.text === 'string') {
            processFragment(state, phrases, opts, {
              key: `m:${row.id}:${index}`,
              messageId: row.id,
              partId: `${row.id}:${index}`,
              role: 'assistant',
              timeCreated: time,
              text: part.text,
            });
          } else if (part?.type === 'tool') {
            const output = toolOutputText(part);
            if (output) {
              processFragment(state, phrases, opts, {
                key: `m:${row.id}:${index}`,
                messageId: row.id,
                partId: `${row.id}:${index}`,
                role: 'tool',
                timeCreated: time,
                text: output,
              });
            }
          }
        }
      } else if (row.type === 'shell') {
        const output =
          typeof data?.output?.output === 'string' ? data.output.output : typeof data?.output === 'string' ? data.output : '';
        if (output) {
          processFragment(state, phrases, opts, {
            key: `m:${row.id}:0`,
            messageId: row.id,
            partId: `${row.id}:0`,
            role: 'tool',
            timeCreated: time,
            text: output,
          });
        }
      } else {
        const role = TEXT_MESSAGE_ROLES[row.type];
        if (role && typeof data?.text === 'string') {
          processFragment(state, phrases, opts, {
            key: `m:${row.id}:0`,
            messageId: row.id,
            partId: `${row.id}:0`,
            role,
            timeCreated: time,
            text: data.text,
          });
        }
      }
    }
  }

  if (tables.has('session_part')) {
    const partRange = timeRangeFilter('time_created', opts);
    const statement = db.prepare(
      `select message_id, session_id, ordinal, type, time_created, data from session_part where type in ('text', 'tool') and session_id in (select value from json_each(?))${partRange.sql}`,
    );
    for (const row of iterateRows(statement, sessionIdsJson, ...partRange.params)) {
      const state = sessions.get(row.session_id);
      if (!state) continue;
      const data = parseJsonValue(row.data, 'session_part');
      let text = '';
      if (row.type === 'text') {
        text = typeof data?.text === 'string' ? data.text : '';
      } else {
        text = toolOutputText(data);
      }
      if (!text) continue;
      processFragment(state, phrases, opts, {
        key: `p:${row.message_id}:${row.ordinal}`,
        messageId: row.message_id,
        partId: `${row.message_id}:${row.ordinal}`,
        role: row.type === 'tool' ? 'tool' : 'assistant',
        timeCreated: row.time_created,
        text,
      });
    }
  }

  return finalizeSessionMatches(sessions, phrases);
}

function scanLegacy(db, tables, titles, phrases, opts, excludeIds) {
  const sessions = loadSessionStates(db, 'session', titles, phrases, opts, excludeIds);
  if (sessions.size === 0) return [];
  const sessionIdsJson = JSON.stringify([...sessions.keys()]);

  const partColumns = sqlTableColumns(db, 'part');
  const messageColumns = sqlTableColumns(db, 'message');
  const sessionExpr = partColumns.has('session_id') ? 'p.session_id' : 'm.session_id';
  const messageExpr = partColumns.has('message_id') ? 'p.message_id' : 'null';
  const timeParts = [];
  if (partColumns.has('time_updated')) timeParts.push('p.time_updated');
  if (partColumns.has('time_created')) timeParts.push('p.time_created');
  if (messageColumns.has('time_created')) timeParts.push('m.time_created');
  if (messageColumns.has('time_updated')) timeParts.push('m.time_updated');
  const timeExpr = timeParts.length > 0 ? `coalesce(${timeParts.join(', ')})` : '0';
  const messageDataExpr = messageColumns.has('data') ? 'm.data' : 'null';
  const joinExpr = partColumns.has('message_id') && messageColumns.has('id') ? 'left join message m on m.id = p.message_id' : '';
  const partRange = timeRangeFilter(timeExpr, opts);
  const statement = db.prepare(
    `select p.id as part_id, ${messageExpr} as message_id, ${sessionExpr} as session_id, p.data as data, ${timeExpr} as time_created, ${messageDataExpr} as message_data from part p ${joinExpr} where ${sessionExpr} in (select value from json_each(?))${partRange.sql}`,
  );
  const roleCache = new Map();
  for (const row of iterateRows(statement, sessionIdsJson, ...partRange.params)) {
    const state = sessions.get(row.session_id);
    if (!state) continue;
    const data = parseJsonValue(row.data, 'part');
    if (!data || typeof data !== 'object') continue;
    let text = '';
    if (data.type === 'text') {
      text = typeof data.text === 'string' ? data.text : '';
    } else if (data.type === 'tool') {
      text = toolOutputText(data);
    }
    if (!text) continue;
    const messageId = row.message_id ?? '';
    let role = 'user';
    if (row.message_data !== null && row.message_data !== undefined) {
      if (messageId && roleCache.has(messageId)) {
        role = roleCache.get(messageId);
      } else {
        role = parseToolRole(row.message_data);
        if (messageId) roleCache.set(messageId, role);
      }
    } else if (data.type === 'tool') {
      role = 'tool';
    } else if (data.role === 'assistant') {
      role = 'assistant';
    }
    processFragment(state, phrases, opts, {
      key: `l:${row.part_id}`,
      messageId,
      partId: String(row.part_id ?? ''),
      role,
      timeCreated: row.time_created,
      text,
    });
  }
  return finalizeSessionMatches(sessions, phrases);
}

function collectPhraseMatches(sources, phrases, opts = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const all = [];
  let readableSources = 0;
  let lastMissingPath = '';
  for (const source of sources) {
    if (!existsSync(source.path)) {
      lastMissingPath = source.path;
      continue;
    }
    readableSources += 1;
    const titles = tryReadIndexTitles(source.indexPath);
    const db = new DatabaseSync(source.path, { readOnly: true });
    try {
      const tables = sqlTableNames(db);
      const isV2 = tables.has('session_v2') && tables.has('session_message');
      const isLegacy = tables.has('session') && tables.has('message') && tables.has('part');
      if (!isV2 && !isLegacy) {
        const error = new Error('Неподдерживаемая схема истории OpenCode.');
        error.code = 'unsupported-history';
        throw error;
      }
      const results = [];
      const seenSessions = new Set();
      if (isV2) {
        results.push(...scanV2(db, tables, titles, phrases, opts, undefined, seenSessions));
      }
      if (isLegacy) {
        results.push(...scanLegacy(db, tables, titles, phrases, opts, seenSessions));
      }
      all.push(...results);
    } finally {
      db.close();
    }
  }
  if (readableSources === 0) {
    const error = new Error(lastMissingPath ? `Не найдена история OpenCode: ${lastMissingPath}` : 'Не найдена история OpenCode.');
    error.code = 'missing-history';
    throw error;
  }
  all.sort((a, b) => b.matchTime - a.matchTime || a.sessionId.localeCompare(b.sessionId));
  return all;
}

function buildPhraseSessionHit(match) {
  const representative = match.titleRepresentative ? null : match.representativeFragment;
  return {
    sessionId: match.sessionId,
    sessionTitle: match.sessionTitle,
    directory: match.directory,
    timeCreated: match.matchTime,
    time: new Date(match.matchTime).toISOString(),
    messageId: representative?.messageId ?? '',
    partId: representative?.partId ?? '',
    role: representative?.role ?? 'user',
    score: undefined,
    text: match.titleRepresentative ? makeSnippet(match.sessionTitle) : representative?.text ?? makeSnippet(match.sessionTitle),
    source: match.titleRepresentative ? 'session-title' : 'text',
  };
}

function buildPhraseHits(matches, opts) {
  if (!opts.threads) {
    return matches.slice(0, opts.limit).map(buildPhraseSessionHit);
  }
  const threadHits = [];
  for (const match of matches) {
    if (match.titleMatchedAny) {
      threadHits.push({
        sessionId: match.sessionId,
        sessionTitle: match.sessionTitle,
        directory: match.directory,
        timeCreated: match.creationTime,
        time: new Date(match.creationTime).toISOString(),
        messageId: '',
        partId: '',
        role: 'user',
        text: makeSnippet(match.sessionTitle),
        source: 'session-title',
        _sortKey: 'title',
      });
    }
    for (const fragment of match.matchingFragments) {
      threadHits.push({
        sessionId: match.sessionId,
        sessionTitle: match.sessionTitle,
        directory: match.directory,
        timeCreated: fragment.timeCreated,
        time: new Date(fragment.timeCreated).toISOString(),
        messageId: fragment.messageId,
        partId: fragment.partId,
        role: fragment.role,
        text: fragment.text,
        source: 'text',
        _sortKey: fragment.key,
      });
    }
  }
  threadHits.sort(
    (a, b) =>
      b.timeCreated - a.timeCreated ||
      a.sessionId.localeCompare(b.sessionId) ||
      String(a._sortKey).localeCompare(String(b._sortKey)),
  );
  return threadHits.slice(0, opts.limit).map(({ _sortKey, ...hit }) => hit);
}

function summarizeMixedHits(rows, matchesById, opts) {
  if (!opts.threads) {
    const best = new Map();
    for (const row of rows) {
      if (!matchesById.has(row.sessionId)) continue;
      const prev = best.get(row.sessionId);
      if (!prev || (row.score ?? 0) > (prev.score ?? 0)) best.set(row.sessionId, row);
    }
    return [...best.values()]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.sessionId.localeCompare(b.sessionId))
      .slice(0, opts.limit)
      .map((row) => {
        const match = matchesById.get(row.sessionId);
        const hit = buildPhraseSessionHit(match);
        return { ...hit, score: row.score ?? hit.score };
      });
  }
  const hits = [];
  for (const row of rows) {
    if (!matchesById.has(row.sessionId)) continue;
    const match = matchesById.get(row.sessionId);
    hits.push({
      sessionId: row.sessionId,
      sessionTitle: match.sessionTitle || row.sessionTitle || '',
      directory: match.directory || row.directory || '',
      timeCreated: row.timeCreated ?? match.matchTime,
      time: new Date(row.timeCreated ?? match.matchTime).toISOString(),
      messageId: row.messageId ?? '',
      partId: row.partId ?? '',
      role: row.role ?? '',
      score: row.score,
      text: row.text ?? '',
      source: row.source ?? 'text',
    });
  }
  return hits.slice(0, opts.limit);
}

async function resolveRuntimeSources(pkg) {
  let mod;
  try {
    mod = await import(pathToFileURL(join(pkg, 'dist/src/sources.js')).href);
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    return { sources: null, error: `Не удалось загрузить настройки opencode-recall: ${detail.slice(0, 300)}` };
  }
  if (typeof mod.resolveSources !== 'function') {
    return { sources: null, error: 'Пакет opencode-recall не экспортирует resolveSources.' };
  }
  try {
    return { sources: mod.resolveSources({}), error: null };
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    return { sources: null, error: `Не удалось определить историю OpenCode: ${detail.slice(0, 300)}` };
  }
}

async function syncLexicalIfNeeded(sdk, opts) {
  if (!opts.sync || typeof sdk.OpenCodeRecall !== 'function') return;
  let runtime;
  try {
    runtime = new sdk.OpenCodeRecall();
    if (typeof runtime.syncLexical === 'function') await runtime.syncLexical();
  } catch (error) {
    const detail = formatErrorDetail(error, 300);
    fail('storage', `Не удалось синхронизировать индекс поиска: ${detail || 'неизвестная ошибка'}.`, 'Проверьте доступ к каталогу данных OpenCode.');
  } finally {
    try {
      runtime?.close?.();
    } catch {}
  }
}

async function runMixedSearch({ pkg, sdk, classified, matches, opts, afterMs, beforeMs }) {
  if (matches.length === 0) return { hits: [], notice: undefined };
  let historySourcesModule;
  try {
    historySourcesModule = await import(pathToFileURL(join(pkg, 'dist/src/history-sources.js')).href);
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    fail(
      'runtime',
      `Установленный opencode-recall не поддерживает смешанный поиск: ${detail.slice(0, 200)}`,
      `Установите совместимый рантайм: opencode plugin add ${RUNTIME_SPEC}.`,
    );
  }
  const HistorySources = historySourcesModule?.HistorySources;
  const OllamaEmbeddingProvider = sdk?.OllamaEmbeddingProvider;
  if (typeof HistorySources !== 'function' || typeof OllamaEmbeddingProvider !== 'function') {
    fail(
      'runtime',
      'Установленный opencode-recall не поддерживает ограничение смыслового поиска по отобранным сессиям.',
      `Установите совместимый рантайм: opencode plugin add ${RUNTIME_SPEC}.`,
    );
  }
  const matchesById = new Map(matches.map((match) => [match.sessionId, match]));
  const searchLimit = semanticSearchLimit(opts);
  let history;
  let provider;
  let result;
  let searchError;
  try {
    const timeoutMs = mixedSearchTimeoutMs();
    history = new HistorySources();
    provider = new OllamaEmbeddingProvider();
    result = await withTimeout(
      history.search(
        classified.semanticQuery,
        {
          limit: searchLimit,
          excludeSubagents: false,
          sessionIds: matches.map((match) => match.sessionId),
          ...(opts.directory !== undefined ? { directory: opts.directory } : {}),
          ...(afterMs !== undefined ? { after: afterMs } : {}),
          ...(beforeMs !== undefined ? { before: beforeMs } : {}),
        },
        { semantic: true, lexical: true, sync: opts.sync },
        provider,
      ),
      timeoutMs,
      `Смысловой поиск не ответил вовремя (таймаут ${timeoutMs} мс).`,
    );
  } catch (error) {
    searchError = error;
  } finally {
    try {
      history?.close?.();
    } catch {}
    try {
      provider?.close?.();
    } catch {}
  }
  if (searchError) failBackend(searchError);
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  return {
    hits: summarizeMixedHits(rows, matchesById, opts),
    notice: typeof result?.notice === 'string' ? result.notice : undefined,
  };
}

async function filterServiceSessions(hits, sources) {
  if (hits.length === 0) return hits;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const skip = new Set();
    for (const source of sources) {
      if (!existsSync(source.path)) continue;
      let db;
      try {
        db = new DatabaseSync(source.path, { readOnly: true });
        const tables = sqlTableNames(db);
        if (!tables.has('session_v2')) continue;
        const cols = sqlTableColumns(db, 'session_v2');
        if (!cols.has('agent')) continue;
        const ids = [...new Set(hits.map((hit) => hit.sessionId))];
        if (ids.length === 0) continue;
        const placeholders = ids.map(() => '?').join(',');
        const rows = db.prepare(`select id from session_v2 where agent = 'recall' and id in (${placeholders})`).all(...ids);
        for (const row of rows) if (typeof row.id === 'string') skip.add(row.id);
      } catch {
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
    return hits.filter((hit) => !skip.has(hit.sessionId));
  } catch {
    return hits;
  }
}

function dedupeLegacyHits(hits, opts) {
  if (!opts.threads) {
    const best = new Map();
    for (const hit of hits) {
      const prev = best.get(hit.sessionId);
      if (!prev || (hit.score ?? 0) > (prev.score ?? 0)) best.set(hit.sessionId, hit);
    }
    return [...best.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, opts.limit);
  }
  return hits.slice(0, opts.limit);
}

function outputResult({ query, started, hits, notice, opts, wasThreads }) {
  const elapsed = Date.now() - started;
  if (opts.json) {
    console.log(JSON.stringify({ query, elapsedMs: elapsed, notice, hits }, null, 2));
    return;
  }
  if (!hits.length) {
    console.error(`Ничего не найдено за ${elapsed} мс.${notice ? ` (${notice})` : ''}`);
    process.exitCode = 1;
    return;
  }
  const fmtDate = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const width = Math.min(process.stdout.columns || 100, 120);
  for (const hit of hits) {
    const score = hit.score === undefined ? '   -  ' : hit.score.toFixed(1).padStart(6);
    console.log(`\n${score}  ${fmtDate(hit.timeCreated)}  ${hit.sessionTitle || '(без названия)'}`);
    console.log(`        ${hit.sessionId}`);
    const dir = hit.directory?.replace(HOME, '~') ?? '';
    if (dir) console.log(`        ${dir}`);
    if (opts.full) {
      const text = String(hit.text ?? '').replace(/\s+/g, ' ').trim();
      console.log(`        «${text.slice(0, width - 10)}${text.length > width - 10 ? '…' : ''}»`);
    }
  }
  const took = `${elapsed} мс`;
  const hint = opts.sync ? '' : '  (--sync — доиндексировать новые)';
  console.log(`\n${hits.length} ${wasThreads ? 'фрагментов' : 'сессий'} · ${took}${notice ? ` · ${notice}` : ''}${hint}`);
  if (!opts.sync) console.log('Открыть: скопируйте id и найдите сессию в списке OpenCode (Cmd+K).');
}

async function main() {
  const nodeVersion = parseVersion(process.versions.node);
  if (!nodeVersion || nodeVersion[0] < 22 || (nodeVersion[0] === 22 && nodeVersion[1] < 13)) {
    fail('node', `Нужен Node.js 22.13 или новее (сейчас ${process.versions.node}).`, 'Обновите Node.js и повторите поиск.');
  }

  const { opts, words, help } = parseCli(process.argv.slice(2));
  if (help) {
    console.log(usageText());
    return;
  }

  const query = words.join(' ').trim();
  if (!query) {
    fail('usage', 'Нужен запрос. Пример: find "где настраивали дайджест скиллов"');
  }
  const classified = classifyQuery(query);
  if (classified.mode === 'empty') {
    fail('usage', 'Нужен запрос. Пример: find "где настраивали дайджест скиллов"');
  }
  const afterMs = parseDateBound(opts.after, '--after');
  const beforeMs = parseDateBound(opts.before, '--before');

  const pkg = findPackage();
  if (!pkg) {
    fail('runtime', 'Не найден пакет opencode-recall.', RUNTIME_HINT);
  }

  let sdk;
  try {
    sdk = await import(pathToFileURL(join(pkg, 'dist/src/sdk.js')).href);
  } catch (error) {
    fail('runtime', `Не удалось загрузить opencode-recall: ${formatErrorDetail(error, 300)}`, RUNTIME_HINT);
  }
  if (typeof sdk.searchHistory !== 'function') {
    fail('runtime', 'Пакет opencode-recall не экспортирует searchHistory.', RUNTIME_HINT);
  }

  const runtimeSources = await resolveRuntimeSources(pkg);
  const started = Date.now();

  if (classified.mode === 'legacy') {
    let result;
    try {
      result = await sdk.searchHistory(classified.searchQuery, {
        limit: semanticSearchLimit(opts),
        directory: opts.directory,
        after: opts.after,
        before: opts.before,
        excludeSubagents: !opts.subagents,
        sync: opts.sync,
      });
    } catch (error) {
      failBackend(error);
    }
    let hits = Array.isArray(result && result.hits) ? result.hits : [];
    if (!opts.includeService) {
      const legacySources = runtimeSources.sources || [{ path: join(HOME, '.local/share/opencode/opencode.db') }];
      hits = await filterServiceSessions(hits, legacySources);
    }
    hits = dedupeLegacyHits(hits, opts);
    outputResult({ query, started, hits, notice: result?.notice, opts, wasThreads: opts.threads });
    return;
  }

  const sources = runtimeSources.sources;
  if (!sources) {
    fail('runtime', runtimeSources.error, RUNTIME_HINT);
  }

  await syncLexicalIfNeeded(sdk, opts);
  let matches;
  try {
    matches = collectPhraseMatches(sources, classified.phrases, {
      directory: opts.directory,
      afterMs,
      beforeMs,
      subagents: opts.subagents,
      includeService: opts.includeService,
      threads: opts.threads,
    });
  } catch (error) {
    const detail = formatErrorDetail(error, 500);
    fail('storage', detail || 'Не удалось прочитать историю OpenCode.', 'Проверьте доступ к файлу истории OpenCode.');
  }

  if (classified.mode === 'phrase') {
    const hits = buildPhraseHits(matches, opts);
    outputResult({ query, started, hits, notice: undefined, opts, wasThreads: opts.threads });
    return;
  }

  const mixed = await runMixedSearch({ pkg, sdk, classified, matches, opts, afterMs, beforeMs });
  outputResult({ query, started, hits: mixed.hits, notice: mixed.notice, opts, wasThreads: opts.threads });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await main();
}
