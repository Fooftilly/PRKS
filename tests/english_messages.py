"""English copy of frontend sources whose text lives in the message catalog."""
from __future__ import annotations

import json
import pathlib
import re

_LOCALE = pathlib.Path(__file__).resolve().parents[1] / "frontend-app" / "src" / "i18n" / "locales" / "en"


def _flatten(prefix: str, tree: dict, out: dict[str, str]) -> None:
    for key, value in tree.items():
        if isinstance(value, dict):
            _flatten(f"{prefix}{key}.", value, out)
        else:
            out[f"{prefix}{key}"] = value


def english_messages() -> dict[str, str]:
    out: dict[str, str] = {}
    for path in sorted(_LOCALE.glob("*.json")):
        _flatten(f"{path.stem}.", json.loads(path.read_text(encoding="utf-8")), out)
    return out


def with_english(source: str) -> str:
    """`source` with every quoted message key replaced by its quoted English message.

    A plural key is written without its `_one`/`_other` suffix; it becomes the `_other` form.
    A template's `{{ t('key') }}`, and a classic template literal's `${prksI18n.t('key')}` or
    `${escape(prksI18n.t('key'))}`, becomes the bare message, as the page shows it, and
    `:attr="t('key')"` becomes `attr="message"`.
    """
    messages = english_messages()

    def show(match: re.Match[str]) -> str:
        return messages.get(match.group(1), match.group(0))

    source = re.sub(r"""\{\{ t\('([a-zA-Z0-9_.]+)'\) \}\}""", show, source)
    source = re.sub(r"""\$\{(?:\w+\()?(?:prksI18n\.t|t)\('([a-zA-Z0-9_.]+)'\)\)?\}""", show, source)

    def bind(match: re.Match[str]) -> str:
        text = messages.get(match.group(2))
        return f'{match.group(1)}="{text}"' if text is not None else match.group(0)

    source = re.sub(r':([a-zA-Z-]+)="t\(\'([a-zA-Z0-9_.]+)\'\)"', bind, source)

    def swap(match: re.Match[str]) -> str:
        quote, key = match.group(1), match.group(2)
        text = messages.get(key, messages.get(f"{key}_other"))
        return f"{quote}{text}{quote}" if text is not None else match.group(0)

    return re.sub(r"""(['"])([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)+)\1""", swap, source)
