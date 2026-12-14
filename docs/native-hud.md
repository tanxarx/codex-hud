# Native Codex HUD

Tested on macOS with Codex CLI 0.177.4 and Node 22. From the repository root,
run `npm ci && npm run build`, then `bin/native-hud install`. Review the prompt.
The installer adds marked sections to `$CODEX_HOME/config.toml` (default
`~/.codex/config.toml`). They enable `tui_extensions_statusline`, select the
`codex_hud` provider and register its optional local MCP process using absolute
Node and build paths. Keep both in place. Disable before moving the checkout
or changing Node installations. Rebuild and enable after the move.

Start a fresh interactive `codex` session, inside or outside tmux. This also
works with the existing agent-link zsh integration. The HUD never launches the
proxy or changes its startup policy. A direct launch without the proxy will show
offline or N/A. Existing sessions may retain their previous provider until
reopened. The server only collects metrics on resource reads. It never
initiates a model turn or connects to external services.

## Using the footer

Codex clipped the fourth row on this Mac even with an 82-row terminal.
The three native rows prioritize session identity, context used and quota
remaining. When active, the last row shows tools, agents or tasks. When idle,
it shows Git, cache and elapsed time if available. Narrow panes truncate long
lines. Use compact mode to prioritize the agent name. The protocol supplies
no viewport dimensions.

From another terminal in the checkout run one of the following.

```sh
bin/native-hud show                   # expanded view of recent live footers
bin/native-hud show codex-a1b2c3d4    # exact registered name, possibly shared
bin/native-hud show FULL_THREAD_ID    # exact ID for an unambiguous match
bin/native-hud configure              # interactive preferences
bin/native-hud configure --layout compact --color on --activity off
bin/native-hud configure --layout auto --activity on
bin/native-hud doctor
bin/native-hud disable                # restore the previous configuration
bin/native-hud enable
bin/native-hud uninstall              # also retains personal preferences
```

The preferences file `$CODEX_HOME/native-hud.json` refreshes with each read.
Defaults are `{"layout":"auto","color":true,"activity":true}`. Choose
`normal` to keep idle metadata visible during work, `compact` for short lines,
or `detailed` to put token totals on the third row. The separate expanded
view includes diagnostics in every mode. Activity can be switched off.
[Explore the original layout study](native-preview.html) with synthetic data.

The expanded view is a one-shot read of recent rendered lines over local
Unix sockets in a private `hud-views` directory under Codex home. It requires
the same user and home, and socket paths <=100 bytes. No session snapshot
is saved to disk. A thread can remain visible for five seconds after switching.
The CLI prints full IDs and activity, so review the output before sharing.
The optional agent-link owner socket is queried only for joined endpoints.
Peers exclude the displayed session and service endpoints. No mailbox reads.

The provider uses the displayed native thread ID. It never selects a session
by folder or modification time. New sessions may lack logs or account usage.
Activity, compactions and duration depend on a matching local rollout in the
dated archive. Large logs catch up in 1 MiB chunks. Fork and child source
indexing validates individual records up to 4 MiB. Unverifiable source history
keeps inherited activity hidden until the source is complete and readable.
The cache ratio uses the most recent available turn, falling back to the
session total. Expiry assumes 30 minutes from changed token usage, an estimate
with no guarantee from the service. Diagnostic counts reflect local manifests,
configured MCP servers and config files, not online or loaded state.
Git skips submodules and disables external filters. The memory estimate
uses system-wide RAM.

## Compatibility and recovery

The experimental provider follows Codex's refresh cadence. When a collector
fails, other fields can still render. If the dashboard fails to load, throws or times out, the running MCP process
uses the native model, effort and directory as a minimal fallback. If Node or
the server cannot start, Codex 0.177.4 stays usable but displays “Status line
unavailable”. For a stopped provider, run doctor,
start a new session and reselect **Codex HUD** under `/statusline` if needed.
For an immediate built-in footer use `codex -c 'tui.status_line_provider="default"'`.
Use `bin/native-hud disable` for permanent rollback. If Codex rewrites the
marked sections, inspect them before manual removal. The installer refuses
to overwrite a conflicting provider or silently discard changed sections.

Legacy `cx` and `cxl` retain their separate dashboards. The wrapper selects
the built-in footer for those clients when it detects this provider in the base TOML. No shell files or agent-link settings are modified. If the preexisting
agent-link function itself cannot start, the HUD never runs.

## Optional local plugin

Use this route instead of the managed registration. Disable the managed HUD
first. From a built checkout run the following.

```sh
marketplace=$(node scripts/native-plugin.mjs)
codex plugin marketplace add "$marketplace"
codex plugin add codex-hud@personal-hud
```

Enable **Custom status line** in `/experimental`, restart Codex, then choose
**Codex HUD** in `/statusline`. Keep the printed marketplace path and Node
installation intact. The package includes a private copy of the provider
and TOML library. Codex 0.177.4 passed the plugin-root placeholder literally,
so the generated manifest uses absolute paths for this Mac. Rebuild the
marketplace after changes. The legacy launcher also recognizes this plugin selection.
Select the default status line before running `codex plugin remove
codex-hud@personal-hud` and `codex plugin marketplace remove personal-hud`.

Run `npm test` for regressions and `node scripts/native-smoke.mjs` for an
isolated stdio test and a short provider-only performance sample.
