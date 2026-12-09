"""Read the tables and columns that SQL text in Python source writes.

The reader works on text, not on a full SQL grammar. ``code`` first empties
string literals (also ``E''`` and dollar-quoted) and drops comments in one
quote-aware pass, so text inside a literal is never read as SQL. It then
reads this subset, in any keyword case, with quoted names anywhere:

- ``UPDATE [ONLY] table [*] [[AS] alias] SET ...``: single and grouped
  targets, subqueries inside SET items. A target Python composes, alone or
  inside a group, may be any column (``DYNAMIC``).
- ``INSERT INTO``, ``DELETE FROM [ONLY]``, ``MERGE INTO``, ``COPY ... FROM``
  and ``TRUNCATE`` lists (with ``*``): the target table. A schema or table
  name Python composes, in whole or in part, quoted or not, is unknown. ``ON CONFLICT DO UPDATE`` and each
  MERGE ``THEN UPDATE`` also name the columns they assign, read only at the
  statement's own level (a CTE's statement ends at its closing parenthesis).
- Text Python assembles in one expression: f-strings, ``+``, ``%``,
  ``.format``, ``.join`` over a literal list and ``psycopg.sql``.

An UPDATE that reads as a statement but not as this subset raises
``ValueError``, so a check built on it fails closed. Limits: SQL inside a
literal (a database function body, an ``EXECUTE`` string) is not read, nor
are statements whose pieces live in separate Python expressions; a fragment
that ends at UPDATE is refused instead.
"""

from __future__ import annotations

import ast
import re
from typing import NamedTuple, TypeGuard

# An UPDATE statement up to its SET, in any form PostgreSQL accepts: ONLY,
# a trailing ``*``, quoted names, an alias with or without AS, a composed
# ``{t}`` target. The SET list is read item by item, so FROM, WHERE and
# RETURNING are all optional.
_PLACEHOLDER = re.compile(r"\{\w*\}|%\(\w+\)s|%s")
# A name, quoted or not, that Python may compose in whole or in part. Each
# quoted part is one token (possessive), so a failed match never retries the
# ways its doubled quotes could split.
_QUOTED = r'"(?:[^"]|"")*+"'
_NAME = r"(?:" + _QUOTED + r"|\{\w*\}|%\(\w+\)s|%s|\w)++"
_TARGET = r"(?:ONLY\s+)?(?:(?P<schema>" + _NAME + r")\s*\.\s*)?(?P<table>" + _NAME + r")(?:\s*\*)?"
_UPDATE = re.compile(r"\bUPDATE\s+" + _TARGET + r"""(?:\s+(?:AS\s+)?(?!SET\b)(?:\w++|"(?:[^"]|"")++"))?\s+SET\b\s*""",
                     re.IGNORECASE)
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
_DOLLAR_TAG = re.compile(r"\$(?:[A-Za-z_]\w*)?\$")
_WORD = re.compile(r"[\w$]+")  # a name or keyword: a $ inside it never opens a literal
_CLAUSE_END = re.compile(r"(?:FROM|WHERE|RETURNING)\b", re.IGNORECASE)
_DISTINCT = re.compile(r"\bDISTINCT\s+$", re.IGNORECASE)  # IS [NOT] DISTINCT FROM is a comparison
_SINGLE_TARGET = re.compile(r"\s*(" + _NAME + r")\s*=")
_COMPOSED_LIST = re.compile(r"\s*(?:\{\w*\}|%s|%\(\w+\)s)\s*$")
_TUPLE_TARGET = re.compile(r"\s*\(((?:" + _QUOTED + r"|[^()\"])*)\)\s*=")
_MEMBER = re.compile(r"\s*(" + _NAME + r")\s*(?:,|$)")
_QUOTED_NAME = re.compile(_QUOTED)
DYNAMIC = "*"  # a SET list the code appends at run time: it may write any column


def code(sql: str) -> str:
    """``sql`` with every string literal emptied and every comment made a space.

    One quote-aware pass, so a ``--``, ``/*``, ``;`` or keyword inside a
    literal is not read as SQL, and a comment never hides what follows its
    literal. Quoted names stay. Block comments nest, as in PostgreSQL.
    """
    out, i, n = [], 0, len(sql)
    while i < n:
        ch = sql[i]
        if sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end < 0 else end
            out.append(" ")
        elif sql.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:
                if sql.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif sql.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            out.append(" ")
        elif ch == "'":
            escapes = i > 0 and sql[i - 1] in "eE" and (i < 2 or not (sql[i - 2].isalnum() or sql[i - 2] == "_"))
            i += 1
            while i < n and not (sql[i] == "'" and not sql.startswith("''", i)):
                i += 2 if sql.startswith("''", i) or (escapes and sql[i] == "\\") else 1
            i += 1
            out.append("''")
        elif ch == '"':
            end = i + 1
            while end < n and not (sql[end] == '"' and not sql.startswith('""', end)):
                end += 2 if sql.startswith('""', end) else 1
            out.append(sql[i:end + 1])
            i = end + 1
        elif ch.isalnum() or ch == "_":
            word = _WORD.match(sql, i)
            assert word is not None
            out.append(word.group(0))
            i = word.end()
        elif tag := _DOLLAR_TAG.match(sql, i):
            end = sql.find(tag.group(0), tag.end())
            i = n if end < 0 else end + len(tag.group(0))
            out.append("''")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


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
        elif ch in "([":
            depth += 1
        elif ch in ")]":
            if depth == 0:
                break
            depth -= 1
        elif ch == ";" and depth == 0:
            break
        elif depth == 0 and ch == ",":
            items.append(sql[item_start:i])
            item_start = i + 1
        elif depth == 0 and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_.")) \
                and _CLAUSE_END.match(sql, i) and not _DISTINCT.search(sql, 0, i):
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
    sql = code(sql)
    for word in _keywords(_UPDATE_WORD, sql):
        if _NOT_A_STATEMENT_BEFORE.search(sql, 0, word.start()):
            continue
        if not sql[word.end():].strip():
            if word.group(0) not in ("UPDATE", "update"):
                continue  # a label ("Update")
            raise ValueError("unresolved UPDATE fragment: %r" % sql[max(0, word.start() - 40):])
        if _NOT_A_STATEMENT_AFTER.match(sql, word.end()):
            continue
        update = _UPDATE.match(sql, word.start())
        if update is None and word.group(0) != "UPDATE" and not _UPDATE_STATEMENT.match(sql, word.start()):
            continue
        if update is None:
            raise ValueError("unresolved UPDATE: %r" % sql[word.start(): word.start() + 80])
        table = _target(update)
        if table.endswith("." + COMPOSED):
            found.append((table, set()))  # its columns may be composed too
            continue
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


# A row write other than UPDATE, up to its target (TRUNCATE may list more).
_ROW_WRITE = re.compile(r"\b(?P<verb>INSERT\s+INTO|MERGE\s+INTO|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+" + _TARGET,
                        re.IGNORECASE)
_TRUNCATE_NEXT = re.compile(r"\s*,\s*" + _TARGET, re.IGNORECASE)
_COPY_FROM = re.compile(r"\bCOPY\s+" + _TARGET + r"\s*(?:\([^()]*\)\s*)?FROM\b", re.IGNORECASE)
# The assignments an INSERT or a MERGE makes to rows that already exist.
_ASSIGNS = {
    "INSERT": re.compile(r"\bDO\s+UPDATE\s+SET\b\s*", re.IGNORECASE),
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
    """Every INSERT, UPDATE, DELETE, MERGE, TRUNCATE and COPY ... FROM target in ``sql``.

    An UPDATE, the ``ON CONFLICT DO UPDATE`` of an INSERT and each ``THEN
    UPDATE`` of a MERGE also name the columns they assign under the
    statement's target (``DYNAMIC`` for a SET list built at run time).
    Raises ``ValueError`` like ``updates``.
    """
    found = [Write("UPDATE", table, frozenset(columns)) for table, columns in updates(sql)]
    sql = code(sql)
    found += [Write("COPY", _target(match), None) for match in _keywords(_COPY_FROM, sql)]
    for match in _keywords(_ROW_WRITE, sql):
        verb = match.group("verb").split()[0].upper()
        table = _target(match)
        found.append(Write(verb, table, None))
        if verb == "TRUNCATE":
            listed = _TRUNCATE_NEXT.match(sql, match.end())
            while listed is not None:
                found.append(Write(verb, _target(listed), None))
                listed = _TRUNCATE_NEXT.match(sql, listed.end())
        if verb in _ASSIGNS:
            for action in _keywords(_ASSIGNS[verb], sql, match.end(), _statement_end(sql, match.end())):
                if _depth(sql, match.end(), action.start()):
                    continue  # a nested statement's action, read under its own target
                columns = frozenset().union(*(set_columns(item) for item in set_items(sql, action.end())))
                found.append(Write("UPDATE", table, columns))
    return found


def _keywords(pattern: re.Pattern[str], sql: str, start: int = 0, end: int | None = None):
    """``pattern``'s matches in ``code(sql)`` text that start outside a quoted name.

    A match that starts inside a name is dropped and the search resumes after
    that name, so the text it spans is still read.
    """
    names = [m.span() for m in _QUOTED_NAME.finditer(sql)]
    end = len(sql) if end is None else end
    while (match := pattern.search(sql, start, end)) is not None:
        inside = next((right for left, right in names if left < match.start() < right), None)
        if inside is None:
            yield match
        start = match.end() if inside is None else inside


def _statement_end(sql: str, start: int) -> int:
    """Where the statement at ``start`` ends: its ``;``, or the ``)`` that closes the CTE holding it."""
    depth = 0
    for i, ch in _unquoted(sql, start, len(sql)):
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                return i
            depth -= 1
        elif ch == ";" and depth == 0:
            return i
    return len(sql)


def _depth(sql: str, start: int, end: int) -> int:
    """How many parentheses opened after ``start`` are still open at ``end``."""
    depth = 0
    for _i, ch in _unquoted(sql, start, end):
        depth += {"(": 1, ")": -1}.get(ch, 0)
    return depth


def _unquoted(sql: str, start: int, end: int):
    """``(index, char)`` of ``code(sql)`` text outside quoted names."""
    quoted = False
    for i in range(start, end):
        if sql[i] == '"':
            quoted = not quoted
        elif not quoted:
            yield i, sql[i]


def _target(match: re.Match[str]) -> str:
    """``schema.table`` of a matched target; a part Python composes, wholly or partly, is unknown."""
    schema, table = match.group("schema"), match.group("table")
    if _PLACEHOLDER.search(table):
        return "%s.%s" % ("*" if schema is None or _PLACEHOLDER.search(schema) else _identifier(schema), COMPOSED)
    if schema is not None and _PLACEHOLDER.search(schema):
        return "*.%s" % _identifier(table)
    return "%s.%s" % ("prks" if schema is None else _identifier(schema), _identifier(table))


def _identifier(name: str) -> str:
    """A name as PostgreSQL resolves it: quoted parts keep their case."""
    return re.sub(r'"((?:[^"]|"")*)"|[^"]+', lambda m: m.group(1).replace('""', '"') if m.group(1) is not None
                  else m.group(0).lower(), name)


def may_name(target: str, table: str) -> bool:
    """Whether a write ``target`` may be ``table`` (``schema.name``).

    A composed name may be any table of its schema; ``*`` is a schema the
    reader cannot see. An unqualified name resolves to ``prks``.
    """
    if target == table:
        return True
    schema, _dot, name = target.partition(".")
    owned_schema, _dot, owned_name = table.partition(".")
    return schema in ("*", owned_schema) and name in (COMPOSED, owned_name)


def set_columns(item: str) -> frozenset[str]:
    """The columns one SET item assigns."""
    if _COMPOSED_LIST.match(item):
        return frozenset({DYNAMIC})  # the whole list is chosen at run time
    if single := _SINGLE_TARGET.match(item):
        return frozenset({_column(single.group(1))})
    if many := _TUPLE_TARGET.match(item):
        columns, i, group = set(), 0, many.group(1)
        while i < len(group):
            member = _MEMBER.match(group, i)
            if member is None:
                raise ValueError("unparsed SET target: %r" % group)
            columns.add(_column(member.group(1)))
            i = member.end()
        return frozenset(columns)
    raise ValueError("unparsed SET item: %r" % item)


def _column(name: str) -> str:
    """A SET target column; one Python composes, in whole or in part, may be any column."""
    return DYNAMIC if _PLACEHOLDER.search(name) else _identifier(name)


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
