"""Judge the heads that the freshness check judged again, with the candidate classifier (#1761).

The check job writes what each verdict compared (head, tested base, master
tip, verdict) as JSON lines. This job reads them with git alone and writes
the comparison to the job summary and to JSON lines. It sets no status and
runs apart from the check, so its setup, time and failures never delay or
change a status.

Usage::

    python scripts/ci/freshness_shadow.py --judged judged.jsonl --out shadow.jsonl
"""

from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import sys
import time
import tokenize
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import freshness_policy  # noqa: E402
from scripts.ci import integration_freshness as fresh  # noqa: E402

# Both versions of every changed file on both sides, together.
MAX_DIFF_BYTES = 64 * 1024 * 1024


def _cat_file(repo: fresh.Repo, mode: str, specs: list[str]) -> bytes:
    """``git cat-file`` with NUL-delimited names and replies: a path may hold a newline."""
    try:
        result = subprocess.run(  # nosec B603,B607 - fixed git argv, validated SHA
            ["git", "cat-file", mode, "-Z"], cwd=repo.root, capture_output=True, check=False,
            input=b"".join(os.fsencode(spec) + b"\0" for spec in specs))
    except OSError as error:
        raise freshness_policy.Unreadable("git cat-file") from error
    if result.returncode:
        raise freshness_policy.Unreadable("git cat-file")
    return result.stdout


class Budget:
    """Bytes that one comparison may still read; reads that share it share the limit."""

    def __init__(self, limit: int) -> None:
        self.limit = self.left = limit

    def take(self, size: int) -> None:
        if size > self.left:
            raise freshness_policy.TooLarge(f"more than {self.limit // (1024 * 1024)} MiB of files")
        self.left -= size


def read_many(repo: fresh.Repo, sha: str, paths: Iterable[str], budget: Budget) -> dict[str, str | None]:
    """Texts at ``sha``: None for a missing or non-file path, or a binary file the graph does not read.

    The sizes come first, so contents past the budget are never read.
    """
    wanted = list(paths)
    if not fresh._SHA.fullmatch(sha):
        raise freshness_policy.Unreadable(f"revision {sha[:12]}")
    if not wanted:
        return {}
    sizes: dict[str, int] = {}
    for path, line in zip(wanted, _cat_file(repo, "--batch-check", [f"{sha}:{path}" for path in wanted])
                          .split(b"\0")[:-1], strict=True):
        # A reply that echoes the request ("missing", "ambiguous") is no header, whatever the path holds.
        if line.startswith(os.fsencode(f"{sha}:{path} ")):
            continue
        header = line.split()
        if len(header) == 3 and header[1] == b"blob":
            sizes[path] = int(header[2])
    budget.take(sum(sizes.values()))
    present = [path for path in wanted if path in sizes]
    out, index, texts = _cat_file(repo, "--batch", [f"{sha}:{path}" for path in present]), 0, {}
    for path in present:
        end = out.index(b"\0", index)
        size = int(out[index:end].split()[2])
        body, index = out[end + 1:end + 1 + size], end + 2 + size
        texts[path] = _text(path, body)
    return {path: texts.get(path) for path in wanted}


def _text(path: str, body: bytes) -> str | None:
    """A file's text; a source that the graph reads and that does not decode is unreadable."""
    try:
        if path.endswith(".py"):
            encoding, _ = tokenize.detect_encoding(io.BytesIO(body).readline)
            return body.decode(encoding)
        return body.decode("utf-8")
    except (LookupError, SyntaxError, UnicodeDecodeError) as error:
        if freshness_policy.Universe.reads(path):
            raise freshness_policy.Unreadable(path) from error
        return None


_UNIVERSE: dict[str, freshness_policy.Universe] = {}


def universe(repo: fresh.Repo, tip: str) -> freshness_policy.Universe:
    """Master's tip as the candidate reads it, built once per tip."""
    if tip not in _UNIVERSE:
        files = repo.files(tip)
        if files is None:
            raise freshness_policy.Unreadable(f"master's files at {tip[:12]}")
        texts = read_many(repo, tip, sorted(path for path in files if freshness_policy.Universe.reads(path)),
                          Budget(freshness_policy.MAX_TREE_BYTES))
        _UNIVERSE.clear()
        _UNIVERSE[tip] = freshness_policy.Universe(files, {path: text for path, text in texts.items()
                                                           if text is not None})
    return _UNIVERSE[tip]


@dataclass(frozen=True)
class ShadowResult:
    number: int
    head: str
    base: str
    tip: str
    legacy: fresh.Verdict
    candidate: freshness_policy.Decision
    seconds: float

    def record(self) -> dict[str, Any]:
        return {"pr": self.number, "head": self.head, "base": self.base, "tip": self.tip,
                "legacy": {"state": self.legacy.state, "description": self.legacy.description},
                "candidate": {"state": self.candidate.state, "description": self.candidate.description(),
                              "reasons": [reason.full() for reason in self.candidate.reasons],
                              "inert": list(self.candidate.inert)},
                "seconds": round(self.seconds, 3)}


def candidate(repo: fresh.Repo, head: str, base: str, tip: str) -> freshness_policy.Decision:
    """The candidate classifier's decision, from git alone; any failure is ``error``."""
    try:
        return _candidate(repo, head, base, tip)
    except freshness_policy.TooLarge as error:
        return freshness_policy.Decision("error", message=f"Too large to compare ({error}); update branch")
    except (freshness_policy.Unreadable, fresh.Unreadable) as error:
        return freshness_policy.Decision("error", message=f"Cannot read {error}; update branch or rerun")
    except (OSError, RecursionError, TypeError, ValueError) as error:
        return freshness_policy.Decision("error", message=f"Candidate failed: {type(error).__name__}")


def _candidate(repo: fresh.Repo, head: str, base: str, tip: str) -> freshness_policy.Decision:
    if base == tip:
        return freshness_policy.Decision("success", message="Tested on the current master")
    fork = repo.merge_base(tip, head)
    master = repo.name_status(base, tip)
    pull = repo.name_status(fork, head) if fork else None
    if master is None or pull is None:
        return freshness_policy.Decision("error", message="Cannot list the changes; update branch or rerun")
    if len(pull) > fresh.MAX_PR_FILES:
        return freshness_policy.Decision("error", message="Too many changed files to compare; update branch")
    tree = universe(repo, tip)
    budget = Budget(MAX_DIFF_BYTES)
    return freshness_policy.Judge(tree, [*_changed(repo, master, base, tip, freshness_policy.MASTER, budget),
                                         *_changed(repo, pull, fork, head, freshness_policy.PULL, budget)]).decide()


def _changed(repo: fresh.Repo, listed: list[dict[str, Any]], old: str, new: str,
             side: str, budget: Budget) -> list[freshness_policy.Changed]:
    def wanted(entry: dict[str, Any]) -> bool:
        return freshness_policy.counts(str(entry["filename"]), str(entry.get("previous_filename") or ""))

    befores = [str(e.get("previous_filename") or e["filename"]) for e in listed
               if e["status"] not in ("added", "copied") and wanted(e)]
    afters = [str(e["filename"]) for e in listed if e["status"] != "removed" and wanted(e)]
    before = read_many(repo, old, befores, budget)
    after = read_many(repo, new, afters, budget)
    return [freshness_policy.Changed(
        str(e["filename"]), side,
        None if e["status"] in ("added", "copied") else before.get(str(e.get("previous_filename") or e["filename"])),
        None if e["status"] == "removed" else after.get(str(e["filename"])),
        str(e.get("previous_filename") or "")) for e in listed]


def compare(repo: fresh.Repo, item: dict[str, Any]) -> ShadowResult:
    """One judged head, as the check job wrote it, judged again by the candidate."""
    head, base, tip = str(item["head"]), str(item["base"]), str(item["tip"])
    legacy = fresh.Verdict(str(item["state"]), str(item.get("description") or ""))
    start = time.monotonic()
    try:
        repo.refresh(tip)
        repo.parents(head)
        decision = candidate(repo, head, base, tip)
    except Exception as error:  # noqa: BLE001 - one head's failure is that head's result
        decision = freshness_policy.Decision("error", message=f"Candidate failed: {type(error).__name__}")
    result = ShadowResult(int(item["pr"]), head, base, tip, legacy, decision, time.monotonic() - start)
    agree = "agree" if _state(legacy.state) == _state(decision.state) else "DISAGREE"
    print(f"#{result.number} shadow ({agree}, {result.seconds:.2f} s): {decision.state}: {decision.description()}")
    for reason in decision.reasons:
        print(f"    {reason.full()}")
    for note in decision.inert:
        print(f"    inert: {note}")
    return result


def _state(state: str) -> str:
    """Error and failure both block a merge."""
    return "pass" if state == "success" else "block"


def write_shadow(results: list[ShadowResult], summary: str, records: str) -> None:
    """The comparison as a job summary table and as JSON lines for later analysis."""
    if records:
        with open(records, "a", encoding="utf-8") as handle:  # NOSONAR pythonsecurity:S8707 -- the workflow's runner temp file
            for result in results:
                handle.write(json.dumps(result.record(), sort_keys=True) + "\n")
    if not summary or not results:
        return
    lines = ["## Freshness candidate classifier (shadow, writes no status)", "",
             "| PR | Status set | Candidate | Candidate reasons | Seconds |", "| --- | --- | --- | --- | --- |"]
    for result in results:
        cell = result.candidate.description(400).replace("|", "\\|")
        lines.append(f"| #{result.number} | {result.legacy.state} | {result.candidate.state} | {cell} | "
                     f"{result.seconds:.2f} |")
    agree = sum(_state(r.legacy.state) == _state(r.candidate.state) for r in results)
    lines += ["", f"{agree} of {len(results)} agree on blocking."]
    with open(summary, "a", encoding="utf-8") as handle:  # NOSONAR pythonsecurity:S8707 -- the runner's summary file
        handle.write("\n".join(lines) + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--judged", required=True, help="JSON lines that the check job wrote")
    parser.add_argument("--out", required=True, help="append the comparison here, as JSON lines")
    args = parser.parse_args(argv)
    path = Path(args.judged)
    if not path.is_file():  # NOSONAR pythonsecurity:S8707 -- the workflow's artifact file
        print("The check wrote no verdict; nothing to compare.")
        return 0
    items = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()  # NOSONAR pythonsecurity:S8707 -- the workflow's artifact file
             if line.strip()]
    repo = fresh.Repo(Path.cwd())
    # One graph per master tip: judge the heads of one tip together.
    results = [compare(repo, item) for item in sorted(items, key=lambda item: str(item["tip"]))]
    write_shadow(results, os.environ.get("GITHUB_STEP_SUMMARY", ""), args.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
