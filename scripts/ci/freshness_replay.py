"""Replay merged and open pull requests through both freshness classifiers (#1761).

For each pull request this compares master's changes since the master its
checks were tested on with the pull request's own changes, as the required
freshness status would have at that moment:

- a merged pull request against the master it merged into (the first parent
  of its merge commit);
- an open pull request against master's current tip.

The tested master is the base recorded in the head's last freshness status
when one exists, else ``pull_request.base.sha``, as the status itself falls
back. It reads only git and, once per pull request, the REST API: the pull
request list and each head's statuses. It writes nothing to GitHub.

Usage::

    GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name \\
        python scripts/ci/freshness_replay.py --since 2026-11-10 --until 2026-12-09 --open --out replay.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import freshness_shadow as shadow  # noqa: E402
from scripts.ci import integration_freshness as fresh  # noqa: E402
from scripts.ci.scheduled_report import Client, GitHubClient  # noqa: E402


class NoApi:
    """The legacy evaluation reads the API only when git cannot answer; a replay never does."""

    def request(self, method: str, path: str, body: Any = None) -> Any:
        raise fresh.ApiError(599, method, path)


def merged_pulls(client: Client, since: str, until: str) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for page in range(1, 51):
        batch = client.request("GET", f"pulls?state=closed&base={fresh.BRANCH}&sort=updated&direction=desc"
                                      f"&per_page=100&page={page}") or []
        found += [pr for pr in batch if pr.get("merged_at") and since <= pr["merged_at"][:10] <= until]
        if len(batch) < 100 or all(pr["updated_at"][:10] < since for pr in batch):
            break
    return sorted(found, key=lambda pr: pr["merged_at"])


def open_pulls(client: Client) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for page in range(1, 11):
        batch = client.request("GET", f"pulls?state=open&base={fresh.BRANCH}&per_page=100&page={page}") or []
        found += batch
        if len(batch) < 100:
            break
    return found


def recorded_base(client: Client, repo: fresh.Repo, head: str, tip: str) -> str | None:
    """The tested master that the head's newest freshness status names, or a newer one an older status names."""
    history = fresh.status_history(client, head)
    # The live check reads only the newest status: one without a stamp sends it to base.sha.
    stamp = fresh._STAMP.search(str((fresh.latest(history) or {}).get("description") or ""))
    if not stamp:
        return None
    base = repo.master_commit(stamp.group(1), tip)
    newer = fresh.newer_evidence(client, repo, head, base, tip, history) if base else None
    recovered = fresh._STAMP.search(str((newer or {}).get("description") or ""))
    return (repo.master_commit(recovered.group(1), tip) if recovered else None) or base


def prepare(repo: fresh.Repo, items: list[dict[str, Any]]) -> list[str]:
    """Fetch the commits that the cases name, so that a missing commit is never counted as a classifier error."""
    shas = sorted({str(item[key]) for item in items for key in ("head", "base", "tip")})
    return [sha for sha in shas if repo.parents(sha) is None]


def case(client: Client, repo: fresh.Repo, pr: dict[str, Any], tip: str | None) -> dict[str, Any] | None:
    """The replay input for one pull request; None when it has no comparable merge."""
    head = pr["head"]["sha"]
    if tip is None:
        parents = repo.parents(str(pr.get("merge_commit_sha") or ""))
        if not parents or len(parents) != 2 or parents[1] != head:
            return None
        tip = parents[0]
    recorded = recorded_base(client, repo, head, tip)
    base = recorded or pr["base"]["sha"]
    return {"pr": pr["number"], "title": pr["title"], "head": head, "base": base, "tip": tip,
            "evidence": "status" if recorded else "base.sha", "merged_at": pr.get("merged_at"),
            "merge": pr.get("merge_commit_sha") if pr.get("merged_at") else None}


def judge(item: dict[str, Any]) -> dict[str, Any]:
    repo = _worker_repo()
    pr = {"number": item["pr"], "head": {"sha": item["head"]}, "base": {"sha": item["base"]}}
    start = time.monotonic()
    try:
        legacy = fresh.evaluate(NoApi(), repo, pr, item["base"], item["tip"])  # type: ignore[arg-type]
    except fresh.ApiError:
        legacy = fresh.Verdict("error", "git could not answer")
    middle = time.monotonic()
    decision = shadow.candidate(repo, item["head"], item["base"], item["tip"])
    end = time.monotonic()
    intervening = repo.changed(item["base"], item["tip"]) or []
    return {**item, "intervening": len(intervening),
            "legacy": {"state": legacy.state, "description": legacy.description, "seconds": round(middle - start, 3)},
            "candidate": {"state": decision.state, "description": decision.description(),
                          "rules": sorted({reason.rule for reason in decision.reasons}),
                          "reasons": [reason.full() for reason in decision.reasons],
                          "inert": list(decision.inert), "seconds": round(end - middle, 3)}}


_REPO: fresh.Repo | None = None


def _worker_repo() -> fresh.Repo:
    global _REPO
    if _REPO is None:
        _REPO = fresh.Repo(ROOT)
        _REPO.refresh = lambda tip: None  # type: ignore[method-assign]
    return _REPO


def blocks(state: str) -> bool:
    return state != "success"


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    stale = [r for r in results if r["base"] != r["tip"]]
    table = Counter((("block" if blocks(r["legacy"]["state"]) else "pass"),
                     ("block" if blocks(r["candidate"]["state"]) else "pass")) for r in stale)
    rules = Counter(rule for r in stale if blocks(r["candidate"]["state"]) for rule in r["candidate"]["rules"])
    only = Counter(r["candidate"]["rules"][0] for r in stale
                   if blocks(r["candidate"]["state"]) and len(r["candidate"]["rules"]) == 1)
    legacy_rules = Counter(legacy_kind(r["legacy"]["description"]) for r in stale if blocks(r["legacy"]["state"]))
    seconds = sorted(r["candidate"]["seconds"] for r in stale)
    legacy_seconds = sorted(r["legacy"]["seconds"] for r in stale)
    return {
        "pull_requests": len(results),
        "tested_on_their_master": len(results) - len(stale),
        "compared": len(stale),
        "legacy_blocks": sum(blocks(r["legacy"]["state"]) for r in stale),
        "candidate_blocks": sum(blocks(r["candidate"]["state"]) for r in stale),
        "errors": {"legacy": sum(r["legacy"]["state"] == "error" for r in stale),
                   "candidate": sum(r["candidate"]["state"] == "error" for r in stale)},
        "legacy_vs_candidate": {f"{a}->{b}": n for (a, b), n in sorted(table.items())},
        "candidate_rules": dict(rules.most_common()),
        "candidate_only_rule": dict(only.most_common()),
        "legacy_reason_kinds": dict(legacy_rules.most_common()),
        "evidence": dict(Counter(r["evidence"] for r in results)),
        "seconds": {"candidate_median": _median(seconds), "candidate_max": seconds[-1] if seconds else 0,
                    "candidate_total": round(sum(seconds), 1), "legacy_median": _median(legacy_seconds),
                    "legacy_total": round(sum(legacy_seconds), 1)},
    }


def _median(values: list[float]) -> float:
    if not values:
        return 0.0
    middle = len(values) // 2
    return values[middle] if len(values) % 2 else round((values[middle - 1] + values[middle]) / 2, 3)


# The legacy messages, by the rule that wrote them.
_LEGACY_KINDS = (
    ("shared path", re.compile(r"changed shared ")),
    ("module", re.compile(r" also changed module ")),
    ("import by master", re.compile(r"master's \S+ imports ")),
    ("import by pull request", re.compile(r" imports \S+, changed on master")),
    ("too many files", re.compile(r"too many changed (code )?files")),
    ("git or API error", re.compile(r"^(Cannot|Freshness check failed|Pull request base|Master kept moving)")),
)


def legacy_kind(description: str) -> str:
    return next((kind for kind, pattern in _LEGACY_KINDS if pattern.search(description)), "other")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--since", default="", help="first merge date, YYYY-MM-DD")
    parser.add_argument("--until", default="9999-12-31", help="last merge date, YYYY-MM-DD (default: no limit)")
    parser.add_argument("--open", action="store_true", help="also replay the open pull requests")
    parser.add_argument("--points", help="JSON list of recorded decisions to replay instead: pr, head, base, tip")
    parser.add_argument("--save-points", help="write the replayed decisions here, for --points")
    parser.add_argument("--jobs", type=int, default=os.cpu_count() or 1)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    client = GitHubClient(os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
                          os.environ.get("GITHUB_API_URL") or "https://api.github.com")
    repo = fresh.Repo(ROOT)
    if args.points:
        items = [{"title": "", "evidence": "status", "merged_at": None, "merge": None, **point}
                 for point in json.loads(Path(args.points).read_text(encoding="utf-8"))]  # NOSONAR pythonsecurity:S8707 -- operator's file
    else:
        items = [item for pr in merged_pulls(client, args.since, args.until)
                 if (item := case(client, repo, pr, None)) is not None]
    if args.open:
        tip = fresh.master_tip(client)
        repo.refresh(tip)
        for pr in open_pulls(client):
            repo.parents(pr["head"]["sha"])
            item = case(client, repo, pr, tip)
            if item:
                items.append(item)
    if args.save_points:
        Path(args.save_points).write_text(json.dumps(items, indent=0), encoding="utf-8")  # NOSONAR pythonsecurity:S8707 -- operator's file
    missing = prepare(repo, items)
    if missing:
        print("Commits that this checkout cannot fetch: " + ", ".join(sha[:12] for sha in missing), file=sys.stderr)
        return 2
    # Workers keep one master tip's graph: group the pull requests by tip.
    items.sort(key=lambda item: item["tip"])
    with ProcessPoolExecutor(max_workers=args.jobs) as pool:
        results = list(pool.map(judge, items, chunksize=max(1, len(items) // (args.jobs * 4) or 1)))
    report = {"summary": summarize(results), "api_requests": client.usage.total, "results": results}
    Path(args.out).write_text(json.dumps(report, indent=1), encoding="utf-8")  # NOSONAR pythonsecurity:S8707 -- operator's file
    print(json.dumps(report["summary"], indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
