# Development Workflow

PRKS has repository-level guidance for both human and agent contributors. Read it before making implementation changes.

## Read the right authority

- `README.md` — exact run/config/safety contracts (host/port, Docker publish, env vars, schema version, auth warning).
- `AGENTS.md` — implementation constraints, testing policy, architecture rules, and contributor guidance.
- `DESIGN.md` and `docs/ui/` — UI/UX design and interaction rules.
- `docs/wiki/` — detailed current feature/user behavior and stable cross-cutting orientation.
- `docs/local-first-*.md` — local-first design/current rollout.
- `SECURITY.md` — security reporting and security-specific rules.
- `docs/secure-coding.md` — secure coding rules, the Security impact section of each pull request, and reviewer duties.

The wiki should not silently replace any of those authorities.

## Make changes by domain boundary

PRKS has several places where superficially simple field updates are actually domain aggregates—Work source identity, synchronization families, PDF annotation generations, and workspace TabContexts are examples.

Before modifying an API/DB/UI field, trace:

1. the canonical backend reader/writer;
2. the frontend reader/writer;
3. offline/local-store behavior;
4. browse/index projections;
5. backup/migration implications;
6. tests that encode the invariant.

## Testing during development

Prefer unit/API/structural/Node tests while iterating. Run a relevant E2E feature/module after the vertical slice is complete when browser behavior matters. Use the full E2E gate as a final regression check rather than the inner development loop.

A pull request push runs a small browser set in one job. When the pull request is ready, add the label `full-e2e`: it runs the full browser suite and, for a change that reaches the production image, the deployment validation. A merge requires those results on the current head. While they are missing, GitHub shows `Full E2E gate` and `Deployment validation gate` as expected.

See [Testing](Testing.md) and `AGENTS.md` for the exact current policy.

## Documentation updates

When a code change modifies exact startup, configuration, or safety contracts (host/port, Docker publish, env vars, schema version, auth warning), update the README.

When it changes detailed current feature or user-visible command behavior, update the relevant wiki source page (for example [User Guide](User-Guide.md), [Workspace Tabs and Split View](Workspace-Tabs-and-Split-View.md), or [Research Network](Research-Network.md)) rather than expanding the README into a second manual.

When it changes stable architecture/user concepts, update the relevant wiki source page.

When it changes local-first coverage, update `docs/local-first-rollout-status.md` and any detailed sync design notes required by the milestone.

When contributor rules or architectural invariants change, update `AGENTS.md`.

When visual/interaction contracts change, update `DESIGN.md` or the file in `docs/ui/` that has the rule.

## Wiki changes

Edit `docs/wiki/*.md` in the normal repository branch/PR. After merge, the Wiki publishing workflow mirrors the source pages to the GitHub Wiki.

Do not make long-lived edits only in the GitHub Wiki UI: those changes bypass code review and can drift from the repository source.

## Generated artifacts and private data

Documentation screenshots, UX artifacts, and demo data must use testing/synthetic/public-domain content. Do not publish screenshots from a real personal research library.
