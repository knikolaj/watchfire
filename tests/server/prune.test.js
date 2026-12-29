// UC-3.1 (boot prune) + UC-3.2 (closed-terminal prune).
//
// Both prune functions accept their dependencies via opts so we can
// drive them from tests with a tmp state dir, a fixed boot-time, and a
// fake liveness function — no real /proc or kernel involvement.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import os from "node:os";

import {
  prePruneBoot,
  pruneOrphanedSessions,
  pruneSupersededSessions,
  isClaudeProcessAlive,
  isSessionHost,
  holdsFileOpen,
  getSystemBootTimeSec,
} from "../../server/prune.js";

async function tmpDir(label) {
  return await fs.mkdtemp(path.join(os.tmpdir(), `wf-${label}-`));
}

async function writeState(dir, name, body) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.json`), JSON.stringify(body));
}

async function listSessionIds(dir) {
  return (await fs.readdir(dir)).filter(f => f.endsWith(".json"))
    .map(f => f.slice(0, -5)).sort();
}

// --- prePruneBoot ----------------------------------------------------------

test("prePruneBoot deletes files whose last_event_at is < bootTime", async () => {
  const dir = await tmpDir("prune-boot");
  const boot = 1_000_000;
  await writeState(dir, "old",   { last_event_at: boot - 100 });
  await writeState(dir, "new",   { last_event_at: boot + 50  });
  await writeState(dir, "zero",  { last_event_at: 0          });
  await writeState(dir, "fresh", { last_event_at: boot + 999 });

  const removed = await prePruneBoot(dir, { bootTime: boot });
  assert.equal(removed, 2);
  assert.deepEqual(await listSessionIds(dir), ["fresh", "new"]);
});

test("prePruneBoot does nothing when bootTime is 0 (non-Linux)", async () => {
  const dir = await tmpDir("prune-no-boot");
  await writeState(dir, "anything", { last_event_at: 1 });
  const removed = await prePruneBoot(dir, { bootTime: 0 });
  assert.equal(removed, 0);
  assert.equal((await listSessionIds(dir)).length, 1);
});

test("prePruneBoot skips malformed json files", async () => {
  const dir = await tmpDir("prune-malformed");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "bad.json"), "not json {");
  await writeState(dir, "good", { last_event_at: 0 });
  const removed = await prePruneBoot(dir, { bootTime: 999 });
  assert.equal(removed, 1);                                  // good was old
  assert.deepEqual(await listSessionIds(dir), ["bad"]);     // malformed left alone
});

test("prePruneBoot trusts the boot id over a drifted boot time", async () => {
  // WSL after a sleep: btime has crept past sessions that are still running.
  const dir = await tmpDir("prune-boot-id");
  const boot = 1_000_000;
  await writeState(dir, "live-quiet", { last_event_at: boot - 100, boot_id: "this-boot" });
  await writeState(dir, "leftover",   { last_event_at: boot + 50,  boot_id: "earlier-boot" });
  await writeState(dir, "legacy-old", { last_event_at: boot - 100 });

  const reasons = [];
  const removed = await prePruneBoot(dir, {
    bootTime: boot, bootId: "this-boot",
    onRemove: (s, why) => reasons.push(why),
  });
  assert.equal(removed, 2);
  assert.deepEqual(await listSessionIds(dir), ["live-quiet"]);
  assert.equal(reasons.length, 2, "each removal is reported with a reason");
});

test("prune functions report what they removed and why", async () => {
  const dir = await tmpDir("prune-reasons");
  await writeState(dir, "dead", { session_id: "dead", pid: 111, last_event_at: 1 });
  const seen = [];
  await pruneOrphanedSessions(dir, {
    isAlive: () => false, isHost: () => false,
    onRemove: (s, why) => seen.push([s.session_id, why]),
  });
  assert.deepEqual(seen, [["dead", "process 111 is gone"]]);
});

// --- isClaudeProcessAlive --------------------------------------------------

test("isClaudeProcessAlive — alive claude/codex/node returns true", () => {
  const fakeRead = (pid) => {
    if (pid === 1) return "claude --resume";
    if (pid === 2) return "node /path/to/codex";
    if (pid === 3) return "/path/codex";
    return null;
  };
  assert.equal(isClaudeProcessAlive(1, fakeRead), true);
  assert.equal(isClaudeProcessAlive(2, fakeRead), true);
  assert.equal(isClaudeProcessAlive(3, fakeRead), true);
});

test("isClaudeProcessAlive — pid not found returns false", () => {
  const fakeRead = () => null;
  assert.equal(isClaudeProcessAlive(99999, fakeRead), false);
});

test("isClaudeProcessAlive — pid reused by unrelated process returns false", () => {
  // PID exists but cmdline is bash, not claude/codex/node — must NOT
  // be treated as a live agent (defends against PID reuse).
  const fakeRead = () => "/usr/bin/bash";
  assert.equal(isClaudeProcessAlive(1234, fakeRead), false);
});

test("isClaudeProcessAlive — null pid returns null (legacy file marker)", () => {
  assert.equal(isClaudeProcessAlive(null), null);
  assert.equal(isClaudeProcessAlive(undefined), null);
  assert.equal(isClaudeProcessAlive(0), null);
});

// --- pruneOrphanedSessions -------------------------------------------------

test("pruneOrphanedSessions removes files whose pid is dead", async () => {
  const dir = await tmpDir("prune-orphan");
  await writeState(dir, "alive",   { pid: 100 });
  await writeState(dir, "dead",    { pid: 200 });
  await writeState(dir, "reused",  { pid: 300 });
  await writeState(dir, "no-pid",  { /* no pid — legacy file */ });

  const isAlive = (pid) => {
    if (pid === 100) return true;
    if (pid === 200) return false;
    if (pid === 300) return false;     // pid reused by something else
    return null;
  };

  const removed = await pruneOrphanedSessions(dir, { isAlive });
  assert.equal(removed, 2);
  assert.deepEqual(await listSessionIds(dir), ["alive", "no-pid"]);
});

test("pruneOrphanedSessions ignores malformed json files", async () => {
  const dir = await tmpDir("prune-orphan-bad");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "bad.json"), "{");
  const removed = await pruneOrphanedSessions(dir, { isAlive: () => true });
  assert.equal(removed, 0);
});

test("pruneOrphanedSessions handles missing state dir gracefully", async () => {
  const removed = await pruneOrphanedSessions("/no/such/dir", { isAlive: () => true });
  assert.equal(removed, 0);
});

// --- getSystemBootTimeSec --------------------------------------------------

test("getSystemBootTimeSec parses /proc/stat btime line", async () => {
  // Build a synthetic /proc/stat-like file.
  const dir = await tmpDir("proc-stat");
  const fp = path.join(dir, "stat");
  await fs.writeFile(fp,
    "cpu  1 2 3 4 5\n" +
    "intr 100 200\n" +
    "btime 1700000000\n" +
    "processes 12345\n"
  );
  assert.equal(getSystemBootTimeSec(fp), 1_700_000_000);
});

test("getSystemBootTimeSec returns 0 when file is missing", () => {
  assert.equal(getSystemBootTimeSec("/no/such/file"), 0);
});

// --- pruneSupersededSessions ----------------------------------------------

test("pruneSupersededSessions keeps the freshest state file per pid", async () => {
  const dir = await tmpDir("prune-super");
  // One terminal (pid 100): a claude /resume stub, then the resumed session.
  await writeState(dir, "stub",     { pid: 100, last_event_at: 10, name: null,   status: "idle" });
  await writeState(dir, "resumed",  { pid: 100, last_event_at: 50, name: "Real", status: "working" });
  // A different live terminal (pid 200) — untouched.
  await writeState(dir, "other",    { pid: 200, last_event_at: 30, name: "Other" });
  // No pid — left alone (prePruneBoot's job).
  await writeState(dir, "nopid",    { last_event_at: 5 });

  const removed = await pruneSupersededSessions(dir);
  assert.equal(removed, 1);
  assert.deepEqual(await listSessionIds(dir), ["nopid", "other", "resumed"]);
});

test("pruneSupersededSessions is a no-op when every pid is unique", async () => {
  const dir = await tmpDir("prune-super-noop");
  await writeState(dir, "a", { pid: 1, last_event_at: 10 });
  await writeState(dir, "b", { pid: 2, last_event_at: 20 });
  const removed = await pruneSupersededSessions(dir);
  assert.equal(removed, 0);
  assert.deepEqual(await listSessionIds(dir), ["a", "b"]);
});

// --- session hosts (Codex app-server daemon) -------------------------------
// Codex can run every session inside one `codex app-server` daemon, so all of
// them record the daemon's pid. "One pid = one tab" no longer holds there.

const HOST = 500;
const isHostPid = (pid) => pid === HOST;

test("isSessionHost recognises a codex app-server daemon by its cmdline", () => {
  const cmd = { 500: "codex\0app-server\0--listen\0unix://", 7: "claude\0--resume" };
  const read = (pid) => cmd[pid] ?? null;
  assert.equal(isSessionHost(500, read), true);
  assert.equal(isSessionHost(7, read), false);
  assert.equal(isSessionHost(9, read), false, "missing process");
  assert.equal(isSessionHost(null, read), false);
});

test("holdsFileOpen matches an exact open-file target", () => {
  const fds = { 500: ["/dev/null", "/r/rollout-a.jsonl"] };
  const read = (pid) => fds[pid] ?? [];
  assert.equal(holdsFileOpen(500, "/r/rollout-a.jsonl", read), true);
  assert.equal(holdsFileOpen(500, "/r/rollout-b.jsonl", read), false);
  assert.equal(holdsFileOpen(500, undefined, read), false, "no transcript recorded");
});

test("pruneSupersededSessions leaves every session on a session host alone", async () => {
  const dir = await tmpDir("prune-host-sup");
  await writeState(dir, "c1", { pid: HOST, last_event_at: 100 });
  await writeState(dir, "c2", { pid: HOST, last_event_at: 200 });
  await writeState(dir, "c3", { pid: HOST, last_event_at: 300 });
  const n = await pruneSupersededSessions(dir, { isHost: isHostPid });
  assert.equal(n, 0);
  assert.deepEqual(await listSessionIds(dir), ["c1", "c2", "c3"]);
});

test("pruneSupersededSessions still dedups an ordinary pid next to a host", async () => {
  const dir = await tmpDir("prune-host-mixed");
  await writeState(dir, "stub",  { pid: 7,    last_event_at: 100 });
  await writeState(dir, "live",  { pid: 7,    last_event_at: 200 });
  await writeState(dir, "cdx-a", { pid: HOST, last_event_at: 100 });
  await writeState(dir, "cdx-b", { pid: HOST, last_event_at: 200 });
  await pruneSupersededSessions(dir, { isHost: isHostPid });
  assert.deepEqual(await listSessionIds(dir), ["cdx-a", "cdx-b", "live"]);
});

test("pruneOrphanedSessions drops a host session whose rollout the host no longer holds", async () => {
  const dir = await tmpDir("prune-host-orphan");
  const now = 10_000;
  const old = now - 3600;
  await writeState(dir, "open",   { pid: HOST, last_event_at: old, transcript_path: "/r/open.jsonl" });
  await writeState(dir, "closed", { pid: HOST, last_event_at: old, transcript_path: "/r/closed.jsonl" });
  await writeState(dir, "fresh",  { pid: HOST, last_event_at: now - 30, transcript_path: "/r/new.jsonl" });
  const n = await pruneOrphanedSessions(dir, {
    now,
    isAlive: () => true,                       // the daemon itself never dies
    isHost: isHostPid,
    holdsOpen: (pid, f) => f === "/r/open.jsonl",
  });
  assert.equal(n, 1);
  // "fresh" survives on the start-up grace even though its rollout isn't open yet.
  assert.deepEqual(await listSessionIds(dir), ["fresh", "open"]);
});

test("pruneOrphanedSessions drops a quiet session whose folder is gone, never a busy one", async () => {
  const dir = await tmpDir("prune-folder-gone");
  const base = { pid: 7, last_event_at: 1 };
  await writeState(dir, "done-gone", { ...base, session_id: "done-gone", cwd: "/w/foo-t34", status: "done" });
  await writeState(dir, "busy-gone", { ...base, session_id: "busy-gone", cwd: "/w/foo-t35", status: "working" });
  await writeState(dir, "wait-gone", { ...base, session_id: "wait-gone", cwd: "/w/foo-t36", status: "waiting_input" });
  await writeState(dir, "done-here", { ...base, session_id: "done-here", cwd: "/p/foo", status: "done" });
  const reasons = [];
  await pruneOrphanedSessions(dir, {
    isAlive: () => true, isHost: () => false,
    cwdExists: (p) => p === "/p/foo",
    onRemove: (s, why) => reasons.push([s.session_id, why]),
  });
  assert.deepEqual(await listSessionIds(dir), ["busy-gone", "done-here", "wait-gone"]);
  assert.deepEqual(reasons, [["done-gone", "its folder /w/foo-t34 no longer exists"]]);
});

test("pruneStaleTemps removes only old hook temp files", async () => {
  const { pruneStaleTemps } = await import("../../server/prune.js");
  const dir = fssync.mkdtempSync(path.join(os.tmpdir(), "wf-tmp-"));
  const old = path.join(dir, "a.json.123.tmp");
  const fresh = path.join(dir, "b.json.456.tmp");
  const state = path.join(dir, "a.json");
  for (const f of [old, fresh, state]) fssync.writeFileSync(f, "{}");
  const hourAgo = new Date(Date.now() - 3600_000);
  fssync.utimesSync(old, hourAgo, hourAgo);
  fssync.utimesSync(state, hourAgo, hourAgo);
  assert.equal(await pruneStaleTemps(dir), 1);
  assert.deepEqual(fssync.readdirSync(dir).sort(), ["a.json", "b.json.456.tmp"]);
});
