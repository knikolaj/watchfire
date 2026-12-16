// Incremental, bounded-memory scan of append-only JSONL transcripts.
//
// Transcripts reach hundreds of MB. Reading one whole (readFile + split) holds
// several times its size in memory, and the widget asks again on every hook
// event and every History refresh — that made the server spike past 1.5 GB on
// start and burn CPU all day. Instead: stream the file line by line, and
// remember per path how far we got plus the parser's state. Claude and Codex
// only ever append to a transcript, so when it has grown we parse just the new
// bytes; a file that shrank, was replaced or rewritten in place, or no longer
// has the bytes we stopped at, is parsed again from the start.
//
// A parser is { init(): state, line(state, text): void }. State is a flat
// object: line() assigns fields and never mutates nested values in place. A
// last line without "\n" (possibly still being written) is applied to a copy
// of the state only, so the cached state holds complete lines alone.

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
  // One handle for stat, signature check and read, so they all see one file.
  let fh;
  try { fh = await fs.open(filePath, "r"); } catch { cache.delete(filePath); return null; }
  try {
    const st = await fh.stat();
    let e = cache.get(filePath);
    if (e && e.ino === st.ino && e.size === st.size
        && e.mtimeMs === st.mtimeMs && e.ctimeMs === st.ctimeMs) return { state: e.view, st };
    // Only growth is an append; anything else is parsed from scratch.
    if (e && (e.ino !== st.ino || st.size <= e.size || !(await sigMatches(fh, e)))) e = null;
    if (!e) e = { ino: st.ino, offset: 0, sig: Buffer.alloc(0), state: parser.init() };
    const { consumed, sig, rest } =
      await feedLines(fh, e.offset, st.size, e.sig, (text) => parser.line(e.state, text));
    e.offset += consumed;
    e.sig = sig;
    e.view = rest ? withLine(parser, e.state, rest) : e.state;
    e.size = st.size;
    e.mtimeMs = st.mtimeMs;
    e.ctimeMs = st.ctimeMs;
    cache.set(filePath, e);
    return { state: e.view, st };
  } catch {
    cache.delete(filePath);
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

function withLine(parser, state, text) {
  const view = { ...state };
  parser.line(view, text);
  return view;
}

// The cached signature is the SIG_BYTES bytes we parsed just before `offset`;
// if the file no longer has them there, it was rewritten.
async function sigMatches(fh, e) {
  if (!e.sig.length) return true;
  try {
    const buf = Buffer.alloc(e.sig.length);
    const { bytesRead } = await fh.read(buf, 0, buf.length, e.offset - e.sig.length);
    return bytesRead === buf.length && buf.equals(e.sig);
  } catch {
    return false;
  }
}

// Last SIG_BYTES of `before` followed by `piece`, as an independent copy.
function tailOf(before, piece) {
  if (piece.length >= SIG_BYTES) return Buffer.from(piece.subarray(piece.length - SIG_BYTES));
  const both = Buffer.concat([before, piece]);
  return Buffer.from(both.subarray(Math.max(0, both.length - SIG_BYTES)));
}

/** Feed each "\n"-terminated line of bytes [start, end) to onLine. Returns the
 *  bytes consumed through the last "\n", the signature at that point (from the
 *  bytes actually read; `prevSig` = the bytes just before `start`), and the
 *  unterminated remainder as text. */
async function feedLines(fh, start, end, prevSig, onLine) {
  if (end <= start) return { consumed: 0, sig: prevSig, rest: "" };
  const stream = fh.createReadStream({ start, end: end - 1, highWaterMark: CHUNK, autoClose: false });
  let pending = [];             // chunks of a line that spans reads
  let pendingBytes = 0;
  let read = 0;
  let sig = prevSig;
  let before = prevSig;         // the SIG_BYTES bytes just before the current chunk
  try {
    for await (const chunk of stream) {
      read += chunk.length;
      let pos = 0;
      let nl;
      let lastNl = -1;
      while ((nl = chunk.indexOf(10, pos)) !== -1) {
        if (pending.length) {
          pending.push(chunk.subarray(pos, nl));
          onLine(Buffer.concat(pending).toString("utf8"));
          pending = [];
          pendingBytes = 0;
        } else {
          onLine(chunk.toString("utf8", pos, nl));
        }
        lastNl = nl;
        pos = nl + 1;
      }
      if (lastNl !== -1) sig = tailOf(before, chunk.subarray(0, lastNl + 1));
      if (pos < chunk.length) {
        pending.push(chunk.subarray(pos));
        pendingBytes += chunk.length - pos;
      }
      before = tailOf(before, chunk);
    }
  } finally {
    stream.destroy();
  }
  const rest = pending.length ? Buffer.concat(pending).toString("utf8") : "";
  return { consumed: read - pendingBytes, sig, rest };
}
