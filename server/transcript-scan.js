// Incremental, bounded-memory scan of append-only JSONL transcripts.
//
// Transcripts reach hundreds of MB. Reading one whole (readFile + split) holds
// several times its size in memory, and the widget asks again on every hook
// event and every History refresh — that made the server spike past 1.5 GB on
// start and burn CPU all day. Instead: stream the file line by line, and
// remember per path how far we got plus the parser's state. Claude and Codex
// only ever append to a transcript, so when it has grown we parse just the new
// bytes; a file that shrank, was replaced, or no longer matches the bytes we
// stopped at is parsed again from the start.
//
// A parser is { init(): state, line(state, text): void }. A last line without
// "\n" (possibly still being written) is fed too, but the next scan feeds it
// again once complete, so line() must be idempotent per line: "first wins" or
// "last wins" fields, never counters.

import fs from "node:fs/promises";
import { createReadStream } from "node:fs";

const SIG_BYTES = 64;           // bytes just before the resume point, to spot a rewrite
const CHUNK = 256 * 1024;

export function createScanCache() { return new Map(); }

// One scan per file at a time: a second caller waits for the running one
// instead of feeding the same bytes into the same state twice.
const inflight = new WeakMap();   // cache -> Map(path -> Promise)

/** Scan `filePath` with `parser`, reusing `cache` (one cache per parser).
 *  Returns { state, st } — treat state as read-only — or null if unreadable. */
export function scanJsonl(filePath, parser, cache) {
  let running = inflight.get(cache);
  if (!running) inflight.set(cache, (running = new Map()));
  const busy = running.get(filePath);
  if (busy) return busy;
  const p = scanOnce(filePath, parser, cache).finally(() => running.delete(filePath));
  running.set(filePath, p);
  return p;
}

async function scanOnce(filePath, parser, cache) {
  let st;
  try { st = await fs.stat(filePath); } catch { cache.delete(filePath); return null; }
  let e = cache.get(filePath);
  if (e && (e.ino !== st.ino || st.size < e.offset)) e = null;
  if (e && e.size === st.size && e.mtimeMs === st.mtimeMs) return { state: e.state, st };
  if (e && !(await sigMatches(filePath, e))) e = null;
  if (!e) e = { ino: st.ino, offset: 0, sig: null, state: parser.init() };
  try {
    const start = e.offset;
    e.offset = start + await feedLines(filePath, start, st.size, (text) => parser.line(e.state, text));
    e.sig = await readSig(filePath, e.offset);
  } catch {
    cache.delete(filePath);
    return null;
  }
  e.size = st.size;
  e.mtimeMs = st.mtimeMs;
  cache.set(filePath, e);
  return { state: e.state, st };
}

async function readSig(filePath, offset) {
  const start = Math.max(0, offset - SIG_BYTES);
  if (offset === start) return Buffer.alloc(0);
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(offset - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function sigMatches(filePath, e) {
  try { return (await readSig(filePath, e.offset)).equals(e.sig); }
  catch { return false; }
}

/** Feed each line of bytes [start, end) to onLine. Returns the bytes consumed
 *  through the last "\n"; a trailing fragment is fed but not counted. */
async function feedLines(filePath, start, end, onLine) {
  if (end <= start) return 0;
  const stream = createReadStream(filePath, { start, end: end - 1, highWaterMark: CHUNK });
  let pending = [];             // chunks of a line that spans reads
  let pendingBytes = 0;
  let read = 0;
  try {
    for await (const chunk of stream) {
      read += chunk.length;
      let pos = 0;
      let nl;
      while ((nl = chunk.indexOf(10, pos)) !== -1) {
        if (pending.length) {
          pending.push(chunk.subarray(pos, nl));
          onLine(Buffer.concat(pending).toString("utf8"));
          pending = [];
          pendingBytes = 0;
        } else {
          onLine(chunk.toString("utf8", pos, nl));
        }
        pos = nl + 1;
      }
      if (pos < chunk.length) {
        pending.push(chunk.subarray(pos));
        pendingBytes += chunk.length - pos;
      }
    }
  } finally {
    stream.destroy();
  }
  if (pending.length) onLine(Buffer.concat(pending).toString("utf8"));
  return read - pendingBytes;
}
