#!/usr/bin/env python3
"""Bounded read-only Schemathesis scan of GET /api/publishers of the REAL OpenAPI document.

Only a fresh AppServer --testing instance on loopback is ever targeted.
No mutating operations, production tokens, live library files or arbitrary URL.
"""
from __future__ import annotations

import argparse
import copy
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.api_contract.openapi import openapi_document  # noqa: E402
from backend.api_contract.publishers import PublisherInUse  # noqa: E402
from tests.e2e.harness import AppServer  # noqa: E402
from tests.ux_tour.fixtures import seed_ux_tour_library  # noqa: E402

DOCUMENT = ROOT / "docs" / "api" / "openapi.json"
METHOD = "GET"
ROUTE = "/api/publishers"
OPERATION = "listPublishersInUse"
SEED = 855
MAX_EXAMPLES = 25
CLI_TIMEOUT = 75
SAFE_LINE = re.compile(r"[A-Za-z0-9 .,;:=_()!+/%-]{1,150}\Z")


def read_json(origin: str, path: str, *, host: str | None = None):
    """Only exact allowlisted paths on an unredirectable loopback socket."""
    parsed = urlsplit(origin)
    if (
        parsed.scheme != "http" or parsed.hostname != "127.0.0.1"
        or parsed.username or parsed.password or parsed.path or parsed.query
        or parsed.fragment or parsed.port is None
    ):
        raise ValueError("The Schemathesis scan requires isolated loopback origin")
    if path not in (
        "/api/openapi.json",
        "/api/publishers?used=1",
    ):
        raise ValueError("unexpected API probe route")
    connection = http.client.HTTPConnection("127.0.0.1", parsed.port, timeout=8)
    try:
        connection.request(
            "GET", path, headers={"Host": host or f"127.0.0.1:{parsed.port}"}
        )
        response = connection.getresponse()
        return response.status, json.loads(response.read().decode("utf-8"))
    finally:
        connection.close()


def scoped_contract(checked_in: dict, live: dict) -> dict:
    """Reject drift/partial contracts and retain only the read-only route."""
    generated = openapi_document()
    if checked_in != generated or live != generated:
        raise ValueError("published OpenAPI document differs from runtime or builder")
    family = generated.get("paths", {}).get(ROUTE)
    if not isinstance(family, dict) or set(family) != {"get", "post"}:
        raise ValueError("Publishers operation inventory changed; review allowlist")
    get = family.get("get")
    if not isinstance(get, dict) or get.get("operationId") != OPERATION:
        raise ValueError("published GET Publishers operation changed")
    if "200" not in get.get("responses", {}):
        raise ValueError("published GET no longer documents success")
    scoped = copy.deepcopy(generated)
    scoped["paths"] = {ROUTE: {"get": copy.deepcopy(get)}}
    return scoped


def command(schema: Path, origin: str, binary: str) -> list[str]:
    if not schema.is_file():
        raise ValueError("missing local selected-fragment schema")
    if not origin.startswith("http://127.0.0.1:"):
        raise ValueError("Schemathesis base must be loopback")
    return [
        binary, "run", str(schema), "--url", origin,
        "--include-operation-id", OPERATION,
        "--include-method", METHOD,
        "--phases", "examples,fuzzing",
        "--checks", "not_a_server_error,status_code_conformance,"
                    "content_type_conformance,response_schema_conformance",
        "--mode", "all", "--max-examples", str(MAX_EXAMPLES),
        # NUL in the request target is refused before routing with a 400 the
        # fragment does not document (tests/pg/test_http_request_fuzz_regressions.py).
        "--generation-allow-x00", "false",
        "--max-failures", "1",
        "--workers", "1", "--rate-limit", "10/s",
        "--seed", str(SEED), "--max-redirects", "0",
    ]


def verify_live_readonly_contract(server: AppServer, checked_in: dict) -> dict:
    status, live = read_json(server.origin, "/api/openapi.json")
    if status != 200:
        raise AssertionError("live OpenAPI document returned non-200")
    scoped = scoped_contract(checked_in, live)
    status, rows = read_json(server.origin, "/api/publishers?used=1")
    if status != 200 or not isinstance(rows, list) or not rows:
        raise AssertionError("seeded Publishers catalog is empty or malformed")
    for row in rows:
        PublisherInUse.model_validate(row)
    if not any(row["work_count"] > 0 for row in rows):
        raise AssertionError("seed lacks a Publisher attached to a Work")
    # Check Host admission only; no PostgreSQL session auth is assumed.
    denied, _ = read_json(
        server.origin, "/api/publishers?used=1", host="untrusted.invalid"
    )
    if denied != 421:
        raise AssertionError("foreign Host unexpectedly admitted")
    return scoped


def run_schemathesis(server: AppServer, scoped: dict, binary: str):
    with tempfile.TemporaryDirectory(prefix="prks-schemathesis-schema-") as directory:
        schema = Path(directory) / "publishers-get-only.json"
        schema.write_text(json.dumps(scoped), encoding="utf-8")
        args = command(schema, server.origin, binary)
        return subprocess.run(
            args, cwd=directory, capture_output=True, text=True,
            timeout=CLI_TIMEOUT, check=False,
        )


# Categories that mean the API answered wrongly. The others (CLI, schema
# loading, network) mean the scan did not test the API at all.
FINDING_CATEGORIES = frozenset({
    "unexpected_method_server_error", "response_schema", "unexpected_status", "test_failure",
})


def write_summary(findings: list[tuple[str, str]], *, complete: bool = True) -> None:
    """The weekly CI report reads this artifact (scripts/ci/scheduled_report.py ``ci``).

    An incomplete scan is no clean scan and no finding: the report shows it as incomplete.
    """
    path = os.environ.get("PRKS_SCHEMATHESIS_SUMMARY")
    if path:
        Path(path).write_text(json.dumps({
            "format": "prks-schemathesis-summary-v1",
            "complete": complete,
            "findings": [{"rule": rule, "location": location} for rule, location in sorted(set(findings))],
        }) + "\n", encoding="utf-8")


def findings_of(labels: list[str], location: str) -> list[tuple[str, str]] | None:
    """The API findings of a failed scan, or None when it failed without testing the API."""
    found = [(label, location) for label in labels if label in FINDING_CATEGORIES]
    return found or None


def print_failure_diagnostics(result, server: AppServer) -> list[str]:
    """Print the allowlisted failure categories, and return them."""
    # Print ONLY fixed, allowlisted diagnostic categories in Actions.
    # Never echo scanner stdout/stderr: this may contain fuzz query values,
    # even when the input data and backend are synthetic.
    content = (result.stdout + result.stderr).lower()
    labels = []
    for label, marker in (
        ("unexpected_method_server_error", "st101 server error"),
        ("cli_option", "no such option"),
        ("cli_value", "invalid value"),
        ("schema_loading", "failed to load"),
        ("schema_validation", "invalid schema"),
        ("response_schema", "response_schema_conformance"),
        ("unexpected_status", "status_code_conformance"),
        ("network_error", "connection refused"),
        ("schema_parse_error", "failed to parse"),
        ("test_failure", "failures:"),
    ):
        if marker in content:
            print("[schemathesis] failure_category=" + label)
            labels.append(label)

    # Discard all unsafe query/path values from isolated PRKS diagnostic logs.
    # Keep only explicit exception CLASS names and presence of server errors.
    for log_path in (
        Path(server.storage_root) / "prks-errors.log",
        Path(server._stderr_path),
        Path(server._stdout_path),
    ):
        if not log_path.is_file():
            continue
        recent = log_path.read_text(encoding="utf-8", errors="replace")[-50000:]
        classes = sorted(set(re.findall(
            r"unhandled_api_error.*?error_type=([A-Za-z][A-Za-z0-9_]{0,48})",
            recent,
        )))
        if classes:
            print("[schemathesis] server_exception_types=" + ",".join(classes[:5]))
        elif "unhandled_api_error" in recent:
            print("[schemathesis] server_unhandled_error_seen=yes")
    return labels


def scan(*, debug_local: bool = False) -> int:
    if debug_local and os.environ.get("GITHUB_ACTIONS"):
        raise RuntimeError("Raw diagnostic output is forbidden in Actions")
    # An inherited PostgreSQL AUTH connection would violate isolation.
    if os.environ.get("PRKS_AUTH", "").strip():
        raise RuntimeError("Refusing PRKS_AUTH: no disposable PostgreSQL test identity")
    binary = shutil.which("st")
    if not binary:
        raise RuntimeError("Pinned Schemathesis CLI not installed")
    checked_in = json.loads(DOCUMENT.read_text(encoding="utf-8"))
    server = AppServer(seed_fn=seed_ux_tour_library)
    started = time.monotonic()
    try:
        server.start()
        scoped = verify_live_readonly_contract(server, checked_in)
        result = run_schemathesis(server, scoped, binary)
        print(
            f"[schemathesis] method={METHOD} route={ROUTE} operation={OPERATION} "
            f"seed={SEED} fuzz_examples_cap={MAX_EXAMPLES} cli_timeout={CLI_TIMEOUT}s "
            f"elapsed={time.monotonic() - started:.2f}s exit={result.returncode}"
        )
        if result.returncode:
            found = findings_of(print_failure_diagnostics(result, server), f"{METHOD} {ROUTE}")
            write_summary(found or [], complete=found is not None)
            if debug_local:
                # Explicit private-local diagnostic mode: never on GitHub
                # Actions, even if a repository contributor sets the option.
                print(result.stdout[:10000], file=sys.stderr)
                print(result.stderr[:3000], file=sys.stderr)
            print("[schemathesis] Reproduce on disposable fixtures with seed=855.")
            return 1
        write_summary([])
        print("[schemathesis] bounded read-only contract scan completed")
        return 0
    finally:
        server.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--debug-local", action="store_true",
        help="Show full synthetic CLI failure locally only (forbidden in GitHub Actions)",
    )
    options = parser.parse_args()
    try:
        raise SystemExit(scan(debug_local=options.debug_local))
    except (ValueError, RuntimeError, AssertionError, subprocess.TimeoutExpired) as exc:
        print(f"[schemathesis] The scan could not complete: {type(exc).__name__}")
        raise SystemExit(1) from None
