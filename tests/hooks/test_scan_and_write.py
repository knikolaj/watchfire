"""Incremental transcript scan, concurrent state writes, and the never-raise
guard.

Transcripts reach hundreds of MB; the hook must read only what was appended
since its last run (`_scan` in the state file). Parallel tool calls fire the
hook concurrently for one session; each run must write its own temp file.
And whatever goes wrong, nothing may escape into the agent.
"""
from __future__ import annotations

import json
from pathlib import Path

import emit_state

def _collect(path, prev=None):
    seen = []
    rec = emit_state.scan_transcript(str(path), prev, seen.append)
    return seen, rec


# --- scan_transcript ------------------------------------------------------------

def test_scan_reads_only_appended_lines(tmp_path):
    f = tmp_path / "t.jsonl"
    f.write_bytes(b"a\nb\n")
    seen, rec = _collect(f)
    assert seen == [b"a\n", b"b\n"]
    assert rec["offset"] == 4
    with f.open("ab") as fh:
        fh.write(b"c\n")
    seen, rec2 = _collect(f, rec)
    assert seen == [b"c\n"]
    assert rec2["offset"] == 6


def test_scan_unterminated_line_is_fed_but_not_counted(tmp_path):
    f = tmp_path / "t.jsonl"
    f.write_bytes(b"a\npart")
    seen, rec = _collect(f)
    assert seen == [b"a\n", b"part"]
    assert rec["offset"] == 2
    with f.open("ab") as fh:
        fh.write(b"ial\n")
    seen, _ = _collect(f, rec)
    assert seen == [b"partial\n"]


def test_scan_rewritten_file_starts_over(tmp_path):
    f = tmp_path / "t.jsonl"
    f.write_bytes(b"old1\nold2\n")
    _, rec = _collect(f)
    f.write_bytes(b"new1\nnew2\nnew3\n")        # same inode, longer, other bytes
    seen, _ = _collect(f, rec)
    assert seen == [b"new1\n", b"new2\n", b"new3\n"]


def test_scan_shrunk_or_other_file_starts_over(tmp_path):
    f = tmp_path / "t.jsonl"
    f.write_bytes(b"aaaa\nbbbb\n")
    _, rec = _collect(f)
    f.write_bytes(b"c\n")
    seen, _ = _collect(f, rec)
    assert seen == [b"c\n"]
    g = tmp_path / "other.jsonl"
    g.write_bytes(b"aaaa\nbbbb\nzz\n")
    seen, _ = _collect(g, rec)                   # a record for another path
    assert seen[0] == b"aaaa\n"


def test_scan_missing_file_gives_none(tmp_path):
    assert emit_state.scan_transcript(str(tmp_path / "nope.jsonl"), None, lambda _l: None) is None


# --- the hook, end to end --------------------------------------------------------

def _line(obj):
    return json.dumps(obj) + "\n"


def test_hook_follows_a_growing_transcript(run_hook, tmp_path):
    fp = tmp_path / "t.jsonl"
    fp.write_text(
        _line({"type": "user", "message": {"content": "first prompt"}})
        + _line({"type": "assistant", "message": {"model": "claude-opus-4-7", "usage": {"input_tokens": 10}}})
    )
    payload = {"session_id": "s1", "hook_event_name": "UserPromptSubmit", "cwd": "/x",
               "prompt": "p", "transcript_path": str(fp)}
    s1 = run_hook(payload)
    assert s1["first_prompt"] == "first prompt"
    assert s1["context_tokens"] == 10
    assert s1["_scan"]["offset"] == fp.stat().st_size

    with fp.open("a") as f:
        f.write(_line({"type": "custom-title", "customTitle": "Named later"}))
        f.write(_line({"type": "assistant", "message": {"model": "claude-opus-4-8", "usage": {"input_tokens": 99}}}))
    s2 = run_hook({**payload, "hook_event_name": "Stop"})
    assert s2["name"] == "Named later"
    assert s2["context_tokens"] == 99
    assert s2["model"] == "claude-opus-4-8"
    assert s2["first_prompt"] == "first prompt"
    assert s2["_scan"]["offset"] == fp.stat().st_size

    # Nothing appended: the earlier values stay, nothing is re-read.
    s3 = run_hook(payload)
    assert (s3["name"], s3["context_tokens"], s3["model"]) == ("Named later", 99, "claude-opus-4-8")


def test_a_writer_finishing_in_between_does_not_take_our_temp_file(run_hook, monkeypatch, state_dir):
    """The PreToolUse:Read failure: a second run of the hook for the same
    session (parallel tool calls) wrote and renamed the shared temp file
    between our write and our rename, so our rename found nothing."""
    payload = {"session_id": "s-par", "hook_event_name": "PreToolUse", "cwd": "/x"}
    pid = [1001]
    monkeypatch.setattr(emit_state.os, "getpid", lambda: pid[0])
    real_replace = Path.replace
    interleaved = []

    def replace(self, target):
        if not interleaved:
            interleaved.append(self.name)
            pid[0] = 2002
            run_hook(payload)          # the other run completes right here
            pid[0] = 1001
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", replace)
    s = run_hook(payload)              # raised FileNotFoundError before the fix
    assert s["status"] == "working"
    assert interleaved, "the interleaving happened"
    assert [n.name for n in state_dir.iterdir()] == ["s-par.json"], "no temp files left behind"


def test_nothing_escapes_into_the_agent(monkeypatch, isolated_home):
    def boom():
        raise RuntimeError("kaboom")
    monkeypatch.setattr(emit_state, "main", boom)
    assert emit_state.run() == 0
    log = (isolated_home / ".watchfire" / "hook.log").read_text()
    assert "RuntimeError: kaboom" in log
