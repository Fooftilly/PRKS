# Research Network

PRKS includes structured research entities in addition to ordinary library metadata.

```mermaid
flowchart LR
    W[Works / sources] -->|research-note mentions| A[Arguments / Stances]
    A -->|evidence / source| W
    W -->|research-note mentions| C[Concepts]
    C -->|parent of| C2[Child Concepts]
    A -->|supports / opposes / qualifies / holds| P[Positions]
    A -->|responds to| A2[Other Arguments]
    P --> G[Research Graph]
    A --> G
    C --> G
    W --> G
```

The graph is a projection of canonical research relationships; it is not a separate graph database.


## Concepts

Concepts represent research ideas/categories and can participate in hierarchical/related structures. Concept list/detail pages can be used alongside Works in the workspace.

## Positions

Positions represent claims or positions that a researcher wants to track explicitly rather than burying them in free-form notes.

## Arguments and Stances

Choose **Edit** on an Argument or Stance to change its kind and main text.
Under **Responds to**, choose a verdict for each target. Changing the kind
leaves existing verdicts alone. A new target starts with **Supports** for
an Argument or **Holds** for a Stance.

Under **Sources**, choose a file and enter the relevant pages, or use
**Passages** beside the file to cite a saved passage: PRKS fills in its pages
and shows its words on the page of the Argument, with **Go to page**. In the
reader, **Use in an argument** after **Save as Passage** does the same in one
step, also for a new Argument or Stance. If you delete the passage, the source
keeps its file and pages. **Save** and
**Cancel** stay together at the bottom of the editor as you scroll.
While offline, saved edits sync when the connection returns.

## Research Projects

To link evidence, choose a whole file directly or use **Passages** beside it to expand the saved quotes in place. In the reader, **Add to Project** offers a whole-project link as Related. Use **Choose question** to see the questions and open problems, then select the role to save the passage and its link together.

In Research Graph, **Connections** lists the relationships that match the graph filters. Search either end of a relationship and choose a name to open that record. **Map** returns to the diagram.

A Research Project holds one inquiry: its purpose and scope, its questions and
subquestions, its open problems, and the records it uses. A link attaches a
Work, Person, Concept, Position, Argument or question to the Project or to one
question, as related, supporting, contrary or answering material. A Work link
can name pages or a section.

On a question, choose **Add an answer** to link a record directly as an answer.
Use **Link record** for related material. In the window, choose one or more
records and press the button that links them all, or press Enter in the search
to link the first match at once. **Passages** lists the passages of a file. Adding an answer leaves the question
state unchanged. Choose **Edit** beside the overview
or a question to select its state, or beside a question link to change its role.
Choose **Save** to keep the selection or **Cancel** to leave it unchanged.

Projects work without a connection. A change shows at once and is sent when
PRKS is reachable again. If another device changed the same fields first, the
Project page lists your change with the text you typed. You can apply it again,
copy the text, or discard it.

Text in an open editor is kept on this device while you type. After a reload,
a closed tab or a crash, the Project page lists it under "Unsaved text from an
earlier session". Continue editing opens the form with the text typed in.

If a Work is merged into another while a link to it waits to be sent, PRKS
refuses that link and keeps its note for you to copy. Links that were already
saved move to the Work kept. A link goes when its record is deleted.

The command palette (Ctrl+K) finds a Project by its title. Offline, it finds the Projects in the cached Projects list and the Projects made on this device.

**View in graph** on a Project page opens the Research Graph with the
Research Projects filter on. The Project is a node, and a dashed line joins
it to each record it links. The line names the roles of those links.

## Research Graph

`#/graph` is a read-only map of existing research relationships. It does not store edges of its own.

The graph shows:

- Concept hierarchy (`concept_parents`)
- Positions and the Arguments/Stances that support, oppose, qualify, or hold them
- Argument → Argument responses (the same directed target relation; no extra reverse edge)
- Argument source Works (where an Argument/Stance was made or taken)
- explicit research-note Concept and Argument references (`[[concept:…]]`, `[[argument:…]]`)
- optional Author links for Works already in the graph (`?people=1`)
- optional Research Projects with the Works, People, Concepts, Positions and Arguments their links name (the **Research Projects** filter)

The Graph is read-only. Editing relationships is done on their normal PRKS records.

A Work→Concept or Work→Argument edge means that Work's research notes contain explicit semantic markup. It does not mean the Work is objectively about that Concept, and it is not the same as an Argument source Work.

Graph node IDs are namespaced (`concept:C-…`, `position:P-…`, `person:P-…`) because raw PRKS IDs are not unique across record types. The graph is rebuilt on request from the Library database plus the derived research-reference rows. There is no graph database and no schema migration for rendering.

Graph/offline behavior has dedicated caching and E2E coverage because graph state must remain scoped correctly when several pages are mounted. See [Offline and Sync](Offline-and-Sync.md) for cache variants.

## Linking library research to structured research

Works and notes provide evidence/context; Concepts, Positions, and Arguments provide structured semantics. PRKS is designed so the researcher can move between these views rather than maintain two unrelated databases.

## Local-first behavior

The structured research entities are among the domains covered by durable local-first operations. The exact operation families and current offline coverage are tracked in [docs/local-first-rollout-status.md](https://github.com/Fooftilly/PRKS/blob/master/docs/local-first-rollout-status.md).

## Implementation areas

Relevant code is primarily in:

- `backend/domain/research/concept_rules.py`, `backend/domain/research/position_rules.py`, `backend/domain/research/argument_rules.py`;
- `backend/domain/research/research_graph.py`, `research_network.py`, `research_index.py`;
- `frontend/js/concept-state.js`, `position-state.js`, `argument-state.js`;
- `frontend-app/src/features/concepts/` (Vue Concepts index/detail), `frontend-app/src/features/positions/` (Vue Positions index/detail), `frontend-app/src/features/arguments/` (Vue Arguments & Stances index/detail), `frontend/js/components/concepts.js` (shared research-index helpers + create flow), `arguments.js` (`prksCreateArgumentFromWork` only), `research-graph.js`.

Use those modules plus [Research Graph](https://github.com/Fooftilly/PRKS/blob/master/docs/ui/research-graph.md) and [DESIGN.md](https://github.com/Fooftilly/PRKS/blob/master/DESIGN.md) when changing behavior; this page is an orientation map.
