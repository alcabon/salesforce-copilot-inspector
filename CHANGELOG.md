# Change Log

All notable changes to the "salesforce-copilot-inspector" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

## [0.5.0]

### Added

- Salesforce Skills Library: new **All / Installed** toggle in the toolbar, to list every skill or only the installed ones. It combines with the search
- MCP tab: **Installation log** under the two "Install for Workspace" buttons, showing each step (selection, `sf` commands, default org, access check, file written)
- MCP tab: **Help** button next to each "Install for Workspace" button, explaining what it does, what it writes and what to do next
- MCP tab: **Test** button next to **⟳ from server**, checking each prerequisite (Node.js, npx, a temporary server that starts, default org)
- MCP tab: **Help** button next to **⟳ from server**, explaining what it does and needs; **Run Server** is not a prerequisite

### Changed

- MCP tab: org access is verified with `sf org auth show-access-token --target-org <org> --json` instead of `sf org display`, which now redacts the token. The token is never displayed, logged or saved. The default username comes from `sf config get target-org` and `sf alias list`
- MCP tab: **⟳ from server** no longer needs a default org, shows its progress, and waits up to 2 minutes (instead of 1) for the first server start

### Fixed

- MCP tab: installing no longer overwrites a config file that is not valid JSON (its other servers were lost); the error is reported and the file is left untouched
- MCP tab: after **⟳ from server**, the always-on tools `get_username` and `resume_tool_operation` are listed under **core** only, no longer under every toolset
- MCP tab: when **⟳ from server** fails, it names the failed prerequisite and the reason instead of only "Could not query the MCP server"
- MCP tab: the "Select at least one toolset or tool" warning is now visible
- MCP tab: after an install, the selection is restored exactly from the file just written, so the second install button installs the same toolsets and tools
- MCP tab: the **Run Server** button and the server details are no longer cut off in a narrow sidebar
- MCP tab: **CHECK** accepts `DEFAULT_TARGET_ORG`, reports an expired org session, and tests the Node.js found on the PATH instead of the one embedded in VS Code
- Initialize Project Configuration: the generated `.vscode/mcp.json` no longer lists `sobjects`, a toolset that `@salesforce/mcp` does not have and that prevented the server from starting
- Docs: toolset names and examples now match `@salesforce/mcp` 0.30
- Salesforce Skills Library: ↻ Refresh keeps the current search applied instead of listing every skill while the search box still holds text

## [0.4.0]

### Added

- Workspace tab: new **Initialize Project Configuration** button. A popup lists the 19 standard files from BEST_PRACTICES.md (AGENTS.md, instructions, prompts, custom agents, hooks, MCP, settings, coding-agent setup; no skills), marks the ones that already exist, and creates only the selected missing files. Existing files are never overwritten
- Initialize Project Configuration: generated files use the API version and package directory from `sfdx-project.json`; the generated hook blocks Salesforce CLI deploys and deletes that name no target org or a protected one (bash and PowerShell versions); the MCP configuration uses `DEFAULT_TARGET_ORG` instead of a personal username
- Docs: new [RULES_AND_ORDERS.md](RULES_AND_ORDERS.md) — when and in which order instructions, skills, prompts, agents, hooks, extensions and settings are triggered, agents vs skills, worked examples, and how to verify what was used
- Docs: new [BEST_PRACTICES.md](BEST_PRACTICES.md) — recommended Copilot configuration for a Salesforce DX project, with ready-to-copy files, MCP and cloud coding agent setup, and anti-patterns
- README: links to both guides and documentation of the new button

## [0.3.0]

### Added

- Skill Usage Monitor: new editor panel showing how often GitHub Copilot and Claude Code use each skill, read from local chat sessions, Claude Code transcripts and `~/.claude.json` counters
- Skill Usage Monitor: activity chart, per-skill table (uses, last use, workspaces, install location), unused installed skills, Claude Code plugin usage
- Skill Usage Monitor: period / agent / current-workspace filters and buttons that run `/skill-doctor`, `/doctor`, `/plugin` and `/usage` in a terminal
- Sidebar: new 📈 Usage button next to Summary; new "Open Skill Usage Monitor" command
- Checks tab: new **Help** button on each category header (Instructions, Skills, Prompts, Agents, Copilot Hooks, Extensions, Settings) opening a popup with: when it is triggered, format, location, common use, an example, tips and what the tab checks
- Salesforce Skills Library: batch installs run behind a cancellable progress notification and end with a summary; installed skills are unticked, failed ones stay selected for a retry

### Fixed

- Salesforce Skills Library: "Install Selected" asks for the install location once for the whole batch instead of once per skill (the repeated pickers were dismissed and cancelled the batch)
- Salesforce Skills Library: GitHub downloads now time out after 20 s, so a stalled request can no longer leave an install hanging
- Salesforce Skills Library: binary assets are written byte-for-byte instead of being corrupted by UTF-8 decoding; a references/assets download failure (e.g. GitHub rate limit) is now reported instead of silently ignored
- Salesforce Skills Library: ↻ Refresh now clears the "installed" badge of skills deleted from disk (the installed list was only ever added to)
- Checks tab: deleting a skill now removes its whole folder (`SKILL.md`, `references/`, `assets/`) instead of only `SKILL.md`, which left an orphaned folder behind
- Skill validation: fixed a false "metadata must be a key-value map, not a YAML list" error on skills whose `metadata:` map contains nested lists (e.g. `relatedSkills:` in forcedotcom/sf-skills); only the map's direct children are now considered

## [0.2.0]

- Salesforce Skills Library: added checkboxes to the skills table for selecting several skills at once
- Salesforce Skills Library: added an "Install Selected" button that installs every ticked skill in one batch, reporting progress as it goes
- Salesforce Skills Library: the header checkbox selects or unselects only the skills matching the active search filter, leaving selections made under other filters untouched
- Salesforce Skills Library: the stats line now shows the number of selected skills next to the total
- Packaging: excluded the `doc/` and `.sf/` folders from the published extension

## [0.1.1]

- Salesforce Skills Library: table columns are now resizable via drag handles
- Salesforce Skills Library: increased font sizes across the panel for readability
- Sidebar (Checks / Workspace / Personal / MCP tabs): increased font sizes across the panel for readability

## [0.1.0]

- Initial release