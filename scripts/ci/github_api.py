"""GitHub API transport for PRKS CI scripts: rate limits, retries and request accounting.

Every PRKS-owned CI script that calls the GitHub API sends its requests
through :class:`Transport`. It

- tells a primary rate limit, a secondary rate limit, an authentication or
  permission failure, a refused request and a server or network failure apart;
- waits for a rate limit only while the wait fits the run's wait budget, and
  otherwise stops at once with :class:`RateLimited`, which names the reset time;
- repeats a server or network failure only for a request that changes nothing;
- counts every request, retry and wait, and prints one ``PRKS API usage``
  notice per script run (:func:`emit_usage`), which the weekly CI report reads.

Operator notes: docs/github-api-usage.md.
"""

from __future__ import annotations

import http.client
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

API_VERSION = "2022-11-28"
USAGE_TITLE = "PRKS API usage"
USAGE_SCHEMA = "prks-api-usage/v1"
# The workflow sets this when the read token is the PRKS CI GitHub App's.
READ_TOKEN_ENV = "PRKS_CI_READ_TOKEN"
SECONDARY_HINTS = ("secondary rate limit", "abuse detection")
# GitHub asks for at least one minute when a secondary limit names no time.
SECONDARY_DEFAULT_WAIT = 60.0
# ASCII only: str.isdigit() also accepts digits such as "²" that int() refuses.
_DIGITS = re.compile(r"[0-9]+")
_ROUTE_ID = re.compile(r"^(?:\d+|[0-9a-f]{40}|[0-9a-f]{64})$")


@dataclass(frozen=True)
class Quota:
    """The rate-limit headers of one answer. A missing or malformed header is None."""

    resource: str | None = None
    limit: int | None = None
    remaining: int | None = None
    used: int | None = None
    reset: float | None = None

    @classmethod
    def from_headers(cls, headers: Mapping[str, str] | Any) -> Quota:
        def number(name: str) -> int | None:
            raw = _header(headers, name)
            if raw is None or not _DIGITS.fullmatch(raw.strip()):
                return None
            return int(raw.strip())

        resource = _header(headers, "x-ratelimit-resource")
        if resource is not None and not re.fullmatch(r"[a-z_]{1,40}", resource.strip()):
            resource = None
        reset = number("x-ratelimit-reset")
        return cls(
            resource=resource.strip() if resource else None,
            limit=number("x-ratelimit-limit"),
            remaining=number("x-ratelimit-remaining"),
            used=number("x-ratelimit-used"),
            reset=float(reset) if reset is not None else None,
        )


def _header(headers: Any, name: str) -> str | None:
    if headers is None:
        return None
    value = headers.get(name)
    if value is None:
        value = headers.get(name.title())
    return str(value) if value is not None else None


class ApiError(Exception):
    """A request that did not succeed.

    ``kind`` is one of: ``primary-rate-limit``, ``secondary-rate-limit``,
    ``auth`` (401), ``forbidden`` (403 without a rate limit), ``not-found``,
    ``invalid`` (400, 409, 410, 422), ``server`` (5xx), ``network``,
    ``malformed`` (an answer that is not JSON), ``budget`` (the run's request
    budget is spent) or ``http`` (any other status).
    """

    def __init__(self, status: int, method: str, path: str, detail: str = "", *, kind: str | None = None,
                 retry_at: float | None = None, uncertain: bool = False, resource: str | None = None) -> None:
        super().__init__(f"{method} {path} returned HTTP {status}{': ' + detail if detail else ''}")
        self.status = status
        self.method = method
        self.path = path
        self.kind = kind or kind_of_status(status)
        self.retry_at = retry_at
        # A change request whose result is unknown: it may have been applied.
        self.uncertain = uncertain
        self.resource = resource

    @property
    def transient(self) -> bool:
        """A server or network failure: a request that changes nothing may be sent again."""
        return self.kind in ("server", "network")

    @property
    def rate_limited(self) -> bool:
        return self.kind in ("primary-rate-limit", "secondary-rate-limit")


class RateLimited(ApiError):
    """The quota is spent past the wait budget. Defer the work or fail with this message."""

    def __str__(self) -> str:
        what = "secondary rate limit" if self.kind == "secondary-rate-limit" else (
            "%s quota" % (self.resource or "API"))
        when = "an unknown time"
        if self.retry_at is not None:
            when = time.strftime("%H:%M:%S UTC", time.gmtime(self.retry_at))
        return "GitHub API %s exhausted (%s %s); it resets at %s." % (what, self.method, self.path, when)


def kind_of_status(status: int) -> str:
    if status == 0:
        return "network"
    if status == 401:
        return "auth"
    if status == 403:
        return "forbidden"
    if status == 404:
        return "not-found"
    if status in (400, 409, 410, 422):
        return "invalid"
    if status >= 500:
        return "server"
    return "http"


def classify(status: int, headers: Any, body: bytes | str | None, now: float) -> tuple[str, float | None]:
    """The failure kind of an answer and, for a rate limit, the earliest time to try again."""
    if status not in (403, 429):
        return kind_of_status(status), None
    quota = Quota.from_headers(headers)
    text = body.decode("utf-8", "replace") if isinstance(body, bytes) else (body or "")
    retry_after = _header(headers, "retry-after")
    if retry_after is not None and _DIGITS.fullmatch(retry_after.strip()):
        return "secondary-rate-limit", now + float(retry_after.strip())
    if quota.remaining == 0:
        return "primary-rate-limit", quota.reset
    if any(hint in text.lower() for hint in SECONDARY_HINTS):
        return "secondary-rate-limit", now + SECONDARY_DEFAULT_WAIT
    if status == 429:
        return "secondary-rate-limit", now + SECONDARY_DEFAULT_WAIT
    if "rate limit" in text.lower():
        # A rate-limit message without usable headers: the reset is unknown.
        return "primary-rate-limit", quota.reset
    return "forbidden", None


def graphql_rate_limited(payload: Any) -> bool:
    """GitHub answers an exhausted GraphQL quota with HTTP 200 and a RATE_LIMITED error."""
    if not isinstance(payload, dict):
        return False
    errors = payload.get("errors")
    return isinstance(errors, list) and any(
        isinstance(error, dict) and error.get("type") == "RATE_LIMITED" for error in errors)


def route(url: str) -> str:
    """The URL path with ids and commit SHAs replaced, so requests group by endpoint."""
    path = urllib.parse.urlsplit(url).path
    parts = ["{id}" if _ROUTE_ID.match(part) else part for part in path.split("/")]
    return "/".join(parts) or "/"


@dataclass
class Policy:
    """Limits of one script run. The defaults keep a runner from idling for a quota reset."""

    max_attempts: int = 4
    # Seconds a run may sleep for rate limits in total. A transient failure's
    # backoff is bounded per request by max_attempts and max_delay instead.
    wait_budget: float = 90.0
    base_delay: float = 2.0
    max_delay: float = 30.0
    # Requests a run may send; None is no limit.
    request_budget: int | None = None


@dataclass
class Usage:
    """Request accounting of one script run. Holds no token and no answer body."""

    requests: Counter[tuple[str, str, str, str]] = field(default_factory=Counter)
    statuses: Counter[str] = field(default_factory=Counter)
    retries: int = 0
    wait_seconds: float = 0.0
    primary_limited: int = 0
    secondary_limited: int = 0
    failed: int = 0
    uncertain: int = 0
    deferred: Counter[str] = field(default_factory=Counter)
    avoided: Counter[str] = field(default_factory=Counter)
    quota: dict[tuple[str, str], Quota] = field(default_factory=dict)
    # The newest answer per key: a renewed quota window replaces a spent one.
    latest: dict[tuple[str, str], Quota] = field(default_factory=dict)

    @property
    def total(self) -> int:
        return sum(self.requests.values())

    def note(self, credential: str, method: str, url: str, status: int, quota: Quota, graphql: bool) -> None:
        kind = "graphql" if graphql else "rest"
        self.requests[(credential, kind, method, route(url))] += 1
        self.statuses[str(status)] += 1
        if quota.remaining is not None:
            key = (credential, quota.resource or kind)
            self.latest[key] = quota
            old = self.quota.get(key)
            if old is None or old.remaining is None or quota.remaining <= old.remaining:
                self.quota[key] = quota

    def defer(self, what: str, count: int = 1) -> None:
        """Work left for a later run because the quota is short."""
        self.deferred[what] += count

    def avoid(self, what: str, count: int = 1) -> None:
        """Requests a run did not need to send (counted by the script that skipped them)."""
        self.avoided[what] += count

    def record(self, script: str) -> dict[str, Any]:
        by_route: Counter[str] = Counter()
        rest = graphql = 0
        credentials: Counter[str] = Counter()
        for (credential, kind, method, path), count in self.requests.items():
            by_route["%s %s" % (method, path)] += count
            credentials[credential] += count
            if kind == "graphql":
                graphql += count
            else:
                rest += count
        return {
            "schema": USAGE_SCHEMA,
            "script": script,
            "requests": self.total,
            "rest": rest,
            "graphql": graphql,
            "credentials": dict(sorted(credentials.items())),
            "routes": dict(by_route.most_common(12)),
            "statuses": dict(sorted(self.statuses.items())),
            "retries": self.retries,
            "wait_seconds": round(self.wait_seconds, 1),
            "primary_limited": self.primary_limited,
            "secondary_limited": self.secondary_limited,
            "failed": self.failed,
            "uncertain": self.uncertain,
            "deferred": dict(sorted(self.deferred.items())),
            "avoided": dict(sorted(self.avoided.items())),
            "quota": {
                "%s:%s" % key: {"limit": q.limit, "remaining": q.remaining, "used": q.used,
                                "reset": int(q.reset) if q.reset is not None else None}
                for key, q in sorted(self.quota.items())
            },
        }


@dataclass(frozen=True)
class Response:
    status: int
    headers: Any
    body: bytes

    def json(self) -> Any:
        if not self.body:
            return None
        try:
            return json.loads(self.body)
        except ValueError as error:
            raise ApiError(self.status, "GET", "", "the answer is not JSON", kind="malformed") from error


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


Opener = Callable[..., Any]


class Transport:
    """Sends requests with one token. ``credential`` names the token in the usage record."""

    def __init__(self, token: str, *, api_url: str = "https://api.github.com", user_agent: str = "prks-ci",
                 credential: str = "job", policy: Policy | None = None, usage: Usage | None = None,
                 opener: Opener | None = None, sleep: Callable[[float], None] | None = None,
                 clock: Callable[[], float] | None = None, rng: random.Random | None = None) -> None:
        if not api_url.startswith("https://"):
            raise ApiError(0, "INIT", api_url, "the API URL must use https", kind="invalid")
        self._token = token
        self.api_url = api_url.rstrip("/")
        self.user_agent = user_agent
        self.credential = credential
        self.policy = policy or Policy()
        self.usage = usage if usage is not None else Usage()
        self._opener = opener
        self._sleep = sleep or (lambda seconds: time.sleep(seconds))
        self._clock = clock or (lambda: time.time())
        self._rng = rng or random.Random()
        self._waited = 0.0

    def url(self, path: str) -> str:
        return path if path.startswith("https://") else "%s/%s" % (self.api_url, path.lstrip("/"))

    def quota(self, resource: str = "core") -> Quota | None:
        """The quota of the newest answer for ``resource``, from its headers (no request)."""
        return self.usage.latest.get((self.credential, resource))

    def low(self, reserve: int, resource: str = "core") -> bool:
        """True when the newest answer left fewer than ``reserve`` requests: skip optional work."""
        seen = self.quota(resource)
        return seen is not None and seen.remaining is not None and seen.remaining < reserve

    def call(self, method: str, path: str, body: Any = None, *, idempotent: bool | None = None,
             redirect: bool = True, graphql: bool = False, repeat_limited: bool = True) -> Response:
        """One request, repeated only where that is safe. Raises ApiError for any non-2xx answer.

        ``idempotent`` defaults to True for GET and HEAD. A change request is
        sent again only after a rate-limit answer, which GitHub gives before
        it acts; a network failure or a 5xx leaves it ``uncertain``.
        ``repeat_limited=False`` raises RateLimited at once: a change whose
        target can change during the wait must be decided again first.
        ``redirect=False`` returns a 3xx answer instead of following it.
        """
        url = self.url(path)
        safe = method in ("GET", "HEAD") if idempotent is None else idempotent
        data = None if body is None else json.dumps(body).encode("utf-8")
        attempt = 0
        while True:
            attempt += 1
            budget = self.policy.request_budget
            if budget is not None and self.usage.total >= budget:
                self.usage.failed += 1
                raise ApiError(0, method, route(url), "the run's request budget of %d is spent" % budget,
                               kind="budget")
            status, headers, raw, error = self._send(method, url, data, redirect)
            quota = Quota.from_headers(headers)
            self.usage.note(self.credential, method, url, status, quota, graphql)
            if error is None and 200 <= status < 300 and graphql and self._graphql_limited(raw):
                kind, retry_at = "primary-rate-limit", quota.reset
            elif error is None and (200 <= status < 300 or (not redirect and 300 <= status < 400)):
                return Response(status, headers, raw)
            elif error is not None:
                kind, retry_at = "network", None
            else:
                kind, retry_at = classify(status, headers, raw, self._clock())
            failure = ApiError(status, method, route(url), error or _detail(raw), kind=kind, retry_at=retry_at,
                               resource=quota.resource or ("graphql" if graphql else "core"))
            if failure.rate_limited:
                if kind == "primary-rate-limit":
                    self.usage.primary_limited += 1
                else:
                    self.usage.secondary_limited += 1
                wait = self._rate_limit_wait(retry_at, attempt) if repeat_limited else None
                if wait is None:
                    self.usage.failed += 1
                    raise RateLimited(status, method, route(url), kind=kind, retry_at=retry_at,
                                      resource=failure.resource)
            elif failure.transient and safe and attempt < self.policy.max_attempts:
                wait = self._backoff(attempt)
            else:
                self.usage.failed += 1
                if failure.transient and not safe:
                    failure.uncertain = True
                    self.usage.uncertain += 1
                raise failure
            self.usage.retries += 1
            self.usage.wait_seconds += wait
            if failure.rate_limited:
                self._waited += wait
            self._sleep(wait)

    def _graphql_limited(self, raw: bytes) -> bool:
        try:
            return graphql_rate_limited(json.loads(raw)) if raw else False
        except ValueError:
            return False

    def _rate_limit_wait(self, retry_at: float | None, attempt: int) -> float | None:
        if retry_at is None or attempt >= self.policy.max_attempts:
            return None
        wait = max(1.0, retry_at - self._clock()) + self._rng.uniform(0, 1)
        return wait if self._waited + wait <= self.policy.wait_budget else None

    def _backoff(self, attempt: int) -> float:
        ceiling = min(self.policy.max_delay, self.policy.base_delay * 2 ** (attempt - 1))
        return ceiling / 2 + self._rng.uniform(0, ceiling / 2)

    def _send(self, method: str, url: str, data: bytes | None,
              redirect: bool) -> tuple[int, Any, bytes, str | None]:
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Accept", "application/vnd.github+json")
        request.add_header("Authorization", "Bearer " + self._token)
        request.add_header("X-GitHub-Api-Version", API_VERSION)
        request.add_header("User-Agent", self.user_agent)
        if data is not None:
            request.add_header("Content-Type", "application/json")
        if self._opener is not None:
            opener: Opener = self._opener
        elif redirect:
            opener = urllib.request.urlopen
        else:
            opener = urllib.request.build_opener(_NoRedirect).open
        try:
            # The URL is always https (checked in __init__ and url()).
            with opener(request, timeout=30) as response:  # nosec B310
                return getattr(response, "status", 200), getattr(response, "headers", None), response.read(), None
        except urllib.error.HTTPError as error:
            try:
                raw = error.read() or b""
            except (OSError, http.client.HTTPException):
                raw = b""
            headers = error.headers
            error.close()
            return error.code, headers, raw, None
        except (OSError, http.client.HTTPException, ValueError) as error:
            return 0, None, b"", type(error).__name__


def _detail(raw: bytes) -> str:
    """GitHub's short error message, never the whole answer."""
    try:
        message = json.loads(raw).get("message") if raw else ""
    except (ValueError, AttributeError):
        message = ""
    text = " ".join(str(message or "").split())
    return text[:160]


def tokens_from_env(env: Mapping[str, str] | None = None) -> tuple[str, str, str]:
    """(read token, write token, read credential name).

    Reads use the PRKS CI GitHub App's token when the workflow minted one;
    every write uses the job's own ``GITHUB_TOKEN``.
    """
    source = os.environ if env is None else env
    write = source.get("GITHUB_TOKEN", "")
    app = source.get(READ_TOKEN_ENV, "")
    return (app, write, "app") if app else (write, write, "job")


def emit_usage(usage: Usage, script: str, *, stream: Any = None) -> dict[str, Any]:
    """Print the run's usage as one workflow notice and a step summary line."""
    record = usage.record(script)
    text = json.dumps(record, separators=(",", ":"), sort_keys=True)
    print("::notice title=%s::%s" % (USAGE_TITLE, text), file=stream or sys.stdout)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        quotas = ", ".join("%s %s/%s" % (key, value["remaining"], value["limit"])
                           for key, value in record["quota"].items()) or "no quota header"
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write("\nGitHub API: %d requests (%d REST, %d GraphQL), %d retries, %d rate-limited; "
                         "lowest remaining: %s.\n" % (record["requests"], record["rest"], record["graphql"],
                                                     record["retries"], record["primary_limited"]
                                                     + record["secondary_limited"], quotas))
    return record


_USAGE_INTS = ("requests", "rest", "graphql", "retries", "primary_limited", "secondary_limited", "failed",
               "uncertain")
_USAGE_COUNTS = ("credentials", "routes", "statuses", "deferred", "avoided")
_USAGE_KEYS = 64
_USAGE_KEY_LENGTH = 200


def _count(value: Any) -> bool:
    return type(value) is int and value >= 0


def _counts(value: Any) -> bool:
    return (isinstance(value, dict) and len(value) <= _USAGE_KEYS
            and all(isinstance(k, str) and len(k) <= _USAGE_KEY_LENGTH and _count(v) for k, v in value.items()))


def _quotas(value: Any) -> bool:
    if not isinstance(value, dict) or len(value) > _USAGE_KEYS:
        return False
    for key, quota in value.items():
        if not isinstance(key, str) or len(key) > _USAGE_KEY_LENGTH or not isinstance(quota, dict):
            return False
        if any(quota.get(name) is not None and not _count(quota.get(name))
               for name in ("limit", "remaining", "used", "reset")):
            return False
    return True


def parse_usage(message: str) -> dict[str, Any] | None:
    """A usage record from an annotation message; None unless every field has the schema's type."""
    try:
        record = json.loads(message)
    except ValueError:
        return None
    if not isinstance(record, dict) or record.get("schema") != USAGE_SCHEMA:
        return None
    if not isinstance(record.get("script"), str) or len(record["script"]) > _USAGE_KEY_LENGTH:
        return None
    if not all(_count(record.get(name)) for name in _USAGE_INTS):
        return None
    wait = record.get("wait_seconds")
    if isinstance(wait, bool) or not isinstance(wait, (int, float)) or wait < 0:
        return None
    if not all(_counts(record.get(name)) for name in _USAGE_COUNTS) or not _quotas(record.get("quota")):
        return None
    return record
