# Optional repository visualizations

This maintainer-only tool does not run PRKS or connect to a Library. It does not install packages, add CI jobs, or change the product's dependencies. Run the launcher from your existing PRKS checkout, using its Python virtual environment if available. It analyzes a temporary snapshot of the committed Git revision, never the working tree or the private Library.

## Setup (Linux)

Use the existing Python virtual environment. The launcher needs only the standard library. Git, Java, npm and Graphviz are independent of the Python environment. Optional tools and reports live in the Git-ignored .repo-viz/ directory in this checkout. Install Git, Python, Node.js, npm, Graphviz and a compatible Java runtime through your distribution. The tools used for the initial setup were CodeCharta 2.4.0, dependency-cruiser 18.9.1, TypeScript 5.9.3, Vue compiler 3.5.46 and Structurizr local v2026.10.26. Java 25 works with this setup.

For an existing installation, move or copy its tools/ directory into .repo-viz/tools/; do not move the old analysis checkout or reports. For a fresh install, create the directory and install the optional tools there, not in the PRKS frontend. Review package installation scripts before approving them. Use the official Structurizr download and verify the distribution before running it.

~~~sh
mkdir -p .repo-viz/tools
npm install --prefix .repo-viz/tools --save-exact codecharta-analysis@2.4.0 dependency-cruiser@18.9.1 typescript@5.9.3 @vue/compiler-sfc@3.5.46
curl -fL https://download.structurizr.com/structurizr.war -o .repo-viz/tools/structurizr.war
~~~

The download URL follows upstream releases; confirm the installed version. See [Structurizr](https://docs.structurizr.com/local), [CodeCharta](https://codecharta.com/) and [dependency-cruiser](https://github.com/sverweij/dependency-cruiser).

### Optional additional tools

The backend graphs reuse the existing Import Linter pin (2.17). Install its UI extra and Pylint (which supplies Pyreverse) into the existing virtual environment, respecting the runtime constraints. No automatic installation or runtime dependency changes are made. For example, with uv:

~~~sh
uv pip install --python .venv/bin/python -c requirements.txt -c requirements-dev.txt 'import-linter[ui]==2.17' pylint
~~~

If using pip instead of uv, run the equivalent with ./.venv/bin/python -m pip install -c requirements.txt -c requirements-dev.txt. Use a Pylint release supporting the Python version in your environment. On Arch Linux, install Gource with sudo pacman -S --needed gource. Graphviz is also required.

The Storybook viewer reuses frontend-app/node_modules and the existing Storybook script; install the existing lockfile with npm ci in frontend-app if needed (Node 24 as required by PRKS). Swagger reuses the installed swagger-ui-dist package from tools/frontend-vendor/node_modules, or the matching generated frontend/vendor/swagger-ui assets with their recorded hashes. If neither is available, run npm ci in tools/frontend-vendor to install the existing vendor lockfile. The analyzer never installs these packages itself.

## Commands (from your PRKS checkout)

If no virtual environment is present, use python3 instead; no extra Python packages are needed.

Run the launcher with no arguments for an interactive numbered menu:

~~~sh
./.venv/bin/python scripts/repo_viz.py
~~~

Choose all reports, an individual report generator, one of the interactive viewers, the report dashboard, command help, or exit. Each selection runs one action. Invalid selections are prompted again. Exit and end-of-input do not create reports. Without an interactive terminal, specify a command instead of prompting.

Use the explicit commands for direct access or automation:

~~~sh
./.venv/bin/python scripts/repo_viz.py --help
./.venv/bin/python scripts/repo_viz.py update --help
./.venv/bin/python scripts/repo_viz.py update
./.venv/bin/python scripts/repo_viz.py update structurizr
./.venv/bin/python scripts/repo_viz.py update codecharta
./.venv/bin/python scripts/repo_viz.py update dependencies
./.venv/bin/python scripts/repo_viz.py update backend-dependencies
./.venv/bin/python scripts/repo_viz.py update schema
./.venv/bin/python scripts/repo_viz.py update uml
./.venv/bin/python scripts/repo_viz.py update swagger
./.venv/bin/python scripts/repo_viz.py open
./.venv/bin/python scripts/repo_viz.py serve
./.venv/bin/python scripts/repo_viz.py explore
./.venv/bin/python scripts/repo_viz.py storybook
./.venv/bin/python scripts/repo_viz.py swagger
./.venv/bin/python scripts/repo_viz.py gource
~~~

Update analyzes the current committed HEAD, including on a feature branch or detached HEAD. It does not fetch, pull, merge, or modify your working files. Pull the repository normally when you want newer source. A short-lived local Git clone shares the existing object store and checks out only committed files; it is removed when generation ends. This retains Git history for CodeCharta without a persistent second clone. A shallow checkout has incomplete history. Dirty edits, ignored and untracked files are excluded. Tracked symlinks, submodules and known local data paths are refused. The model and documentation come from the analyzed revision. This does not sandbox the installed analyzers; use trusted tools and committed source.

Reports live in .repo-viz/reports/<tool>/revisions/. Each tool's latest symlink selects its newest successful report. An update of only one tool does not relabel the others. The index records each report's own source revision. A failed generation or model inspection does not replace a successful report. Update all reports skips missing optional tools with a named diagnostic and publishes the available reports. An explicit update of a missing tool fails. Other analysis failures still fail the update. Keep or delete old report directories manually. Existing reports created by the earlier standalone script remain untouched.

Open the CodeCharta map (.repo-viz/reports/codecharta/latest/prks.cc.json.gz) in [Web Studio](https://codecharta.com/visualization/app/index.html), and use the report index for dependency graphs. Start serve to see the latest validated model at http://localhost:8092. It binds to localhost; it is not a public server. Restart serve after updating the model; saved layouts belong to the individual generated workspace. Stop the earlier standalone viewer if port 8092 is occupied.

## Additional visualizations

- Backend dependencies: Import Linter drawgraph generates SVG and DOT views of the backend and its domain packages, including import totals, module counts and cycle breakers. These are static imports, not runtime calls or the result of the CI architecture contracts.
- Import Linter Explorer: opens the upstream local browser UI for backend, with drill-down. It uses the committed snapshot and runs in the foreground until closed.
- Database relationships: Graphviz renders the committed normalized catalog snapshot, not a live database. The overview includes every table and foreign-key constraint (sequence objects are excluded). Focused views show columns, types, nullability and nearby referenced tables for identity, Works/Assets, People, organization, research, documents, sync/jobs/recovery and derived state. Arrows point from the referencing table to the referenced table; tooltips include the constraint definition, including composite keys. No inferred foreign keys. The raw snapshot and coverage summary are included.
- Python UML: Pyreverse creates class and package SVG diagrams for HTTP, identity, storage, synchronization and PDF packages. Static UML cannot prove runtime behavior.
- Storybook: build the existing synthetic component catalogue from the temporary committed source snapshot using the checkout's installed frontend dependencies. Serve only its generated static assets on http://localhost:6006. Vite may write its ordinary dependency caches in the installed modules. Keep the installed modules consistent with the analyzed lockfile. This does not start PRKS or a Vite development server.
- Swagger: generate the offline reference from the committed OpenAPI document, then run swagger and open http://localhost:8093. It uses local Swagger UI assets, disables submission and remote validation, and blocks network requests in the viewer. No running PRKS instance or credentials are needed.
- Gource: opens a desktop animation of the Git history in the temporary snapshot. It is not a batch report and does not require a live PRKS instance.

Interactive viewers are never started by update. They run in the foreground; stop with Ctrl+C or close the viewer. Only the generated report directory is served by Swagger. The visualization tools are not security boundaries for untrusted source or installed packages.

## Maintaining the model

- workspace.dsl is the curated model of implemented process, ownership and integration boundaries.
- documentation/ supplies navigation and concise workflow summaries inside Structurizr.
- decisions/ contains reference summaries of existing accepted decisions, not a new decision system. The canonical linked source owns each decision.
- The generator checks source links, substitutes the exact analyzed commit, adds tracked package and schema inventory, and runs Structurizr validate and inspect. Do not hide inspection errors by disabling rules.

When a PR changes a modeled boundary or process role, update the relevant authoritative architecture documentation and the affected model or summary. Review source link changes and run the optional structurizr generation when available. Do not add every module or infer architecture from static imports. CodeCharta and dependency-cruiser provide measured source views; they cannot capture every JavaScript global, dynamic runtime call, SQL relationship or semantic dependency.

No generated reports, local tool installs, server state, secrets, or private library contents belong in Git.
