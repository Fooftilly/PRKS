# Optional repository visualizations

This maintainer-only tool does not run PRKS or connect to a Library. It does not install packages, add CI jobs, or change the product's dependencies. All analysis uses a separate clean public PRKS checkout; never point analysis tools at private research data or an ordinary working copy.

## Setup (Linux)

Reuse the existing visualization installation, if present. The default working directory is ~/.local/share/prks-viz (override it with the VIZ environment variable or --root before the command). Install Git, Python, Node.js, npm, Graphviz and a compatible Java runtime through your distribution. The tools used for the initial setup were CodeCharta 2.4.0, dependency-cruiser 18.9.1, TypeScript 5.9.3, Vue compiler 3.5.46 and Structurizr local v2026.10.26. Java 25 works with this setup.

For a fresh install, create the directory and install the optional tools there, not in the PRKS frontend. Review package installation scripts before approving them. Use the official Structurizr download and verify the distribution before running it.

~~~sh
export VIZ="$HOME/.local/share/prks-viz"
mkdir -p "$VIZ/tools"
npm install --prefix "$VIZ/tools" --save-exact codecharta-analysis@2.4.0 dependency-cruiser@18.9.1 typescript@5.9.3 @vue/compiler-sfc@3.5.46
curl -fL https://download.structurizr.com/structurizr.war -o "$VIZ/tools/structurizr.war"
~~~

The download URL follows upstream releases; confirm the installed version. See [Structurizr](https://docs.structurizr.com/local), [CodeCharta](https://codecharta.com/) and [dependency-cruiser](https://github.com/sverweij/dependency-cruiser).

## Commands (from a PRKS checkout)

~~~sh
python scripts/repo_viz.py --help
python scripts/repo_viz.py update --help
python scripts/repo_viz.py update
python scripts/repo_viz.py update structurizr
python scripts/repo_viz.py update codecharta
python scripts/repo_viz.py update dependencies
python scripts/repo_viz.py update --no-pull
python scripts/repo_viz.py open
python scripts/repo_viz.py serve
~~~

Update fetches master into the separate source checkout and advances it only by fast-forward. With --no-pull it analyzes the current clean revision, including a manually checked-out preview branch. The Structurizr template, documentation and decision summaries are read from that analyzed revision. A revision before this feature was introduced cannot generate the model. Other reports can still be generated independently. The updater refuses untracked/ignored files, tracked symlinks and submodules. It does not delete them.

Reports live in reports/<tool>/revisions/ under the working directory. Each tool's latest symlink selects its newest successful report. An update of only one tool does not relabel the others. The index records each report's own source revision. A failed generation or model inspection does not replace a successful report. Keep or delete old report directories manually. Existing maps/ and structurizr/ directories created by the earlier standalone script remain untouched.

Open the CodeCharta map (reports/codecharta/latest/prks.cc.json.gz) in [Web Studio](https://codecharta.com/visualization/app/index.html), and use the report index for dependency graphs. Start serve to see the latest validated model at http://localhost:8092. It binds to localhost; it is not a public server. Restart serve after updating the model; saved layouts belong to the individual generated workspace. Stop the earlier standalone viewer if port 8092 is occupied.

## Maintaining the model

- workspace.dsl is the curated model of implemented process, ownership and integration boundaries.
- documentation/ supplies navigation and concise workflow summaries inside Structurizr.
- decisions/ contains reference summaries of existing accepted decisions, not a new decision system. The canonical linked source owns each decision.
- The generator checks source links, substitutes the exact analyzed commit, adds tracked package and schema inventory, and runs Structurizr validate and inspect. Do not hide inspection errors by disabling rules.

When a PR changes a modeled boundary or process role, update the relevant authoritative architecture documentation and the affected model or summary. Review source link changes and run the optional structurizr generation when available. Do not add every module or infer architecture from static imports. CodeCharta and dependency-cruiser provide measured source views; they cannot capture every JavaScript global, dynamic runtime call, SQL relationship or semantic dependency.

No generated reports, local tool installs, server state, secrets, or private library contents belong in Git.
