// Watchfire — per-cwd chat listing.
//
// Walks both Claude (~/.claude/projects/<flattened-cwd>/*.jsonl) and
// Codex (~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl) transcript
// stores, returning a unified list for any cwd. Codex has no per-cwd
// flattening so we keep a 30-second in-memory index of cwd→transcripts;
// the index lookup is a Map.get, the rebuild is a recursive walk.
//
// Every function takes optional `opts.claudeDir` / `opts.codexDir` /
// `opts.codexCache` / `opts.codexTtlMs` so tests can point at tmp dirs
// and provide a fresh cache instead of mucking with the module-level
// default. Production callers leave them empty.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { loadConfig, remapCwd } from "./config.js";
import { createScanCache, scanJsonl } from "./transcript-scan.js";

const DEFAULT_CLAUDE_PROJECTS = path.join(os.homedir(), ".claude", "projects");
const DEFAULT_CODEX_SESSIONS  = path.join(os.homedir(), ".codex",  "sessions");
export const CODEX_INDEX_TTL_MS = 30_000;

// Mirror of MODEL_LIMITS in hooks/emit_state.py. Used when a Claude
// transcript carries `usage` but no explicit context_limit (the
// model_context_window field is codex-only). Longest-prefix match so
// claude-opus-4-7 wins over claude-opus-4.
const MODEL_LIMITS = {
  "claude-fable-5":    1_000_000,
  "claude-opus-5":     1_000_000,
  "claude-sonnet-5":   1_000_000,
  "claude-opus-4-8":   1_000_000,
  "claude-opus-4-7":   1_000_000,
  "claude-opus-4-6":   1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-4-5":    200_000,
  "claude-opus-4":       200_000,
  "claude-sonnet-4":     200_000,
  "gpt-5":               400_000,
};
const MODEL_KEYS_BY_LEN = Object.keys(MODEL_LIMITS).sort((a, b) => b.length - a.length);

export function modelLimit(model) {
  if (!model) return 200_000;
  for (const k of MODEL_KEYS_BY_LEN) if (model.startsWith(k)) return MODEL_LIMITS[k];
  return 200_000;
}

// Module-level cache used by production. Tests pass their own.
const _defaultCodexCache = { built: 0, byCwd: new Map() };

export async function listChatsForCwd(cwd, opts = {}) {
  if (!cwd) return [];
  const [claude, codex] = await Promise.all([
    listClaudeChatsForCwd(cwd, opts),
    listCodexChatsForCwd(cwd, opts),
  ]);
  return [...claude, ...codex]
    .sort((a, b) => b.last_modified - a.last_modified)
    .slice(0, 50);
}

/** Every transcript from every project. Used by the history tab — the
 *  "what have I ever done with these agents" view, independent of which
 *  sessions are currently running.
 *
 *  Returns at most `limit` chats sorted by last_modified desc. Each entry
 *  carries `{ session_id, cwd, agent, name, first_prompt, last_modified }`
 *  so the client can group/sort however it wants. */
export async function listAllChats(opts = {}) {
  const limit = opts.limit ?? 500;
  const config = opts.config ?? loadConfig();
  const [claude, codex] = await Promise.all([
    listAllClaudeChats(opts),
    listAllCodexChats(opts),
  ]);
  return [...claude, ...codex]
    // Group History by the *remapped* cwd (cwdRemap), so chats from a folder
    // that moved land under their new home instead of a stale group. `cwd` is
    // the grouping key; `cwd_real` stays original (the /resume handler remaps
    // it too). No-op unless the user configured cwdRemap.
    .map(c => ({ ...c, cwd: remapCwd(c.cwd, config) }))
    .sort((a, b) => b.last_modified - a.last_modified)
    .slice(0, limit);
}

async function listAllClaudeChats(opts = {}) {
  const claudeDir = opts.claudeDir ?? DEFAULT_CLAUDE_PROJECTS;
  let entries;
  try {
    entries = await fs.readdir(claudeDir, { withFileTypes: true });
  } catch {
    return [];
  }
  // Skip cron-sandbox projects (daily-summary, fireflies-sync). They're
  // the same kind of background runs the hook filters at runtime — they
  // shouldn't bloat the history either.
  const projDirs = entries.filter(e => e.isDirectory()
    && !e.name.includes("claude-daily-summary")
    && !e.name.includes("claude-meeting-summaries"));
  const out = [];
  for (const dir of projDirs) {
    // Reverse-flattening the dir name is ambiguous (claude flattens both
    // `/` and `-` into `-`). Fall back to it only if the transcript itself
    // doesn't carry the cwd inside its records.
    const fallbackCwd = "/" + dir.name.replace(/^-/, "").replace(/-/g, "/");
    const projDir = path.join(claudeDir, dir.name);
    let files;
    try {
      files = (await fs.readdir(projDir)).filter(f => f.endsWith(".jsonl"));
    } catch { continue; }
    for (const f of files) {
      const fp = path.join(projDir, f);
      let stat;
      try { stat = await fs.stat(fp); } catch { continue; }
      const meta = await extractClaudeTranscriptMeta(fp);
      if (!meta) continue;   // empty/unreadable stub — skip
      const cwdReal = meta.cwd || fallbackCwd;
      const cwd = cwdReal.toLowerCase();
      const row = {
        session_id: f.replace(/\.jsonl$/, ""),
        cwd,
        // True-case path for `cd` on resume — `cwd` above is lowercased for
        // district grouping, which breaks cd on case-sensitive WSL paths.
        cwd_real: cwdReal,
        agent: "claude",
        name: meta.name || "",
        first_prompt: meta.first_prompt || "",
        last_modified: stat.mtimeMs,
        // Launch mode (see extractClaudeTranscriptMeta) — lets the widget hide
        // headless service sessions the way it hides tool-spawned Codex ones.
        source: meta.source || "",
      };
      if (meta.context_tokens != null && meta.context_limit) {
        row.context_tokens = meta.context_tokens;
        row.context_limit  = meta.context_limit;
      }
      out.push(row);
    }
  }
  return out;
}

async function listAllCodexChats(opts = {}) {
  const idx = await buildCodexIndex(opts);
  const out = [];
  for (const chats of idx.values()) {
    for (const c of chats) {
      // c.cwd is already true-case; keep it for resume, lowercase for grouping.
      out.push({ ...c, cwd_real: c.cwd, cwd: c.cwd.toLowerCase() });
    }
  }
  return out;
}

export async function listClaudeChatsForCwd(cwd, opts = {}) {
  const claudeDir = opts.claudeDir ?? DEFAULT_CLAUDE_PROJECTS;
  const targetKey = cwd.replace(/\//g, "-").toLowerCase();
  let entries;
  try {
    entries = await fs.readdir(claudeDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dir = entries.find(e => e.isDirectory() && e.name.toLowerCase() === targetKey);
  if (!dir) return [];
  const projDir = path.join(claudeDir, dir.name);
  let files;
  try {
    files = (await fs.readdir(projDir)).filter(f => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  // One file at a time: a project can hold hundreds of transcripts, and a
  // first (cold) pass over all of them at once would hold that many open files.
  const out = [];
  for (const f of files) {
    const fp = path.join(projDir, f);
    let stat;
    try { stat = await fs.stat(fp); } catch { continue; }
    const meta = await extractClaudeTranscriptMeta(fp);
    if (!meta) continue;   // empty/unreadable stub — skip
    out.push({
      session_id: f.replace(/\.jsonl$/, ""),
      cwd,
      agent: "claude",
      name: meta.name || "",
      first_prompt: meta.first_prompt || "",
      last_modified: stat.mtimeMs,
    });
  }
  return out;
}

export async function listCodexChatsForCwd(cwd, opts = {}) {
  const idx = await buildCodexIndex(opts);
  return idx.get(cwd.toLowerCase()) || [];
}

export async function buildCodexIndex(opts = {}) {
  const codexDir = opts.codexDir ?? DEFAULT_CODEX_SESSIONS;
  const cache    = opts.codexCache ?? _defaultCodexCache;
  const ttl      = opts.codexTtlMs ?? CODEX_INDEX_TTL_MS;
  if (cache.built && Date.now() - cache.built < ttl) return cache.byCwd;

  const byCwd = new Map();
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const meta = await extractCodexTranscriptMeta(p);
        if (!meta || !meta.cwd) continue;
        const key = meta.cwd.toLowerCase();
        if (!byCwd.has(key)) byCwd.set(key, []);
        byCwd.get(key).push(meta);
      }
    }
  }
  await walk(codexDir);
  cache.built = Date.now();
  cache.byCwd = byCwd;
  return byCwd;
}

// A short piece of a long string is, in V8, a view that keeps the whole
// original alive. Cached parser state lives as long as the server, so copy.
// UTF-16 round trip: exact, even for half an emoji cut at the slice end.
const own = (s) => Buffer.from(s, "utf16le").toString("utf16le");

// What a Claude transcript tells us, gathered line by line (see
// transcript-scan.js: state is flat, fields are assigned, never mutated).
const claudeParser = {
  init: () => ({
    // How the session was launched: "cli" = an interactive terminal, "sdk-*" =
    // headless (`claude -p`, the Agent SDK — e.g. a bot calling Claude). Every
    // record carries it; the first one is enough.
    entrypoint: "",
    custom: "",        // last {"type":"custom-title"} — the user's /rename
    agentName: "",     // last {"type":"agent-name"} — Claude's own topic name
    firstPrompt: "",
    cwd: "",
    // Real conversation? A transcript with no user/assistant turn (e.g. an
    // abandoned "bridge-session" stub that Claude leaves on disk) should not
    // show up in History as a chat.
    hasMessage: false,
    // Context % comes from the LAST assistant message's `usage` block
    // (= what the model just had in its window).
    lastUsage: null,
    lastModel: "",
  }),
  line(s, line) {
    if (!line || line[0] !== "{") return;
    if (!s.entrypoint && line.includes('"entrypoint"')) {
      try { const o = JSON.parse(line); if (typeof o.entrypoint === "string") s.entrypoint = o.entrypoint; } catch {}
    }
    if (line.includes('"custom-title"')) {
      try { const o = JSON.parse(line); if (o.customTitle) s.custom = o.customTitle; } catch {}
    }
    if (line.includes('"agent-name"')) {
      try { const o = JSON.parse(line); if (o.agentName) s.agentName = o.agentName; } catch {}
    }
    if (!s.firstPrompt && line.includes('"user"')) {
      try {
        const o = JSON.parse(line);
        if (o.type === "user") {
          s.hasMessage = true;
          // user entries carry the cwd directly — reliable source of truth,
          // since reverse-flattening the project dir name loses the
          // distinction between `/` and `-`.
          if (!s.cwd && typeof o.cwd === "string") s.cwd = o.cwd;
          const m = o.message || {};
          let text = "";
          if (typeof m.content === "string") text = m.content;
          else if (Array.isArray(m.content)) {
            const t = m.content.find(b => b && b.type === "text");
            if (t) text = t.text || "";
          }
          s.firstPrompt = own(text.slice(0, 200));
        }
      } catch {}
    }
    if (line.includes('"usage"')) {
      try {
        const o = JSON.parse(line);
        const msg = o.message || {};
        if (o.type === "assistant" && msg.usage) {
          s.hasMessage = true;
          // Claude Code's own notices ("You've hit your session limit", API
          // errors) are assistant messages from the pseudo-model "<synthetic>"
          // with all-zero usage — not a model turn, so not the context reading.
          if (msg.model !== "<synthetic>") {
            s.lastUsage = msg.usage;
            if (msg.model) s.lastModel = msg.model;
          }
        }
      } catch {}
    }
  },
};
const claudeScanCache = createScanCache();

/** { custom, agent } names from a Claude transcript ("" when absent), or null
 *  if it can't be read. Cheap to call often: only new bytes are parsed. */
export async function claudeTranscriptNames(filePath) {
  const r = await scanJsonl(filePath, claudeParser, claudeScanCache);
  return r && { custom: r.state.custom, agent: r.state.agentName };
}

export async function extractClaudeTranscriptMeta(filePath) {
  const r = await scanJsonl(filePath, claudeParser, claudeScanCache);
  if (!r) return null;
  const s = r.state;
  if (!s.hasMessage) return null;   // empty stub — not a real chat
  const out = { name: s.custom, first_prompt: s.firstPrompt, cwd: s.cwd, source: s.entrypoint };
  if (s.lastUsage) {
    out.context_tokens =
        (Number(s.lastUsage.input_tokens) || 0)
      + (Number(s.lastUsage.cache_creation_input_tokens) || 0)
      + (Number(s.lastUsage.cache_read_input_tokens) || 0);
    out.context_limit = modelLimit(s.lastModel);
  }
  return out;
}

// Thread name from <codexHome>/session_index.jsonl. Codex >= ~0.147 records
// renames there (keyed by session id) instead of as in-transcript
// thread_name_updated events. We don't know codexHome here, so walk up from
// the rollout file until we find the index (in prod it's 4 levels up, at
// ~/.codex/; a tmp test dir can drop it right beside the rollout). Append log,
// so the last matching line wins. "" if no index or no match.
const codexIndexCache = new Map();   // index path -> { key, names: Map(id -> name) }

async function codexIndexNames(indexPath) {
  const st = await fs.stat(indexPath);   // throws if absent — caller walks up
  const key = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const hit = codexIndexCache.get(indexPath);
  if (hit && hit.key === key) return hit.names;
  const names = new Map();
  for (const line of (await fs.readFile(indexPath, "utf-8")).split("\n")) {
    const t = line.trim();
    if (!t || t[0] !== "{") continue;
    try {
      const o = JSON.parse(t);
      if (o.id && o.thread_name && String(o.thread_name).trim()) names.set(o.id, String(o.thread_name).trim());
    } catch {}
  }
  codexIndexCache.set(indexPath, { key, names });
  return names;
}

async function codexIndexName(session_id, filePath) {
  let dir = path.dirname(path.resolve(filePath));
  for (let i = 0; i < 8; i++) {
    let names;
    try {
      names = await codexIndexNames(path.join(dir, "session_index.jsonl"));
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;   // hit filesystem root
      dir = parent;
      continue;
    }
    return names.get(session_id) || "";
  }
  return "";
}

const codexParser = {
  init: () => ({
    cwd: "",
    source: "",          // session_meta.source — transport, see below
    originator: "",      // session_meta.originator — who started it
    firstPrompt: "",
    threadName: "",      // last thread_name_updated wins (Codex /rename)
    lastTokenInfo: null, // last event_msg.token_count.info — current context fullness
  }),
  line(s, line) {
    if (!line || line[0] !== "{") return;
    if (!s.cwd && line.includes('"session_meta"')) {
      try {
        const o = JSON.parse(line);
        if (o.type === "session_meta" && o.payload && o.payload.cwd) {
          s.cwd = String(o.payload.cwd).trim();
          // source is "cli" for interactive codex; a string ("exec"/"vscode")
          // for tool-spawned rescue/companion; or an object
          // ({ subagent: { thread_spawn: … } }) for codex's own sub-agent
          // threads. Normalize an object to its top-level key ("subagent") so
          // the value stays a clean, comparable string — anything != "cli"
          // is hidden from History by default.
          const src = o.payload.source;
          if (src != null) {
            s.source = typeof src === "string" ? src.trim() : (Object.keys(src)[0] || "object");
          }
          if (typeof o.payload.originator === "string") s.originator = o.payload.originator.trim();
        }
      } catch {}
    }
    // Older Codex versions stashed cwd inside the env-context user msg.
    if (!s.cwd && line.includes("<cwd>")) {
      const cm = line.match(/<cwd>([^<]+)<\/cwd>/);
      if (cm) s.cwd = own(cm[1].trim());
    }
    if (!s.firstPrompt && line.includes('"user_message"')) {
      try {
        const o = JSON.parse(line);
        if (o.type === "event_msg" && o.payload && o.payload.type === "user_message") {
          s.firstPrompt = own((o.payload.message || "").trim().slice(0, 200));
        }
      } catch {}
    }
    if (line.includes('"thread_name_updated"')) {
      try {
        const o = JSON.parse(line);
        if (o.type === "event_msg" && o.payload && o.payload.type === "thread_name_updated" && o.payload.thread_name) {
          s.threadName = String(o.payload.thread_name).trim();
        }
      } catch {}
    }
    if (line.includes('"token_count"')) {
      try {
        const o = JSON.parse(line);
        if (o.type === "event_msg" && o.payload && o.payload.type === "token_count" && o.payload.info) {
          s.lastTokenInfo = o.payload.info;
        }
      } catch {}
    }
  },
};
const codexScanCache = createScanCache();

export async function extractCodexTranscriptMeta(filePath) {
  // session_id from filename: rollout-…-<UUID>.jsonl. Anchor to UUID
  // format so greedy [0-9a-f-]+ doesn't snag the timestamp prefix
  // ("16-43-37-…").
  const m = path.basename(filePath).match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
  );
  if (!m) return null;
  const session_id = m[1];

  // Line by line (session_meta carries the full Codex system prompt and
  // easily exceeds 64KB), and only the bytes added since the last call.
  const r = await scanJsonl(filePath, codexParser, codexScanCache);
  if (!r) return null;
  const stat = r.st;
  const { cwd, source, originator, firstPrompt, threadName, lastTokenInfo } = r.state;
  if (!cwd) return null;
  const indexName = await codexIndexName(session_id, filePath);
  const out = {
    session_id,
    cwd,
    agent: "codex",
    name: indexName || threadName,
    first_prompt: firstPrompt,
    last_modified: stat.mtimeMs,
    // Who started the session and how — the widget's service filter uses
    // both (see isServiceSession). `originator` is the reliable one: Codex run
    // through the app-server daemon reports source "vscode" even for the
    // user's own TUI tabs. Both empty for old rollouts (stay visible).
    source,
    originator,
  };
  if (lastTokenInfo) {
    const used = lastTokenInfo.last_token_usage?.input_tokens;
    const limit = lastTokenInfo.model_context_window;
    if (used != null && limit) {
      out.context_tokens = Number(used);
      out.context_limit = Number(limit);
    }
  }
  return out;
}
