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


# --- robustness (review findings) ---------------------------------------------------

def _claude_payload(fp, event="UserPromptSubmit"):
    return {"session_id": "s-rob", "hook_event_name": event, "cwd": "/x",
            "prompt": "p", "transcript_path": str(fp)}


def _turn(n, model="claude-opus-4-7"):
    return _line({"type": "assistant", "message": {"model": model, "usage": {"input_tokens": n}}})


def test_malformed_scan_record_restarts_from_zero(run_hook, state_dir, tmp_path):
    fp = tmp_path / "t.jsonl"
    fp.write_text(_line({"type": "user", "message": {"content": "hi"}}) + _turn(10))
    run_hook(_claude_payload(fp))
    sf = state_dir / "s-rob.json"
    for bad_sig in (5, ["a"], "zz", "00" * 1000, None):
        st = json.loads(sf.read_text())
        st["_scan"]["sig"] = bad_sig
        st["status"] = "done"
        sf.write_text(json.dumps(st))
        s = run_hook(_claude_payload(fp))
        assert s["status"] == "working", bad_sig
        assert s["context_tokens"] == 10
        assert isinstance(s["_scan"]["sig"], str) and s["_scan"]["offset"] == fp.stat().st_size


def test_an_odd_transcript_line_is_skipped_and_status_still_written(run_hook, tmp_path):
    fp = tmp_path / "t.jsonl"
    fp.write_text(
        _line({"type": "user", "message": {"content": "hi"}})
        + _line({"type": "assistant", "message": {"model": "m", "usage": "not a dict"}})
        + _line({"type": "assistant", "message": {"model": "claude-opus-4-7", "usage": {"input_tokens": "NaN"}}})
        + "[" * 100_000 + "\n"        # nests too deep for json
        + _line({"type": "custom-title", "customTitle": {"not": "a string"}})
        + _turn(42)
    )
    s = run_hook(_claude_payload(fp))
    assert s["status"] == "working"
    assert s["context_tokens"] == 42
    assert "name" not in s
    assert s["_scan"]["offset"] == fp.stat().st_size


def test_real_turn_survives_many_lookalike_lines(run_hook, tmp_path):
    fp = tmp_path / "t.jsonl"
    synthetic = _line({"type": "assistant", "message": {"model": "<synthetic>", "usage": {"input_tokens": 0}}})
    fp.write_text(_turn(500, "claude-opus-4-8") + synthetic * 40)
    s = run_hook(_claude_payload(fp))
    assert s["context_tokens"] == 500
    assert s["model"] == "claude-opus-4-8"


def test_transcript_model_wins_over_payload(run_hook, tmp_path):
    fp = tmp_path / "t.jsonl"
    fp.write_text(_turn(1, "claude-opus-4-8"))
    run_hook(_claude_payload(fp))
    s = run_hook({**_claude_payload(fp, "SessionStart"), "model": "claude-opus-4-8[1m]"})
    assert s["model"] == "claude-opus-4-8"


def test_codex_rollout_is_followed_incrementally(run_hook, tmp_path):
    fp = tmp_path / "rollout-2026-01-01T00-00-00-0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000.jsonl"
    meta = _line({"type": "session_meta", "payload": {"cwd": "/x"}})
    user = _line({"type": "event_msg", "payload": {"type": "user_message", "message": "do it"}})
    ctx = lambda m: _line({"type": "turn_context", "payload": {"model": m}})
    count = lambda n: _line({"type": "event_msg", "payload": {"type": "token_count", "info": {
        "last_token_usage": {"input_tokens": n}, "model_context_window": 400000}}})
    fp.write_text(meta + user + ctx("gpt-a") + count(10))
    payload = {"session_id": "s-cx", "hook_event_name": "UserPromptSubmit", "cwd": "/x",
               "prompt": "p", "transcript_path": str(fp)}
    s1 = run_hook(payload, agent="codex")
    assert (s1["first_prompt"], s1["model"], s1["context_tokens"]) == ("do it", "gpt-a", 10)
    with fp.open("a") as f:
        f.write(ctx("gpt-b") + count(77)
                + _line({"type": "event_msg", "payload": {"type": "thread_name_updated", "thread_name": "Renamed"}}))
    s2 = run_hook({**payload, "hook_event_name": "Stop"}, agent="codex")
    assert (s2["model"], s2["context_tokens"], s2["name"], s2["first_prompt"]) == ("gpt-b", 77, "Renamed", "do it")


def test_bad_state_file_and_lone_surrogate_do_not_block_the_write(run_hook, state_dir, tmp_path):
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "s-rob.json").write_text("[]")
    fp = tmp_path / "t.jsonl"
    fp.write_text(_line({"type": "user", "message": {"content": "half an emoji \ud83d"}}))
    s = run_hook(_claude_payload(fp))
    assert s["status"] == "working"
    assert s["first_prompt"].startswith("half an emoji")


def test_bad_agent_flag_exits_zero(monkeypatch, isolated_home):
    import io
    monkeypatch.setattr("sys.stdin", io.StringIO("{}"))
    monkeypatch.setattr("sys.argv", ["emit_state.py", "--agent", "nonsense"])
    assert emit_state.run() == 0


def test_empty_usage_block_is_not_a_turn(run_hook, tmp_path):
    fp = tmp_path / "t.jsonl"
    fp.write_text(_turn(300) + _line({"type": "assistant", "message": {"model": "claude-opus-4-7", "usage": {}}}))
    assert run_hook(_claude_payload(fp))["context_tokens"] == 300


def test_failure_after_the_scan_keeps_the_bytes_for_next_time(run_hook, state_dir, tmp_path, monkeypatch):
    fp = tmp_path / "t.jsonl"
    fp.write_text(_line({"type": "user", "message": {"content": "first"}}) + _turn(5))
    real = emit_state.ClaudeTranscript.usage
    monkeypatch.setattr(emit_state.ClaudeTranscript, "usage", lambda self: 1 / 0)
    s1 = run_hook(_claude_payload(fp))
    assert s1["status"] == "working" and "_scan" not in s1
    monkeypatch.setattr(emit_state.ClaudeTranscript, "usage", real)
    s2 = run_hook(_claude_payload(fp))
    assert (s2["first_prompt"], s2["context_tokens"]) == ("first", 5)


def test_codex_payload_model_applies_at_once(run_hook, tmp_path):
    base = {"session_id": "s-cm", "cwd": "/x"}
    run_hook({**base, "hook_event_name": "SessionStart", "model": "gpt-a"}, agent="codex")
    s = run_hook({**base, "hook_event_name": "PreToolUse", "model": "gpt-b"}, agent="codex")
    assert s["model"] == "gpt-b"
