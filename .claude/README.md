# Claude Code project config

Project skills, subagent and local file-tool permission rules. Personal overrides stay out of git (see root `.gitignore`). The repository does not install or configure a local SonarQube CLI or MCP server. SonarCloud analysis remains in CI.

Repository permission rules apply in local Claude Code and single-repository cloud sessions outside a project's threads; they do not apply in cloud project threads or to shell commands. Follow `docs/secure-coding.md` for the actual boundaries.

## Local-only files

| Path | Tracked? |
| --- | --- |
| `.claude/settings.json` | Yes (file-tool permission rules) |
| `.claude/settings.local.json` | No (personal overrides) |
| `.codex/` | No (Codex integrate may write absolute machine paths) |

## Skills

Start Claude Code from the repository root. See `skills/*/SKILL.md` for opt-in commands. Existing AGENTS.md rules apply.

Smoke-test in a disposable checkout: confirm all nine skills and `prks-change-auditor` are discovered. On a synthetic diff, verify `/no-comments report-only` and `/prks-review` actually delegate to the auditor without editing or posting; fallback is not a delegation pass. Verify `/no-comments` on a synthetic diff that mixes redundant narration with comments it must keep (a sync or lock-order rule, a license header, a lint directive): it removes only the narration. Use `/verify-feature` on an isolated test and confirm the reported result matches the actual run. These are manual checks, not CI evidence.
