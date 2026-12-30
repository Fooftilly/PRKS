"""The Research Projects layer of the Research Graph.

Read-only. A Project is a node. An edge joins it to each Work, Person,
Concept, Position or Argument that one of its links names, at the Project or
at one of its questions. The edge carries the roles of those links and their
count. The layer also carries the node of each linked record, in the shape
the Research Graph gives it, so a client can draw a record the graph does
not hold. A link to a question or a Note is no edge: neither is a graph node.
"""

from __future__ import annotations

from typing import Any, LiteralString

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.research.research_graph import (
    MAX_GRAPH_EDGES,
    MAX_GRAPH_NODES,
    GraphTooLargeError,
    graph_edge,
    graph_node,
    graph_node_id,
    person_label,
)

_PROJECTS_SQL: LiteralString = """
SELECT id, title, state FROM prks.research_projects WHERE library_id = %(library_id)s
"""
# Title and type as the Research Graph gives a Work: the primary Version's.
# A Passage is no node: its link joins the Project to the Work it quotes.
_LINKS_SQL: LiteralString = """
SELECT l.project_id,
       CASE WHEN COALESCE(l.work_id, ps.work_id) IS NOT NULL THEN 'work'
            WHEN l.person_id IS NOT NULL THEN 'person'
            WHEN l.concept_id IS NOT NULL THEN 'concept'
            WHEN l.position_id IS NOT NULL THEN 'position'
            ELSE 'argument' END AS target_type,
       COALESCE(l.work_id, ps.work_id, l.person_id, l.concept_id, l.position_id, l.argument_id) AS target_id,
       array_agg(DISTINCT l.role ORDER BY l.role) AS roles, count(*) AS count,
       min(COALESCE(m.title, w.title, c.name, po.name, a.name)) AS label,
       min(pe.first_name) AS first_name, min(pe.last_name) AS last_name,
       min(a.kind) AS kind, min(m.doc_type) AS doc_type
FROM prks.research_project_links l
LEFT JOIN prks.passages ps ON ps.library_id = l.library_id AND ps.id = l.passage_id
LEFT JOIN prks.works w ON w.library_id = l.library_id AND w.id = COALESCE(l.work_id, ps.work_id)
LEFT JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
LEFT JOIN prks.persons pe ON pe.library_id = l.library_id AND pe.id = l.person_id
LEFT JOIN prks.concepts c ON c.library_id = l.library_id AND c.id = l.concept_id
LEFT JOIN prks.positions po ON po.library_id = l.library_id AND po.id = l.position_id
LEFT JOIN prks.arguments a ON a.library_id = l.library_id AND a.id = l.argument_id
WHERE l.library_id = %(library_id)s AND l.linked_question_id IS NULL AND l.note_id IS NULL
GROUP BY l.project_id, target_type, target_id
"""
_ROUTES = {"work": "works", "person": "people", "concept": "concepts", "position": "positions",
           "argument": "arguments"}


def _record_node(row: Any) -> dict[str, Any]:
    target_type, target_id = str(row["target_type"]), str(row["target_id"])
    label = person_label(row["first_name"], row["last_name"]) if target_type == "person" else row["label"]
    extra = None
    if target_type == "argument":
        extra = {"kind": row["kind"]}
    elif target_type == "work" and row["doc_type"]:
        extra = {"doc_type": row["doc_type"]}
    return graph_node(target_type, target_id, label or target_id, "#/%s/%s" % (_ROUTES[target_type], target_id),
                      extra)


def layer(scope: LibraryScope) -> dict[str, Any]:
    """Every Project with its record edges; raises ``GraphTooLargeError`` past the graph's bounds."""
    nodes: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    for row in scope.execute(_PROJECTS_SQL).fetchall():
        project_id = str(row["id"])
        nodes[graph_node_id("project", project_id)] = graph_node(
            "project", project_id, row["title"] or project_id, "#/projects/" + project_id, {"state": row["state"]})
    for row in scope.execute(_LINKS_SQL).fetchall():
        record = _record_node(row)
        nodes.setdefault(record["id"], record)
        edges.append(graph_edge("project_link", graph_node_id("project", str(row["project_id"])), record["id"],
                                {"roles": list(row["roles"]), "count": int(row["count"])}))
    if len(nodes) > MAX_GRAPH_NODES or len(edges) > MAX_GRAPH_EDGES:
        raise GraphTooLargeError(len(nodes), len(edges))
    node_list = sorted(nodes.values(), key=lambda n: (n["type"], n["label"].casefold(), n["record_id"]))
    edge_list = sorted(edges, key=lambda e: e["id"])
    return {"nodes": node_list, "edges": edge_list,
            "meta": {"node_count": len(node_list), "edge_count": len(edge_list)}}
