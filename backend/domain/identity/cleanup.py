"""The ``sessions.prune`` job: delete identity rows past their end (``docs/threat-model.md`` §4.1).

Ended sessions (their step-up and passkey ceremonies go with them), waiting
second sign-in steps, login device tokens, limiter windows and old security
notices. Every read
already refuses these rows; the job only removes them. The worker enqueues
it with ``jobs.prune`` (:mod:`backend.jobs.worker`). It deletes in batches,
each its own fenced transaction.
"""

from __future__ import annotations

from collections.abc import Callable

from backend.db.database import Transaction
from backend.domain.identity import account_notices, login, login_limiter, sessions
from backend.jobs.handlers import handler
from backend.jobs.runner import JobRun

KIND = "sessions.prune"
BATCH = 1000

# Each step returns the candidates it read and the rows it deleted. A concurrent
# writer can keep a candidate, so only a short read means the step is done.
_STEPS: tuple[Callable[[Transaction, int], tuple[int, int]], ...] = (
    sessions.prune_sessions,
    login.prune_pending_sign_ins,
    login.prune_device_tokens,
    login_limiter.prune_windows,
    account_notices.prune_notices,  # after the waiting sign-ins, whose deletion writes notices
)


@handler(KIND)
def prune_identity(run: JobRun) -> None:
    deleted = 0
    for step in _STEPS:
        while True:
            candidates, n = run.command(lambda tx, step=step: step(tx, BATCH))
            deleted += n
            run.heartbeat({"deleted": deleted})
            if candidates < BATCH:
                break
