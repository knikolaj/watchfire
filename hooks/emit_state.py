#!/usr/bin/env python3
"""
Hook for Claude Code & Codex CLI: emit per-session state to
~/.watchfire/sessions/<session_id>.json

Reads hook payload from stdin, merges into existing state file, writes atomically.

Usage in hook config:
  command = "/path/emit_state.py --agent claude"   (default)
  command = "/path/emit_state.py --agent codex"

Status mapping (event -> status):
  SessionStart                        -> idle
  UserPromptSubmit                    -> working
  Notification | PermissionRequest    -> waiting_input
  Stop                                -> done
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

STATE_DIR = Path.home() / ".watchfire" / "sessions"

EVENT_TO_STATUS = {
    "SessionStart":      "idle",
    "UserPromptSubmit":  "working",
    "PreToolUse":        "working",         # tool starts after permission cleared
    "Notification":      "waiting_input",   # Claude
    "PermissionRequest": "waiting_input",   # Codex
    "Stop":              "done",
}

# High-frequency events where we skip transcript parsing entirely — they fire
# many times per session and only need to update the status/timestamp. The
# transcript hasn't materially changed since the last UserPromptSubmit/Stop.
LIGHT_EVENTS = {"PreToolUse", "PostToolUse"}

# Claude Code writes its own notices into the transcript as assistant messages
# from this pseudo-model ("You've hit your session limit", API errors), with an
# all-zero `usage` block. They are not model turns: reading one as "the last
# assistant message" reported 0% context and a bogus model until the next real
# reply.
SYNTHETIC_MODEL = "<synthetic>"

# Approximate context-window sizes by model id (used when transcript doesn't
# carry the limit itself, e.g. Claude). Codex transcripts include
# `model_context_window` directly so this fallback isn't consulted there.
MODEL_LIMITS = {
    # Claude 4.6+ and the Claude 5 family are 1M context; older 4.x and Haiku
    # stay at 200K.
    "claude-fable-5":    1_000_000,
    "claude-opus-5":     1_000_000,
    "claude-sonnet-5":   1_000_000,
    "claude-opus-4-8":   1_000_000,
    "claude-opus-4-7":   1_000_000,
    "claude-opus-4-6":   1_000_000,
    "claude-sonnet-4-6": 1_000_000,
    "claude-haiku-4-5":    200_000,
    "claude-opus-4":       200_000,  # 4.0 / 4.1 / 4.5
    "claude-sonnet-4":     200_000,  # 4.0 / 4.5
    # OpenAI / Codex (only used as a last-resort fallback)
    "gpt-5":               400_000,
}


def boot_id() -> str | None:
    """The kernel's id for the current boot. Stamped into the state file so the
    server can tell a leftover from an earlier boot without comparing times
    (boot time drifts under WSL whenever the host sleeps)."""
    try:
        with open("/proc/sys/kernel/random/boot_id") as f:
            return f.read().strip() or None
    except OSError:
        return None


def worktree_root(cwd: str) -> str | None:
    """Main checkout of the git worktree containing `cwd`, or None.

    Parallel agent tasks often run in their own worktree outside the project
    (~/worktrees/foo-t35); its `.git` file reads
    "gitdir: <main>/.git/worktrees/<name>". Recorded while the worktree exists,
    so the session keeps its project after the task's worktree is removed.
    Mirrors server/worktree.js."""
    if not cwd or not os.path.isabs(cwd):
        return None
    d = cwd
    for _ in range(8):
        git = os.path.join(d, ".git")
        try:
            if os.path.isdir(git):
                return None
            with open(git) as f:
                m = re.search(r"^gitdir:\s*(.+?)/\.git/worktrees/[^/\n]+\s*$", f.read(), re.M)
            return m.group(1) if m else None
        except OSError:
            pass
        up = os.path.dirname(d)
        if up == d:
            return None
        d = up
    return None


def find_agent_pid() -> int:
    """Walk up the process tree from our parent until we hit the claude/codex
    CLI. The hook is spawned via `sh -c "/path/emit_state.py …"`, so
    `os.getppid()` returns the (very short-lived) shell. Recording that PID
    means watchfire's pid-liveness sweep deletes the session a few
    seconds later. We instead want the agent CLI's PID — Node sets
    PR_SET_NAME so /proc/<pid>/comm is literally "claude" or "codex"."""
    pid = os.getppid()
    for _ in range(8):
        try:
            with open(f"/proc/{pid}/comm") as f:
                comm = f.read().strip()
            if comm in ("claude", "codex"):
                return pid
            with open(f"/proc/{pid}/status") as f:
                ppid = 0
                for line in f:
                    if line.startswith("PPid:"):
                        ppid = int(line.split()[1])
                        break
            if ppid <= 1:
                return pid
            pid = ppid
        except (OSError, ValueError):
            return os.getppid()
    return os.getppid()


def agent_tty(pid) -> str | None:
    """Resolve the terminal device the agent CLI (pid) is attached to.

    The hook runs without a controlling terminal, so /dev/tty is unusable
    (ENXIO). The agent CLI, however, still has the terminal on its stdio, so
    follow one of its fds to the pts and return that path. Only real terminal
    devices are accepted — a redirected fd (log file, pipe) is skipped so we
    never spray OSC escapes into a file. None if nothing usable is found.
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    for fd in (0, 1, 2):
        try:
            dev = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if dev.startswith("/dev/pts/") or (dev.startswith("/dev/tty") and dev != "/dev/tty"):
            return dev
    return None


def model_limit(model: str) -> int:
    if not model:
        return 200_000
    # Longest-prefix match so claude-opus-4-7 wins over claude-opus-4.
    for key in sorted(MODEL_LIMITS, key=len, reverse=True):
        if model.startswith(key):
            return MODEL_LIMITS[key]
    return 200_000


def model_label(model: str) -> str:
    """Short human label for a model id, for terminal tab titles:
    claude-opus-4-8 -> "Opus 4.8", claude-fable-5 -> "Fable 5",
    gpt-5.5(-codex) -> "GPT-5.5". Empty for no model; unknown -> as-is."""
    if not model:
        return ""
    m = re.match(r"^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?", model)
    if m:
        fam = m.group(1).capitalize()
        ver = f"{m.group(2)}.{m.group(3)}" if m.group(3) else m.group(2)
        return f"{fam} {ver}"
    m = re.match(r"^gpt-([0-9.]+)", model, re.IGNORECASE)
    if m:
        return f"GPT-{m.group(1)}"
    return model


def terminal_title(base: str, model: str, status: str) -> str:
    """Compose the OSC terminal-tab title.

    Base name, then the model in parens ("Health (Opus 4.8)"), then — only
    while `working` — a leading yellow dot ("🟡 Health (Opus 4.8)"). Every
    other status means the session wants your attention, so we leave those
    clean: the *absence* of the dot is itself the "your turn" signal.
    """
    title = base or ""
    label = model_label(model or "")
    if title and label:
        title = f"{title} ({label})"
    if title and status == "working":
        title = f"🟡 {title}"
    return title


# --- Transcript scanning ------------------------------------------------------
#
# Transcripts reach hundreds of MB (one Claude session hit 811 MB). Reading one
# whole on every prompt took ~19 s and 7.5 GB there, past the agent's 30 s hook
# timeout. So the hook reads line by line (memory stays at the longest line),
# and remembers in the state file (`_scan`) how far it got: transcripts are
# append-only, so the next event parses only what was appended. A replaced,
# shrunk or rewritten file (checked by the bytes just before the resume point)
# is read again from the start.
#
# A last line without "\n" may still be being written: it is parsed, but not
# counted as read, so the next run parses it again once complete. Every field
# below is "first wins" or "last wins", so a line seen twice changes nothing.

SCAN_SIG_BYTES = 64


def _resume_point(f, path: str, size: int, ino: int, prev) -> tuple[int, bytes]:
    """(offset, signature) to continue from, or (0, b"") — for anything off
    about `prev`: another file, a shrink, bytes that changed, or a record that
    is malformed (an old or hand-edited state file)."""
    try:
        if not (isinstance(prev, dict) and prev.get("path") == path and prev.get("ino") == ino):
            return 0, b""
        offset, sig = prev.get("offset"), bytes.fromhex(prev.get("sig"))
        if not (isinstance(offset, int) and len(sig) <= offset <= size and sig):
            return 0, b""
        f.seek(offset - len(sig))
        return (offset, sig) if f.read(len(sig)) == sig else (0, b"")
    except (TypeError, ValueError, OSError):
        return 0, b""


def scan_transcript(path: str, prev: dict | None, on_line) -> dict | None:
    """Feed each line (bytes) appended to `path` since the `prev` scan record
    to on_line; return the new record, or None if the file can't be read.
    A line on_line can't handle is skipped, so one odd record doesn't stop
    every later event at the same place."""
    try:
        f = open(path, "rb")
    except OSError:
        return None
    with f:
        try:
            st = os.fstat(f.fileno())
            offset, tail = _resume_point(f, path, st.st_size, st.st_ino, prev)
            f.seek(offset)
            done = offset
            for line in f:
                try:
                    on_line(line)
                except Exception:
                    pass
                if not line.endswith(b"\n"):
                    break           # unterminated last line: not counted as read
                done += len(line)
                tail = line[-SCAN_SIG_BYTES:] if len(line) >= SCAN_SIG_BYTES \
                    else (tail + line)[-SCAN_SIG_BYTES:]
        except (OSError, ValueError):
            return None
    return {"path": path, "ino": st.st_ino, "offset": done, "sig": tail.hex()}


def _loads(line: bytes):
    try:
        return json.loads(line)
    except (ValueError, UnicodeDecodeError):
        return None


CANDIDATES = 16


def _newest(lines: list[bytes], parse):
    """parse() of the newest line it accepts, or None."""
    for raw in reversed(lines):
        try:
            got = parse(raw)
        except Exception:
            got = None
        if got:
            return got
    return None


def _keep_newest(lines: list[bytes], line: bytes, parse) -> list[bytes]:
    """Candidate lines for a "last wins" field, parsed only at the end so a
    long scan doesn't json-parse every turn. When the list fills up, it
    shrinks to the newest line that parses — never drops the answer."""
    lines = lines + [line]
    if len(lines) > CANDIDATES:
        for raw in reversed(lines):
            try:
                ok = parse(raw)
            except Exception:
                ok = None
            if ok:
                return [raw]
        return []
    return lines


class ClaudeTranscript:
    """What the hook takes from a Claude transcript: the latest /rename
    (`custom-title`), the first user prompt, and the last real assistant turn
    (its `usage` = context fullness, its `model`)."""

    def __init__(self, want_first: bool = True):
        self.title: str | None = None
        self.first: str | None = None
        self.want_first = want_first
        self._turns: list[bytes] = []   # candidates for the last real turn

    def line(self, line: bytes) -> None:
        if not line.startswith(b"{"):
            return
        if b'"custom-title"' in line:
            obj = _loads(line)
            t = obj.get("customTitle") if isinstance(obj, dict) and obj.get("type") == "custom-title" else None
            if isinstance(t, str) and t:
                self.title = t
        if self.want_first and self.first is None and b'"user"' in line:
            obj = _loads(line)
            if isinstance(obj, dict) and obj.get("type") == "user":
                msg = obj.get("message") or {}
                content = msg.get("content") if isinstance(msg, dict) else None
                # content is sometimes a string, sometimes a list of blocks.
                if isinstance(content, str):
                    self.first = content[:500]
                elif isinstance(content, list):
                    for blk in content:
                        if isinstance(blk, dict) and blk.get("type") == "text":
                            self.first = (blk.get("text") or "")[:500]
                            break
        if b'"usage"' in line and b'"assistant"' in line:
            self._turns = _keep_newest(self._turns, line, self._real_turn)

    @staticmethod
    def _real_turn(raw: bytes) -> tuple[dict, str] | None:
        """(usage, model) if `raw` is a real model turn — not a `<synthetic>`
        notice (see SYNTHETIC_MODEL)."""
        obj = _loads(raw)
        msg = obj.get("message") if isinstance(obj, dict) else None
        if not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict) or not msg["usage"]:
            return None
        if msg.get("model") == SYNTHETIC_MODEL:
            return None
        return msg["usage"], msg.get("model") or ""

    def last_turn(self) -> tuple[dict, str] | None:
        return _newest(self._turns, self._real_turn)

    def usage(self) -> tuple[int, int] | None:
        turn = self.last_turn()
        if not turn:
            return None
        u, model = turn
        # Context "fullness" = input portion of the last assistant turn (= what
        # the model just had in its window), not the output it produced.
        try:
            used = (
                int(u.get("input_tokens") or 0)
                + int(u.get("cache_creation_input_tokens") or 0)
                + int(u.get("cache_read_input_tokens") or 0)
            )
        except (TypeError, ValueError):
            return None
        return used, model_limit(model if isinstance(model, str) else "")

    def model(self) -> str | None:
        turn = self.last_turn()
        return turn[1] if turn and isinstance(turn[1], str) and turn[1] else None


class CodexTranscript:
    """What the hook takes from a Codex rollout: the latest in-transcript
    rename (`thread_name_updated`), the latest model (`turn_context`), the
    first real user prompt, and the latest `token_count` (context fullness)."""

    def __init__(self, want_first: bool = True):
        self.thread_name: str | None = None
        self.first: str | None = None
        self.want_first = want_first
        self._contexts: list[bytes] = []
        self._counts: list[bytes] = []

    def line(self, line: bytes) -> None:
        if not line.startswith(b"{"):
            return
        if b'"thread_name_updated"' in line:
            obj = _loads(line)
            payload = (obj.get("payload") or {}) if isinstance(obj, dict) else {}
            n = payload.get("thread_name") if payload.get("type") == "thread_name_updated" else None
            if isinstance(n, str) and n.strip():
                self.thread_name = n.strip()
        # Codex writes the user's text twice: as a `response_item` (which also
        # carries the synthetic <environment_context> prelude) and as an
        # `event_msg` of type user_message (the text alone) — take the latter.
        if self.want_first and self.first is None and b'"user_message"' in line:
            obj = _loads(line)
            payload = (obj.get("payload") or {}) if isinstance(obj, dict) else {}
            msg = payload.get("message") if payload.get("type") == "user_message" else None
            if isinstance(msg, str) and msg.strip():
                self.first = msg.strip()[:500]
        if b'"turn_context"' in line:
            self._contexts = _keep_newest(self._contexts, line, self._model_of)
        if b'"token_count"' in line:
            self._counts = _keep_newest(self._counts, line, self._count_of)

    @staticmethod
    def _model_of(raw: bytes) -> str | None:
        obj = _loads(raw)
        if isinstance(obj, dict) and obj.get("type") == "turn_context":
            payload = obj.get("payload")
            m = payload.get("model") if isinstance(payload, dict) else None
            if isinstance(m, str) and m:
                return m
        return None

    @staticmethod
    def _count_of(raw: bytes) -> tuple[int, int] | None:
        obj = _loads(raw)
        payload = obj.get("payload") if isinstance(obj, dict) else None
        info = payload.get("info") if isinstance(payload, dict) else None
        if not isinstance(info, dict):
            return None
        # last_token_usage is per-turn (current context fullness);
        # total_token_usage is cumulative across the session — wrong metric.
        last = info.get("last_token_usage")
        used = last.get("input_tokens") if isinstance(last, dict) else None
        limit = info.get("model_context_window")
        try:
            return (int(used), int(limit)) if used is not None and limit is not None else None
        except (TypeError, ValueError):
            return None

    def model(self) -> str | None:
        return _newest(self._contexts, self._model_of)

    def usage(self) -> tuple[int, int] | None:
        return _newest(self._counts, self._count_of)


def _scan_whole(path: str, reader):
    """Run `reader` over the whole file; None if it can't be read."""
    return reader if scan_transcript(path, None, reader.line) is not None else None


# Whole-file helpers — one question about one transcript each.

def extract_claude_model(transcript_path: str) -> str | None:
    """Latest real assistant `message.model`. Claude Code does not reliably put
    `model` in the hook payload, so the transcript is the authoritative source."""
    r = _scan_whole(transcript_path, ClaudeTranscript(want_first=False))
    return r.model() if r else None


def extract_claude_usage(transcript_path: str) -> tuple[int, int] | None:
    """(tokens_used, limit) from the last real assistant turn's `usage`."""
    r = _scan_whole(transcript_path, ClaudeTranscript(want_first=False))
    return r.usage() if r else None


def extract_claude_meta(transcript_path: str) -> tuple[str | None, str | None]:
    """(custom_title, first_prompt): the latest /rename and the first user
    prompt (Claude UI's session label when no custom title is set)."""
    r = _scan_whole(transcript_path, ClaudeTranscript())
    return (r.title, r.first) if r else (None, None)


def extract_codex_model(transcript_path: str) -> str | None:
    """Latest `turn_context.model` (Codex records the model once per turn)."""
    r = _scan_whole(transcript_path, CodexTranscript(want_first=False))
    return r.model() if r else None


def extract_codex_first_prompt(transcript_path: str) -> str | None:
    r = _scan_whole(transcript_path, CodexTranscript())
    return r.first if r else None


def extract_codex_usage(transcript_path: str) -> tuple[int, int] | None:
    """(tokens_used, limit) from the most recent `token_count` event."""
    r = _scan_whole(transcript_path, CodexTranscript(want_first=False))
    return r.usage() if r else None


def _codex_session_id(transcript_path: str) -> str | None:
    """The session UUID — the last 36 chars of a rollout filename
    (rollout-<timestamp>-<uuid>.jsonl). None if it doesn't look like a UUID."""
    stem = os.path.basename(transcript_path)
    if stem.endswith(".jsonl"):
        stem = stem[:-6]
    sid = stem[-36:]
    if len(sid) == 36 and sid[8] == sid[13] == sid[18] == sid[23] == "-":
        return sid
    return None


def codex_index_name(transcript_path: str) -> str | None:
    """Thread name from ~/.codex/session_index.jsonl. Codex >= ~0.147 records
    renames there (keyed by session id), not as in-transcript
    `thread_name_updated` events. Append log — the last matching line wins."""
    sid = _codex_session_id(transcript_path)
    if not sid:
        return None
    home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    try:
        with open(os.path.join(home, "session_index.jsonl"), "r", encoding="utf-8") as f:
            data = f.read()
    except (OSError, ValueError):   # ValueError: half-written UTF-8 mid-append
        return None
    name = None
    for line in data.splitlines():
        line = line.strip()
        if not line or line[0] != "{" or sid not in line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("id") == sid:
            n = obj.get("thread_name")
            if isinstance(n, str) and n.strip():
                name = n.strip()  # later lines win
    return name


def extract_codex_thread_name(transcript_path: str) -> str | None:
    """The session's user-chosen name — Codex's equivalent of Claude's
    `/rename` customTitle, which should win over the first_prompt fallback.

    Codex >= ~0.147 records renames in the central session_index.jsonl; older
    versions wrote in-transcript `thread_name_updated` events. Prefer the index
    (it carries both old and new sessions), fall back to the transcript.
    """
    name = codex_index_name(transcript_path)
    if name:
        return name
    r = _scan_whole(transcript_path, CodexTranscript(want_first=False))
    return r.thread_name if r else None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--agent", default="claude", choices=["claude", "codex"])
    args = parser.parse_args()

    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        raw = ""
        payload = {}

    # Debug log — skip high-frequency events to keep the log readable.
    if payload.get("hook_event_name") not in LIGHT_EVENTS:
        try:
            log = Path.home() / ".watchfire" / "hook.log"
            log.parent.mkdir(parents=True, exist_ok=True)
            with log.open("a") as f:
                f.write(f"[{time.strftime('%H:%M:%S')}] agent={args.agent} bytes={len(raw)} keys={sorted(payload.keys())}\n")
        except Exception:
            pass

    session_id = payload.get("session_id")
    event = payload.get("hook_event_name") or "Unknown"
    cwd = payload.get("cwd") or os.getcwd()
    # Drop hooks that arrive without a session_id — they have no identity
    # to attach to and used to land as a single "unknown.json" orphan that
    # got overwritten by every subsequent malformed event.
    if not session_id:
        return 0

    # Skip cron-driven non-interactive `claude -p` runs. Each such script
    # cd's into its own sandbox dir before invoking claude, so the cwd
    # alone is enough to identify these and keep them out of the widget:
    #   ~/.claude-daily-summary/    — daily-summary.py
    #   ~/.claude-meeting-summaries/ — fireflies-sync.py
    if ".claude-daily-summary" in cwd or ".claude-meeting-summaries" in cwd:
        return 0
    # Skip headless Claude runs in general (`claude -p`, the Agent SDK): a bot
    # that drives Claude programmatically gets a fresh session per call, which
    # would flood the widget. Claude Code puts its launch mode in the hook's
    # environment — "cli" for an interactive terminal, "sdk-*" when headless.
    # Other interactive front-ends (IDE, desktop) use other values and stay.
    if args.agent == "claude" and os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk"):
        return 0
    # Normalize: codex lowercases /mnt/c/Users -> /mnt/c/users; rejoin under one district.
    # Lowercase only the WSL drive prefix, not the whole path (case-sensitive elsewhere).
    if cwd.startswith("/mnt/"):
        parts = cwd.split("/")
        # parts = ['', 'mnt', 'c', 'Users', 'Alice']  -> lowercase parts[2] AND parts[3]
        if len(parts) >= 4:
            parts[2] = parts[2].lower()
            parts[3] = parts[3].lower()
            cwd = "/".join(parts)
    transcript_path = payload.get("transcript_path", "")

    STATE_DIR.mkdir(parents=True, exist_ok=True)
    state_file = STATE_DIR / f"{session_id}.json"

    # Load existing state (if any) so we keep history of last_message etc.
    state: dict = {}
    if state_file.exists():
        try:
            state = json.loads(state_file.read_text())
        except (OSError, ValueError):
            state = {}
        if not isinstance(state, dict):
            state = {}

    # Status mapping. Special case: a "Notification" event whose message is
    # the idle "is waiting for your input" reminder is NOT a real permission
    # prompt — Claude has already finished and is just nudging the user.
    # We treat it as `done` (preserve the prior Stop-event status), otherwise
    # any finished session looks like it's blocked on permission.
    new_status = EVENT_TO_STATUS.get(event, state.get("status", "idle"))
    if event == "Notification":
        msg = (payload.get("message") or "").lower()
        if "waiting for your input" in msg:
            new_status = "done"

    state["session_id"] = session_id
    state["agent"] = args.agent
    state["cwd"] = cwd
    state["status"] = new_status
    state["last_event"] = event
    state["last_event_at"] = time.time()
    state.setdefault("started_at", time.time())
    # Record the PID of the agent CLI itself (NOT os.getppid() — that
    # returns the sh-wrapper, which dies immediately). The watchfire server
    # server uses this to garbage-collect state for sessions whose terminal
    # was closed without firing Stop.
    state["pid"] = find_agent_pid()
    bid = boot_id()
    if bid:
        state["boot_id"] = bid
    # Inside a herdr pane the agent (and so this hook) inherits HERDR_PANE_ID.
    # Recorded so the widget can tell herdr sessions apart and, later, focus
    # the right pane. Dropped when the session is resumed outside herdr.
    if not state.get("project_root"):
        root = worktree_root(cwd)
        if root:
            state["project_root"] = root
    herdr_pane = os.environ.get("HERDR_PANE_ID")
    if herdr_pane:
        state["herdr_pane_id"] = herdr_pane
    else:
        state.pop("herdr_pane_id", None)
    if transcript_path:
        state["transcript_path"] = transcript_path
    # Claude's payload `model` is unreliable (some sessions never carry it):
    # the transcript's, set below, wins, and the payload only fills in until
    # there is one. Codex's payload carries the current model on every event,
    # so it applies at once — a model switch shows before the next turn.
    if payload.get("model") and (args.agent == "codex" or not state.get("model")):
        state["model"] = payload["model"]

    if event == "Notification":
        state["last_message"] = payload.get("message", "")
    if event == "PermissionRequest":
        # Codex: build a short message from tool_name / tool_input if present
        tool = payload.get("tool_name") or "permission"
        state["last_message"] = f"approval: {tool}"
    if event == "UserPromptSubmit":
        prompt = payload.get("prompt", "")
        # Keep short — full transcript is on disk anyway
        state["last_prompt"] = prompt[:500]

    # Context usage + title/first-prompt parsing — skipped for LIGHT_EVENTS
    # (PreToolUse/PostToolUse can fire 100+ times per turn during sub-agent
    # runs; the transcript content barely changes between them, so re-parsing
    # is wasted work).
    if transcript_path and event not in LIGHT_EVENTS:
        # A surprise in here must not cost the status update below.
        try:
            read_transcript(state, transcript_path, args.agent)
        except Exception:
            log_error()

    # Push session name to the terminal title via OSC 0/2. Claude's `/rename`
    # only updates the transcript's `custom-title`; it doesn't emit an OSC
    # escape, so Windows Terminal tabs keep showing the bash default
    # ("user@host: cwd") and multiple sessions in the same cwd are
    # indistinguishable. Writing here gives each tab a unique title that the
    # watchfire's focus_window.ps1 can match.
    #
    # Recomputed on EVERY event — including LIGHT_EVENTS — because the 🟡
    # working dot tracks `status`, which flips to "working" on a PreToolUse
    # (a light event). If we only wrote on non-light events, a mid-turn
    # Notification would strip the dot and the next PreToolUse wouldn't put it
    # back. We still touch /dev/tty only when the title actually changes
    # (tracked in `_tab_title`), so it's a handful of writes per turn — not the
    # dozens (visible as noise in some terminals) the LIGHT_EVENTS skip
    # originally guarded against.
    base = (
        state.get("name")
        or (state.get("first_prompt") or "")[:30]
        or session_id[:8]
    )
    # e.g. "Fable Health (Opus 4.8)", prefixed with 🟡 while working.
    title = terminal_title(base, state.get("model") or "", state.get("status") or "")
    # Codex is excluded: it now writes its own terminal-tab title natively via
    # its [tui].terminal_title config (thread title + model), so our OSC write
    # would just fight it. Claude Code doesn't touch the title, so we still
    # drive it for Claude. (name/model in state are still populated above — the
    # widget uses them regardless of agent.)
    if title and title != state.get("_tab_title") and args.agent == "claude":
        # NB: NOT /dev/tty. The hook is spawned without a controlling terminal,
        # so opening /dev/tty fails with ENXIO and the OSC escape never reaches
        # the tab. Write to the agent CLI's own terminal device instead (found
        # by following its stdio in /proc). Falls back to /dev/tty for the rare
        # case where we're already interactive (e.g. manual testing).
        tty_path = agent_tty(state.get("pid")) or "/dev/tty"
        try:
            with open(tty_path, "w") as tty:
                tty.write(f"\033]0;{title}\007")
            state["_tab_title"] = title
        except (OSError, UnicodeError):
            pass  # terminal already gone, or a headless invocation

    # Atomic write. The temp name is per process: parallel tool calls fire
    # this hook concurrently for one session, and a shared temp file was
    # renamed away under the second writer (FileNotFoundError).
    tmp = state_file.with_name(f"{state_file.name}.{os.getpid()}.tmp")
    try:
        # ASCII-only: a lone surrogate (half an emoji cut off) can't be encoded
        # as UTF-8 and would lose the whole write.
        tmp.write_text(json.dumps(state, ensure_ascii=True, indent=2))
        tmp.replace(state_file)
    finally:
        tmp.unlink(missing_ok=True)

    return 0


def read_transcript(state: dict, transcript_path: str, agent: str) -> None:
    """Update name / first_prompt / model / context from what was appended to
    the transcript since the last event (see scan_transcript)."""
    want_first = not state.get("first_prompt")
    reader = CodexTranscript(want_first) if agent == "codex" else ClaudeTranscript(want_first)
    scan = scan_transcript(transcript_path, state.get("_scan"), reader.line)
    if agent == "codex":
        # Codex names sessions via /rename: the central index first (newer
        # Codex; readable even before the rollout is), else the in-transcript
        # event (older). Checked on every non-light event so renames show soon.
        tname = codex_index_name(transcript_path) or (reader.thread_name if scan else None)
        if tname:
            state["name"] = tname
    if scan is None:
        return      # unreadable, or failed partway: keep what we had
    # Each field comes from the bytes read just now; when they don't carry
    # it, the value from an earlier event stays.
    usage = reader.usage()
    if usage:
        state["context_tokens"], state["context_limit"] = usage
    model = reader.model()
    if model:
        state["model"] = model
    if agent != "codex" and reader.title:
        state["name"] = reader.title
    if reader.first and want_first:
        state["first_prompt"] = reader.first
    # Last: if anything above fails, these bytes are read again next time.
    state["_scan"] = scan


def log_error() -> None:
    """Append the current exception to ~/.watchfire/hook.log; never raises."""
    try:
        import traceback
        log = Path.home() / ".watchfire" / "hook.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open("a") as f:
            f.write(f"[{time.strftime('%H:%M:%S')}] error\n{traceback.format_exc()}")
    except Exception:
        pass


def run() -> int:
    """main(), but nothing escapes into the agent: this hook runs in every
    session on the machine, and a traceback there is noise in someone's chat
    (a non-zero exit, e.g. argparse's on a bad --agent, can even block it).
    Failures go to ~/.watchfire/hook.log instead."""
    try:
        return main()
    except BaseException:
        log_error()
        return 0


if __name__ == "__main__":
    sys.exit(run())
