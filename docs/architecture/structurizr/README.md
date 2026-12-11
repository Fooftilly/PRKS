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

## Commands (from your PRKS checkout)

If no virtual environment is present, use python3 instead; no extra Python packages are needed.

Run the launcher with no arguments for an interactive numbered menu:

~~~sh
./.venv/bin/python scripts/repo_viz.py
~~~

Choose all reports, one of the three report generators, the report dashboard, the Structurizr viewer, command help, or exit. Each selection runs one action. Invalid selections are prompted again. Exit and end-of-input do not create reports. Without an interactive terminal, specify a command instead of prompting.

Use the explicit commands for direct access or automation:

~~~sh
./.venv/bin/python scripts/repo_viz.py --help
./.venv/bin/python scripts/repo_viz.py update --help
./.venv/bin/python scripts/repo_viz.py update
./.venv/bin/python scripts/repo_viz.py update structurizr
./.venv/bin/python scripts/repo_viz.py update codecharta
./.venv/bin/python scripts/repo_viz.py update dependencies
./.venv/bin/python scripts/repo_viz.py open
./.venv/bin/python scripts/repo_viz.py serve
~~~

Update analyzes the current committed HEAD, including on a feature branch or detached HEAD. It does not fetch, pull, merge, or modify your working files. Pull the repository normally when you want newer source. A short-lived local Git clone shares the existing object store and checks out only committed files; it is removed when generation ends. This retains Git history for CodeCharta without a persistent second clone. A shallow checkout has incomplete history. Dirty edits, ignored and untracked files are excluded. Tracked symlinks, submodules and known local data paths are refused. The model and documentation come from the analyzed revision. This does not sandbox the installed analyzers; use trusted tools and committed source.

Reports live in .repo-viz/reports/<tool>/revisions/. Each tool's latest symlink selects its newest successful report. An update of only one tool does not relabel the others. The index records each report's own source revision. A failed generation or model inspection does not replace a successful report. Keep or delete old report directories manually. Existing reports created by the earlier standalone script remain untouched.

Open the CodeCharta map (.repo-viz/reports/codecharta/latest/prks.cc.json.gz) in [Web Studio](https://codecharta.com/visualization/app/index.html), and use the report index for dependency graphs. Start serve to see the latest validated model at http://localhost:8092. It binds to localhost; it is not a public server. Restart serve after updating the model; saved layouts belong to the individual generated workspace. Stop the earlier standalone viewer if port 8092 is occupied.

## Maintaining the model

- workspace.dsl is the curated model of implemented process, ownership and integration boundaries.
- documentation/ supplies navigation and concise workflow summaries inside Structurizr.
- decisions/ contains reference summaries of existing accepted decisions, not a new decision system. The canonical linked source owns each decision.
- The generator checks source links, substitutes the exact analyzed commit, adds tracked package and schema inventory, and runs Structurizr validate and inspect. Do not hide inspection errors by disabling rules.

When a PR changes a modeled boundary or process role, update the relevant authoritative architecture documentation and the affected model or summary. Review source link changes and run the optional structurizr generation when available. Do not add every module or infer architecture from static imports. CodeCharta and dependency-cruiser provide measured source views; they cannot capture every JavaScript global, dynamic runtime call, SQL relationship or semantic dependency.

No generated reports, local tool installs, server state, secrets, or private library contents belong in Git.
