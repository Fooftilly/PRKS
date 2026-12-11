# Optional repository visualizations

This maintainer-only tool does not run PRKS or connect to a Library. It can install missing optional tools only with explicit consent. It does not add CI jobs or change the product's dependency manifests. Run the launcher from your existing PRKS checkout, using its Python virtual environment if available. It analyzes a temporary snapshot of the committed Git revision, never the working tree or the private Library.

## Setup (Linux, macOS and Windows)

Use the existing Python virtual environment (Python 3.14 or later). The launcher needs only the standard library. The same commands work on Linux, macOS and native Windows with the appropriate interpreter: ./.venv/bin/python on Linux/macOS, or .venv/Scripts/python.exe on Windows (PowerShell). Git, Java, npm, Graphviz and Gource are native tools or separate runtimes, not Python packages. Optional tools and reports live in the Git-ignored .repo-viz/ directory in this checkout. Install Git, Python, Node.js, npm, Graphviz and a compatible Java runtime through your OS package manager or their official distributions. Node 24 is required for PRKS's frontend catalogue. Structurizr requires Java 21 or newer; CodeCharta requires Java 22 or newer. The launcher checks these versions before use. Storybook checks the committed frontend Node.js engine range before building. Set JAVA_HOME to your chosen installed Java runtime, or make java available on PATH. The launcher searches .repo-viz/tools/bin, its optional npm island, the running Python interpreter's executable directory, the selected Java runtime and the system PATH. Portable native tool distributions may be extracted into .repo-viz/tools/bin with their companion libraries and resources. The tools used for the initial setup were CodeCharta 2.4.0, dependency-cruiser 18.9.1, TypeScript 5.9.3, Vue compiler 3.5.46 and Structurizr local v2026.10.26. Java 25 works with this setup.

### Read-only native dependency check

Use menu option 17, or run:

~~~sh
python scripts/repo_viz.py check
~~~

This checks every native tool independently, even if Git is missing. It lists the selected executable, detected version where supported, incompatible Java and Storybook Node.js versions, and platform-specific manual installation guidance. It does not start Gource to detect its version or verify GPU/display support. It never creates .repo-viz, clones a repository, installs tools, or starts a report generator, even with --yes. It exits with status 1 if any listed native tool is missing, cannot report its version, or fails a checked version requirement. Missing optional tools do not prevent unrelated report targets from working. The check is a native-tool inventory, not proof that every analyzer package or report is ready.

The Storybook engine range in the inventory comes from the working checkout's frontend manifest; the actual Storybook launch checks the committed manifest. Use setup after resolving the native prerequisites to configure missing optional packages.

### Consent-based setup

Start the launcher with your existing Python virtual environment, or use the system Python when the checkout's .venv has not yet been created. The launcher searches the existing .venv, specialized npm islands, the optional .repo-viz/tools island and PATH before offering an installation.

~~~sh
python scripts/repo_viz.py setup
python scripts/repo_viz.py setup structurizr
python scripts/repo_viz.py setup storybook
~~~

Menu option 16 checks the optional tools. Report generation and viewer commands also check only their own prerequisites. The launcher shows the proposed package-manager commands or download URL and destination, and asks before installing. The default is no. Without a terminal it never prompts or installs unless you explicitly authorize optional installs and report refreshes with the global --yes option:

~~~sh
python scripts/repo_viz.py --yes setup
python scripts/repo_viz.py --yes update dependencies
python scripts/repo_viz.py --yes serve
~~~

- Structurizr: if absent, download its official current WAR into .repo-viz/tools, with a bounded HTTPS curl transfer and archive validation before atomic publication. The official current-release URL is not checksum-pinned; review the upstream distribution before approving execution.
- CodeCharta and dependency-cruiser: reuse installed commands first. Install missing analyzers in the optional local npm island. Use the checked-in frontend's Vue and TypeScript pins for dependency-cruiser, and verify that the selected analyzer supports both .vue and .ts before generating graphs. npm may execute dependency lifecycle scripts; approve only trusted packages.
- Import Linter and Pyreverse: reuse installed tools and the existing .venv. If required, offer to create .venv and install the missing tool with uv or pip, constrained by the committed PRKS requirements. The Import Linter Explorer additionally requires the UI extra. No system Python installation or global npm installation is performed.
- Storybook and Swagger: reuse frontend-app/node_modules and tools/frontend-vendor/node_modules, or the already built matching Swagger assets. If unavailable, offer npm ci against the existing matching committed lockfile. npm ci replaces only that island's node_modules and can execute lifecycle scripts. Dirty or mismatching manifests are refused; use the matching checkout.
- Native tools: Git, Java, Node/npm, curl, Graphviz and Gource are installed via the OS or official distributions. The launcher checks for them, groups missing native prerequisites for installations where possible, and gives manual installation guidance, but never runs sudo, installs global/system packages, or downloads an arbitrary native executable. On Arch use pacman (for example, sudo pacman -S --needed graphviz gource); on Debian/Ubuntu use apt; on macOS use Homebrew; on Windows use the official distributions. Gource requires a graphical session and is not required by report generation.

See [Structurizr](https://docs.structurizr.com/local), [CodeCharta](https://codecharta.com/) and [dependency-cruiser](https://github.com/sverweij/dependency-cruiser).

## Commands (from your PRKS checkout)

If no virtual environment is present, use a supported python3 (Linux/macOS) or python (Windows) instead. No extra Python packages are needed by the launcher itself. All the following examples use the Linux/macOS interpreter path; substitute .venv/Scripts/python.exe on Windows. The command names and options are identical. The source-only launcher tests can run on each OS with `python -m unittest discover -s tests -p test_repo_viz.py` using the selected interpreter; optional external tools are not required for those tests.

Run the launcher with no arguments for an interactive numbered menu:

~~~sh
./.venv/bin/python scripts/repo_viz.py
~~~

Choose all reports, an individual report generator, one of the interactive viewers, the report dashboard, setup, the read-only native-tool check, command help, or exit. Each selection runs one action. Invalid selections are prompted again. Exit and end-of-input do not create reports. Without an interactive terminal, specify a command instead of prompting.

Use the explicit commands for direct access or automation:

~~~sh
./.venv/bin/python scripts/repo_viz.py --help
./.venv/bin/python scripts/repo_viz.py check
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

Reports live in .repo-viz/reports/<tool>/revisions/. Each tool's ordinary latest.txt pointer selects its newest successful report under revisions/. No directory symlink privilege is needed. The report index links directly to the selected revision files. If you used the earlier draft's symlink layout, generate reports once again; the old revision directories are preserved. An update of only one tool does not relabel the others. The index records each report's own source revision. A failed generation or model inspection does not replace a successful report. Update all reports skips missing optional tools with a named diagnostic and publishes the available reports. An explicit update of a missing tool fails. Other analysis failures still fail the update. Keep or delete old report directories manually. Existing reports created by the earlier standalone script remain untouched.

Open the selected CodeCharta map in [Web Studio](https://codecharta.com/visualization/app/index.html). The Repository Atlas dashboard shows each report group, generated revision, file links, missing and outdated status, search, filters, theme selection and copyable commands. Use open to regenerate the dashboard from existing report pointers and the current HEAD, including before any report has been generated; no analyzer is run by open. The dashboard is a self-contained local HTML file. Start serve to see the latest validated model at http://localhost:8092. It binds to localhost; it is not a public server. The serve and swagger commands offer to generate missing or incomplete reports, or refresh reports from a different HEAD, before opening the viewer. Decline a refresh to open an existing complete older report with a warning. Declining a missing report cancels the launch. Noninteractive commands require --yes to generate missing reports or refresh old reports automatically. Restart serve after updating the model; saved layouts belong to the individual generated workspace. Stop the earlier standalone viewer if port 8092 is occupied.

## Frontend dependency graph links

Click a source node in the interactive Vue graph or open a linked SVG directly to browse its source file or directory on GitHub at the exact analyzed commit. Hover and right-click still highlight dependencies in the interactive graph. Source navigation requires GitHub access and a commit available in the repository; analysis and graph rendering remain local and work without a network connection. A local-only commit must be published before its GitHub source links can resolve. Regenerate the dependency reports with `python scripts/repo_viz.py update dependencies` to repair links in previously generated reports.

## Additional visualizations

- Backend dependencies: Import Linter drawgraph generates SVG and DOT views of the backend and its domain packages, including import totals, module counts and cycle breakers. These are static imports, not runtime calls or the result of the CI architecture contracts.
- Import Linter Explorer: opens the upstream local browser UI for backend, with drill-down. It uses the committed snapshot and runs in the foreground until closed.
- Database relationships: Graphviz renders the committed normalized catalog snapshot, not a live database. The overview includes every table and foreign-key constraint (sequence objects are excluded). Focused views show columns, types, nullability and nearby referenced tables for identity, Works/Assets, People, organization, research, documents, sync/jobs/recovery and derived state. Arrows point from the referencing table to the referenced table; tooltips include the constraint definition, including composite keys. No inferred foreign keys. The raw snapshot and coverage summary are included.
- Python UML: Pyreverse creates class and package SVG diagrams for HTTP, identity, storage, synchronization and PDF packages. Static UML cannot prove runtime behavior.
- Storybook: build the existing synthetic component catalogue from the temporary committed source snapshot using the checkout's installed frontend dependencies. Serve only its generated static assets on http://localhost:6006. On Windows it uses a temporary NTFS directory junction to the installed modules instead of requiring symbolic-link privileges; on Linux/macOS it uses a temporary symlink. The link is removed after building. Vite may write its ordinary dependency caches in the installed modules. Keep the installed modules consistent with the analyzed lockfile. This does not start PRKS or a Vite development server.
- Swagger: generate the offline reference from the committed OpenAPI document, then run swagger and open http://localhost:8093. It uses local Swagger UI assets, disables submission and remote validation, and blocks network requests in the viewer. No running PRKS instance or credentials are needed.
- Gource: opens a desktop animation of the Git history in the temporary snapshot. It is not a batch report and does not require a live PRKS instance.

The launcher uses an OS-managed update lock and Python's browser selection for the report dashboard. Native Windows, macOS and Linux share the same report layout and menu; the availability and behavior of the upstream native tools still depends on OS, installed runtime and graphics support. Interactive viewers are never started by update. They run in the foreground; stop with Ctrl+C or close the viewer. Only the generated report directory is served by Swagger. The visualization tools are not security boundaries for untrusted source or installed packages.

## Maintaining the model

- workspace.dsl is the curated model of implemented process, ownership and integration boundaries.
- documentation/ supplies navigation and concise workflow summaries inside Structurizr.
- decisions/ contains reference summaries of existing accepted decisions, not a new decision system. The canonical linked source owns each decision.
- The generator checks source links, substitutes the exact analyzed commit, adds tracked package and schema inventory, and runs Structurizr validate and inspect. Do not hide inspection errors by disabling rules.

When a PR changes a modeled boundary or process role, update the relevant authoritative architecture documentation and the affected model or summary. Review source link changes and run the optional structurizr generation when available. Do not add every module or infer architecture from static imports. CodeCharta and dependency-cruiser provide measured source views; they cannot capture every JavaScript global, dynamic runtime call, SQL relationship or semantic dependency.

No generated reports, local tool installs, server state, secrets, or private library contents belong in Git.
