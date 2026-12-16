// Incremental transcript scan: parse each byte once, re-parse from scratch
// whenever the file is not a plain append of what we saw.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createScanCache, scanJsonl } from "../../server/transcript-scan.js";
import { extractClaudeTranscriptMeta, claudeTranscriptNames } from "../../server/chats.js";

function tmpFile(name = "t.jsonl") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-scan-"));
  return path.join(dir, name);
}

// Records every line it is fed; `last` is a last-wins field. Assigns, never
// mutates (the scanner applies an unterminated line to a shallow copy).
const spy = {
  init: () => ({ fed: [], last: "" }),
  line(s, text) { s.fed = [...s.fed, text]; if (text) s.last = text; },
};

test("first scan feeds every line; an unchanged file is not read again", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "a\nb\n");
  const cache = createScanCache();
  const r1 = await scanJsonl(f, spy, cache);
  assert.deepEqual(r1.state.fed, ["a", "b"]);
  const r2 = await scanJsonl(f, spy, cache);
  assert.deepEqual(r2.state.fed, ["a", "b"], "nothing re-fed");
});

test("an append feeds only the new lines", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "a\nb\n");
  const cache = createScanCache();
  await scanJsonl(f, spy, cache);
  fs.appendFileSync(f, "c\n");
  const r = await scanJsonl(f, spy, cache);
  assert.deepEqual(r.state.fed, ["a", "b", "c"]);
  assert.equal(r.state.last, "c");
});

test("a last line without newline shows in the result but never enters the cached state", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "a\npart");
  const cache = createScanCache();
  const r1 = await scanJsonl(f, spy, cache);
  assert.deepEqual(r1.state.fed, ["a", "part"]);
  const again = await scanJsonl(f, spy, cache);
  assert.deepEqual(again.state.fed, ["a", "part"], "unchanged file: same view");
  fs.appendFileSync(f, "ial\nz\n");
  const r2 = await scanJsonl(f, spy, cache);
  assert.deepEqual(r2.state.fed, ["a", "partial", "z"]);
  assert.equal(r2.state.last, "z");
});

test("a same-size rewrite in place is parsed from scratch, even with the tail unchanged", async () => {
  const f = tmpFile();
  const tail = "z".repeat(100) + "\n";      // longer than the signature window
  fs.writeFileSync(f, "alpha\n" + tail);
  const cache = createScanCache();
  await scanJsonl(f, spy, cache);
  fs.writeFileSync(f, "bravo\n" + tail);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(f, later, later);
  const r = await scanJsonl(f, spy, cache);
  assert.deepEqual(r.state.fed, ["bravo", tail.trimEnd()]);
});

test("a longer rewrite that changes bytes inside the signature window is parsed from scratch", async () => {
  const f = tmpFile();
  const pad = "p".repeat(100);
  fs.writeFileSync(f, `one\n${pad}\n`);
  const cache = createScanCache();
  await scanJsonl(f, spy, cache);
  fs.writeFileSync(f, `two\n${pad.slice(0, 50)}X${pad.slice(51)}\nmore\n`);
  const r = await scanJsonl(f, spy, cache);
  assert.equal(r.state.fed[0], "two");
  assert.equal(r.state.fed.length, 3);
});

test("a rewritten file (same inode, longer, different bytes) is parsed from scratch", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "old1\nold2\n");
  const cache = createScanCache();
  await scanJsonl(f, spy, cache);
  fs.writeFileSync(f, "new1\nnew2\nnew3\n");
  const r = await scanJsonl(f, spy, cache);
  assert.deepEqual(r.state.fed, ["new1", "new2", "new3"]);
});

test("a shrunk file is parsed from scratch", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "aaaa\nbbbb\n");
  const cache = createScanCache();
  await scanJsonl(f, spy, cache);
  fs.writeFileSync(f, "c\n");
  const r = await scanJsonl(f, spy, cache);
  assert.deepEqual(r.state.fed, ["c"]);
});

test("a line longer than one read chunk arrives whole, multibyte text intact", async () => {
  const f = tmpFile();
  const long = "я".repeat(400_000);   // 800 KB of 2-byte chars, spans several chunks
  fs.writeFileSync(f, `x\n${long}\ny\n`);
  const r = await scanJsonl(f, spy, createScanCache());
  assert.equal(r.state.fed.length, 3);
  assert.equal(r.state.fed[1], long);
  assert.equal(r.state.fed[2], "y");
});

test("concurrent scans of one file share a single pass", async () => {
  const f = tmpFile();
  fs.writeFileSync(f, "a\nb\n");
  const cache = createScanCache();
  const [r1, r2] = await Promise.all([scanJsonl(f, spy, cache), scanJsonl(f, spy, cache)]);
  assert.equal(r1, r2);
  assert.deepEqual(r1.state.fed, ["a", "b"]);
});

test("a missing file gives null", async () => {
  assert.equal(await scanJsonl(tmpFile("absent.jsonl"), spy, createScanCache()), null);
});

test("Claude meta follows a growing transcript: rename and context update", async () => {
  const f = tmpFile();
  const user = { type: "user", cwd: "/w/p", message: { content: "hello there" } };
  const asst = (n) => ({ type: "assistant", message: { model: "claude-opus-4-7", usage: { input_tokens: n } } });
  fs.writeFileSync(f, [user, asst(100)].map(o => JSON.stringify(o)).join("\n") + "\n");
  const m1 = await extractClaudeTranscriptMeta(f);
  assert.equal(m1.first_prompt, "hello there");
  assert.equal(m1.context_tokens, 100);
  assert.equal(m1.name, "");

  fs.appendFileSync(f, [
    { type: "agent-name", agentName: "auto topic" },
    { type: "custom-title", customTitle: "My task" },
    asst(250),
  ].map(o => JSON.stringify(o)).join("\n") + "\n");
  const m2 = await extractClaudeTranscriptMeta(f);
  assert.equal(m2.name, "My task");
  assert.equal(m2.context_tokens, 250);
  assert.equal(m2.first_prompt, "hello there", "first prompt stays the first");
  assert.deepEqual(await claudeTranscriptNames(f), { custom: "My task", agent: "auto topic" });
});
