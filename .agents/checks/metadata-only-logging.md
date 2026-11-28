---
files:
  - "backend/**/*.py"
  - "prks_app.py"
---

# Logs and performance metrics stay metadata-only

PRKS logs carry metadata, never Library content (`backend/AGENTS.md`
"Logging privacy" and "Performance"). No script enforces this, so a new log
line or metric that carries user data passes every test.

## What breaks the requirement

An added or changed `LOGGER.*`/`logging.*` call, `print` to a log stream,
exception message that ends up logged, or performance metric
(`record_span`, `record_counter`, …) that includes any of:

- user or Library content: titles, notes, annotations, abstracts, Person,
  Tag, Concept or Saved View names, search terms, citation text;
- filenames, PDF names, storage keys of user files, archive or manifest
  contents, or absolute paths (including the data root);
- user URLs, request bodies, query strings, headers, cookies, tokens;
- SQL parameters or SQL text with values in it, in a log line or a metric;
- `str(exc)`, `repr(exc)`, `f"{exc}"`, `exc.args`, qpdf/subprocess stderr, or
  raw browser messages and stacks;
- a dynamic value used as a metric name or label (for example a route with
  ids or a user-supplied string).

Using `LOGGER.exception`/`exc_info=True` is fine only when the traceback goes
through `PrivacySafeFormatter`. A new handler or formatter must not skip it.
Raising `PRKS_LOG_LEVEL`/`PRKS_LOG_FILE_LEVEL` verbosity (e.g. to `DEBUG`)
must not reveal any of the above either, so a `LOGGER.debug` line follows the
same rules.

## What satisfies it

Log a fixed event name plus normalized fields from
`backend/runtime/log_safety.py`: `safe_log_id` for ids and request ids,
`safe_error_type` for exceptions, `safe_route` for paths, `safe_log_label`
for a fixed set of labels, and counts, statuses and durations as numbers.
Metrics use fixed names.

## Example

Incorrect: logs a user-chosen name, a file path and the exception text.

```python
except Exception as e:
    LOGGER.warning("portrait cleanup failed for %s at %s: %s", person["name"], path, e)
```

Correct (`backend/api/persons.py`):

```python
except Exception as e:
    LOGGER.warning(
        "person_image_cache_cleanup_failed person_id=%s error_type=%s",
        safe_log_id(p_id),
        safe_error_type(e),
    )
```

## Why it matters

Log files and diagnostics get copied into bug reports, support threads and
CI artifacts. A single leaked title, path or exception message exposes
private research data there, and once it's been shared it can't be taken back.
