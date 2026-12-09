"""Read the tables and columns that SQL text in Python source writes.

The reader works on text, not on a full SQL grammar. It reads this subset,
in any keyword case, with comments and quoted names anywhere:

- ``UPDATE [ONLY] table [*] [[AS] alias] SET ...``: single and grouped
  targets, subqueries inside SET items. A target Python composes, alone or
  inside a group, may be any column (``DYNAMIC``).
- ``INSERT INTO``, ``DELETE FROM [ONLY]``, ``MERGE INTO`` and ``TRUNCATE``
  lists (with ``*``): the target table. ``ON CONFLICT DO UPDATE`` and each
  MERGE ``THEN UPDATE`` also name the columns they assign.
- Text Python assembles in one expression: f-strings, ``+``, ``%``,
  ``.format``, ``.join`` over a literal list and ``psycopg.sql``.

An UPDATE that reads as a statement but not as this subset raises
``ValueError``, so a check built on it fails closed. Limits: dollar-quoted
strings, SQL kept in database functions, and statements whose pieces live
in separate Python expressions are not read; a fragment that ends at
UPDATE is refused instead.
"""

from __future__ import annotations

import ast
import re
from typing import NamedTuple, TypeGuard

# An UPDATE statement up to its SET, in any form PostgreSQL accepts: ONLY,
# a trailing ``*``, quoted names, an alias with or without AS, a composed
# ``{t}`` target. The SET list is read item by item, so FROM, WHERE and
# RETURNING are all optional.
_UPDATE = re.compile(r"""\bUPDATE\s+(?:ONLY\s+)?(?:"?(?P<schema>\w+)"?\s*\.\s*)?"""
                     r"""(?:"?(?P<table>\w+)"?|(?P<composed>\{\w*\}|%s|%\(\w+\)s))"""
                     r"""(?:\s*\*)?(?:\s+(?:AS\s+)?(?!SET\b)(?:\w+|"[^"]+"))?\s+SET\b\s*""", re.IGNORECASE)
# Every UPDATE that is not part of FOR UPDATE, ON CONFLICT DO UPDATE, a
# MERGE action, a trigger event or a foreign key action must be a statement
# _UPDATE reads. Keywords are case-insensitive, so case does not tell a
# statement from prose ("Update the fields"): an UPDATE followed by a name and
# then SET in the same statement is a statement, and so is any upper-case
# UPDATE. One of those that _UPDATE cannot read fails the audit.
_UPDATE_WORD = re.compile(r"\bUPDATE\b", re.IGNORECASE)
_UPDATE_STATEMENT = re.compile(r"""UPDATE\s+(?:ONLY\s+)?["\w{%][^;]*?\bSET\b""", re.IGNORECASE | re.DOTALL)
_NOT_A_STATEMENT_BEFORE = re.compile(r"\b(?:FOR|DO|OR|ON|BEFORE|AFTER|KEY|INSTEAD\s+OF|THEN)\s*$", re.IGNORECASE)
_NOT_A_STATEMENT_AFTER = re.compile(r"\s+(?:OF|NOTHING|CASCADE|RESTRICT|NO\s+ACTION|SET\s+(?:NULL|DEFAULT))\b"
                                    r"""|\s*[^\s\w"{%]""", re.IGNORECASE)  # or prose: "UPDATE … SET"
# SQL comments, which PostgreSQL treats as whitespace anywhere in a statement.
_SQL_COMMENT = re.compile(r"/\*.*?\*/|--[^\n]*", re.DOTALL)
_CLAUSE_END = re.compile(r"(?:FROM|WHERE|RETURNING)\b", re.IGNORECASE)
_SINGLE_TARGET = re.compile(r'\s*"?(\w+)"?\s*=', re.DOTALL)
_COMPOSED_COLUMN = re.compile(r"\s*(?:\{\w*\}|%s|%\(\w+\)s)\s*(?:=|$)")  # a column or a whole list
_TUPLE_TARGET = re.compile(r'\s*\(([^()]*)\)\s*=', re.DOTALL)
_COMPOSED_MEMBER = re.compile(r"\{\w*\}|%s|%\(\w+\)s")
DYNAMIC = "*"  # a SET list the code appends at run time: it may write any column


def set_items(sql: str, start: int) -> list[str]:
    """The SET clause from ``start``, split on its top-level commas."""
    items, depth, item_start, i, quote = [], 0, start, start, ""
    while i < len(sql):
        ch = sql[i]
        if quote:
            if ch == quote:
                quote = ""
        elif ch in "'\"":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                break
            depth -= 1
        elif ch == ";" and depth == 0:
            break
        elif depth == 0 and ch == ",":
            items.append(sql[item_start:i])
            item_start = i + 1
        elif depth == 0 and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_.")) \
                and _CLAUSE_END.match(sql, i):
            break
        i += 1
    items.append(sql[item_start:i])
    return items


def updates(sql: str) -> list[tuple[str, set[str]]]:
    """``(target, assigned columns)`` for every UPDATE statement in ``sql``.

    ``target`` is ``schema.table`` (an unqualified table resolves to
    ``prks``) or the composed placeholder (``{t}``). A SET list built at run
    time yields ``DYNAMIC``. Raises ``ValueError`` for a SET item it cannot
    read, so the audit fails closed.
    """
    found = []
    sql = _SQL_COMMENT.sub(" ", sql)
    for word in _UPDATE_WORD.finditer(sql):
        if _NOT_A_STATEMENT_BEFORE.search(sql, 0, word.start()):
            continue
        if not sql[word.end():].strip():  # a fragment: the statement is assembled elsewhere
            raise ValueError("unresolved UPDATE fragment: %r" % sql[max(0, word.start() - 40):])
        if _NOT_A_STATEMENT_AFTER.match(sql, word.end()):
            continue
        update = _UPDATE.match(sql, word.start())
        if update is None and word.group(0) != "UPDATE" and not _UPDATE_STATEMENT.match(sql, word.start()):
            continue
        if update is None:
            raise ValueError("unresolved UPDATE: %r" % sql[word.start(): word.start() + 80])
        if update.group("composed") or update.group("table") is None:
            found.append(("{composed: %s}" % update.group(0).strip(), set()))  # its columns may be too
            continue
        table = "%s.%s" % ((update.group("schema") or "prks").lower(), update.group("table").lower())
        columns: set[str] = set()
        items = set_items(sql, update.end())
        if items == [""] and not sql[update.end():].strip():
            found.append((table, {DYNAMIC}))
            continue
        for item in items:
            try:
                columns |= set_columns(item)
            except ValueError:
                raise ValueError("unparsed SET item in %r: %r" % (sql[update.start(): update.start() + 80], item)) from None
        found.append((table, columns))
    return found


# A row write other than UPDATE, up to its target (TRUNCATE may list more,
# each with the inheritance marker ``*``).
_TARGET = (r"""(?:ONLY\s+)?(?:"?(?P<schema>\w+)"?\s*\.\s*)?(?:"?(?P<table>\w+)"?|(?P<composed>\{\w*\}|%s|%\(\w+\)s))"""
           r"(?:\s*\*)?")
_ROW_WRITE = re.compile(r"\b(?P<verb>INSERT\s+INTO|MERGE\s+INTO|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+" + _TARGET,
                        re.IGNORECASE)
_TRUNCATE_NEXT = re.compile(r"\s*,\s*" + _TARGET, re.IGNORECASE)
# The assignments an INSERT or a MERGE makes to rows that already exist.
_ASSIGNS = {
    "INSERT": re.compile(r"\bON\s+CONFLICT\b.*?\bDO\s+UPDATE\s+SET\b\s*", re.IGNORECASE | re.DOTALL),
    "MERGE": re.compile(r"\bTHEN\s+UPDATE\s+SET\b\s*", re.IGNORECASE),
}
COMPOSED = "{composed}"  # a table name Python fills in: it may name any table of its schema


class Write(NamedTuple):
    """One statement's write: ``columns`` is None for a whole-row write.

    ``table`` is ``schema.name``; a name Python composes is ``COMPOSED``, and
    a schema it composes or leaves out of a composed name is ``*``.
    """

    verb: str
    table: str
    columns: frozenset[str] | None


def writes(sql: str) -> list[Write]:
    """Every INSERT, UPDATE, DELETE, MERGE and TRUNCATE target in ``sql``.

    An UPDATE, the ``ON CONFLICT DO UPDATE`` of an INSERT and each ``THEN
    UPDATE`` of a MERGE also name the columns they assign under the
    statement's target (``DYNAMIC`` for a SET list built at run time).
    Raises ``ValueError`` like ``updates``.
    """
    found = [Write("UPDATE", "*." + COMPOSED if table.startswith("{") else table, frozenset(columns))
             for table, columns in updates(sql)]
    sql = _SQL_COMMENT.sub(" ", sql)
    for match in _ROW_WRITE.finditer(sql):
        verb = match.group("verb").split()[0].upper()
        table = _target(match)
        found.append(Write(verb, table, None))
        if verb == "TRUNCATE":
            listed = _TRUNCATE_NEXT.match(sql, match.end())
            while listed is not None:
                found.append(Write(verb, _target(listed), None))
                listed = _TRUNCATE_NEXT.match(sql, listed.end())
        if verb in _ASSIGNS:
            for action in _ASSIGNS[verb].finditer(sql, match.end(), _statement_end(sql, match.end())):
                columns = frozenset().union(*(set_columns(item) for item in set_items(sql, action.end())))
                found.append(Write("UPDATE", table, columns))
    return found


def _statement_end(sql: str, start: int) -> int:
    """The index of the ``;`` that ends the statement at ``start``, outside quotes."""
    quote = ""
    for i in range(start, len(sql)):
        ch = sql[i]
        if quote:
            if ch == quote:
                quote = ""
        elif ch in "'\"":
            quote = ch
        elif ch == ";":
            return i
    return len(sql)


def _target(match: re.Match[str]) -> str:
    if match.group("table") is None:
        return "%s.%s" % ((match.group("schema") or "*").lower(), COMPOSED)
    return "%s.%s" % ((match.group("schema") or "prks").lower(), match.group("table").lower())


def may_name(target: str, table: str) -> bool:
    """Whether a write ``target`` may be ``table`` (``schema.name``).

    A composed name may be any table of its schema; ``*`` is a schema the
    reader cannot see. An unqualified name resolves to ``prks``.
    """
    if target == table:
        return True
    schema, _dot, name = target.partition(".")
    return name == COMPOSED and schema in ("*", table.partition(".")[0])


def set_columns(item: str) -> frozenset[str]:
    """The columns one SET item assigns."""
    single, many = _SINGLE_TARGET.match(item), _TUPLE_TARGET.match(item)
    if _COMPOSED_COLUMN.match(item):
        return frozenset({DYNAMIC})  # the column is chosen at run time
    if single:
        return frozenset({single.group(1).lower()})
    if many:
        return frozenset(DYNAMIC if _COMPOSED_MEMBER.fullmatch(part.strip()) else part.strip().strip('"').lower()
                         for part in many.group(1).split(","))
    raise ValueError("unparsed SET item: %r" % item)


_PSYCOPG_SQL = {"SQL", "Identifier", "Literal", "Placeholder", "Composed"}


def _call_name(node: ast.Call) -> str:
    func = node.func
    return func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else ""


def render(node: ast.expr) -> str:
    """A SQL expression's text, with each value Python fills in as ``{}``.

    Strings and ``psycopg.sql`` objects compose the same way: an f-string, a
    ``+`` chain, a ``%`` template, ``.format``, ``sql.SQL``, ``sql.Identifier``
    (rendered quoted, as PostgreSQL would see it) and ``sql.Composed``.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(render(part) if isinstance(part, ast.Constant) else "{}" for part in node.values)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return render(node.left) + render(node.right)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
        return render(node.left)  # its %s placeholders stay visible
    if isinstance(node, ast.Call):
        name = _call_name(node)
        if name == "format" and isinstance(node.func, ast.Attribute) and _is_text(node.func.value):
            return render(node.func.value)  # its {} placeholders stay visible
        if name == "SQL" and len(node.args) == 1:
            return render(node.args[0])
        if name == "Identifier":
            parts = [arg.value for arg in node.args if isinstance(arg, ast.Constant) and isinstance(arg.value, str)]
            return ".".join('"%s"' % part for part in parts) if parts and len(parts) == len(node.args) else "{}"
        if name in ("Literal", "Placeholder"):
            return "%s"
        if name == "Composed" and len(node.args) == 1 and isinstance(node.args[0], (ast.List, ast.Tuple)):
            return "".join(render(part) for part in node.args[0].elts)
        joined = _joined_parts(node)
        if joined is not None and isinstance(node.func, ast.Attribute):
            return render(node.func.value).join(render(part) for part in joined)
    return "{}"


def _joined_parts(node: ast.Call) -> list[ast.expr] | None:
    """The parts of ``sep.join([...])`` over a literal list, which render joined."""
    if _call_name(node) == "join" and isinstance(node.func, ast.Attribute) and _is_text(node.func.value) \
            and len(node.args) == 1 and isinstance(node.args[0], (ast.List, ast.Tuple)):
        return list(node.args[0].elts)
    return None


def _is_text(node: ast.AST) -> TypeGuard[ast.expr]:
    if isinstance(node, ast.Constant):
        return isinstance(node.value, str)
    if isinstance(node, ast.JoinedStr):
        return True
    if isinstance(node, ast.Call):
        name = _call_name(node)
        return name in _PSYCOPG_SQL or (name in ("format", "join") and isinstance(node.func, ast.Attribute)
                                        and _is_text(node.func.value))
    return isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Mod)) \
        and (_is_text(node.left) or _is_text(node.right))


def _consumed(node: ast.AST) -> list[ast.AST]:
    """The sub-expressions ``render`` folds into ``node``'s text.

    Anything else inside it (a ``.format`` argument, or a ``.join`` over a
    sequence built elsewhere) is read as an expression of its own, so a
    statement passed there is still seen.
    """
    if not isinstance(node, ast.Call):
        return list(ast.iter_child_nodes(node))
    name = _call_name(node)
    parts = _joined_parts(node)
    if parts is not None and isinstance(node.func, ast.Attribute):
        return [node.func.value, node.args[0], *parts]
    if name in ("format", "join"):
        return [node.func.value] if isinstance(node.func, ast.Attribute) else []
    if name == "Composed" and node.args and isinstance(node.args[0], (ast.List, ast.Tuple)):
        return list(node.args[0].elts)
    return list(node.args)


def sql_expressions(tree: ast.AST) -> list[tuple[int, str]]:
    """``(line, text)`` for every string expression of a module, assembled as far as the source shows.

    An f-string, a ``+`` chain, a ``%`` template and ``psycopg.sql``
    composition are rendered whole, with each value Python supplies as
    ``{}``, so a target composed in Python reads as composed instead of as
    unrelated fragments. A ``.join`` over a literal list renders joined, and
    any other literal list or tuple of strings is read space-joined, as the
    statement it may become elsewhere (each of its statements still parses
    on its own). A bare ``UPDATE`` left outside such a list is refused.
    Docstrings are prose.
    """
    inner: set[int] = set()
    docstrings: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            docstrings.add(id(node.value))
        if _is_text(node):
            inner.update(id(part) for part in _consumed(node))
    sequences = [node for node in ast.walk(tree) if isinstance(node, (ast.List, ast.Tuple))
                 and id(node) not in inner and any(_is_text(part) for part in node.elts)]
    for node in sequences:
        inner.update(id(part) for part in node.elts)
    return [(node.lineno, render(node)) for node in ast.walk(tree)
            if _is_text(node) and id(node) not in inner and id(node) not in docstrings] \
        + [(node.lineno, " ".join(render(part) for part in node.elts)) for node in sequences]


def sql_literals(source: str) -> list[str]:
    """The text of every string expression of a module (see ``sql_expressions``)."""
    return [text for _line, text in sql_expressions(ast.parse(source))]
