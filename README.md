# Datadog Pi Plugin

Query Datadog from the [Pi coding agent](https://pi.dev/). Ask about logs, metrics, traces, dashboards, monitors, and more.

## Features

- **Multi-org connections and live switching** — connect multiple Datadog orgs (including on the same site) through `/datadog`, keep credentials isolated per org, verify `datadog://mcp/whoami` before executing tools, and let the agent switch between saved orgs mid-prompt via `ddconfig` without editing config or restarting Pi.
- **Live toolset configuration** — toggle between server defaults, all GA toolsets, or preview toolsets per org or per project via `/datadog toolsets`, or let the agent reconfigure toolsets on the fly with `ddtoolsets` without bouncing your session.
- **Native Pi codemode and `tool_search` integration** — automatically detects Pi 1.9+/1.10+ codemode (and `tool_search`) and exposes Datadog tools under the `mcp__datadog` namespace with pending-namespace background sync, falling back to a single low-token `datadog` proxy tool when codemode isn't active.
- **Interactive Datadog visualizations (MCP Apps)** — renders Datadog charts and widgets locally in Pi's terminal on macOS via `ddviz`, with clickable previews and a `Shift+→` panel.

## What you need

- A [Datadog](https://www.datadoghq.com/) account with the [required permissions](https://docs.datadoghq.com/mcp_server/setup/#required-permissions)
- The [Pi coding agent](https://pi.dev/)

## Getting started

Install the plugin, restart Pi, and open the connection screen:

```bash
pi install npm:@datadog/pi-plugin
```

```text
/datadog
```

Choose your Datadog site and complete browser sign-in. Pi verifies the organization and saves the connection. There's no profile name or default-setting step: your first connection becomes the default automatically.

On Linux — including remote workspaces — sign-in runs `xdg-open` from `PATH` so browser- and port-forwarding shims work out of the box. The sign-in dialog also shows the authorization URL (clickable and copyable) alongside an input box where you can paste the redirect URL from your browser's address bar if your browser is on another machine or loopback forwarding isn't available.

Then ask a Datadog question:

```text
Show me error logs for the checkout service from the last hour.
```

Credentials are reused across projects, and tokens refresh silently. Ordinary queries never launch browser sign-in. If authorization expires or is revoked, open `/datadog` and choose **Sign in again**.

If you already have a `datadog` server configured in `~/.pi/agent/mcp.json` (or `.pi/mcp.json`), remove it or set `"enabled": false` so you don't end up with two separate Datadog sign-ins (`/mcp` and `/datadog`). When both are active, the plugin detects the collision and falls back to its `datadog` proxy tool instead of registering `mcp__datadog` in codemode.

## One organization or several

With one saved connection, `/datadog` shows a simple connection menu. You don't need to manage profiles.

Choose **Connect another organization** to add another org, including one on the same Datadog site. Existing credentials and your default connection are preserved. Once you have multiple connections, `/datadog` shows a searchable organization picker:

- Type to search by organization, label, or domain.
- Use the arrow keys and Enter to switch this session's connection.
- Press Tab for connection details: toolsets, an optional label, defaults, sign-in, sign-out, or removal.
- Press Escape to close the screen without switching.

The connection picker marks the current organization, and tool results record their originating organization. Switching closes the interactive visualization panel; transcript screenshots remain associated with the old organization.

A switch applies to the current Pi session, not other running sessions. Resuming or branching a session restores its selection. **Use by default for new sessions** changes the global default; **Use for this project** writes a project selection instead. Neither retargets existing sessions. If a selected connection is removed or its configuration is invalid, the plugin stops rather than silently choosing another organization.

Switching doesn't erase earlier results from the conversation. Use separate Pi sessions if you don't want results from different organizations in the same model context.

## Toolsets and diagnostics

Use `/datadog toolsets`, or the connection screen, to configure toolsets for the selected organization. The existing searchable picker supports server defaults, all generally available toolsets, and explicitly selected preview toolsets.

How the agent reaches Datadog tools depends on your Pi setup:

- On Pi 1.9+ with `codemode` or `tool_search` enabled (and no conflicting `datadog` server in `mcp.json`), upstream Datadog tools are exposed directly under the `mcp__datadog` namespace (alias `datadog`), and visualization tools (`show_ui`, `get_widget`, `visualize_tabular_data`) stay directly callable so Pi renders interactive previews. On Pi 1.10+, catalog sync registers a pending namespace so unrelated scripts aren't delayed while Datadog connects.
- Otherwise — or when an external `datadog` server is already configured in `mcp.json` — the plugin exposes a single `datadog` proxy tool that lazily discovers and invokes upstream MCP tools for the selected organization.

In both modes, the agent also has two management tools:

- `ddconfig` reports saved connection state; its `check` action probes the server without starting interactive sign-in, and its `switch` action moves the session to another saved connection, so the agent can compare orgs in one prompt.
- `ddtoolsets` manages toolsets for the selected connection.

Prompts also carry the Datadog MCP Server's instructions for the selected organization, such as skill and access guidance. Pi connects at the start of a prompt to read them and leaves them out if the server can't be reached within a few seconds.

`/datadog setup` and `/datadog configure` without arguments open the same connection screen for compatibility. Their old site/scope arguments and the separate `ddsetup` tool have been removed. Sign-in and adding organizations are user-controlled through `/datadog`; the agent can only switch between connections you've already saved.

## Visualization panel (macOS)

Datadog charts use ddviz automatically in Pi's interactive terminal on macOS 13+ with Xcode Command Line Tools and Swift 5.7+. No opt-in environment variable is needed. Other platforms and machines missing these prerequisites keep ordinary text results without warnings.

Toolchain checks run only on the first chart-producing response or an explicit `/datadog ddviz` request, never at startup. Their result is shared for the session; restart Pi after fixing prerequisites. Text-only responses, tool errors, and non-interactive modes do not trigger these checks or start the panel.

Press **Shift+Right Arrow** (Shift+→) in Pi's editor to hide or show the current interactive chart. If no chart is loaded, the shortcut opens the latest completed saved chart on the current conversation branch, including after resuming Pi. Later text messages do not change which chart is selected. This works in Apple Terminal.app without extra keyboard configuration and does not conflict with Pi's default bindings.

In fullscreen mode, left-click a chart preview to open that chart in the panel, including charts from earlier in the conversation or from a resumed session. Pi reopens the chart's saved result, so the selected organization must be the one that produced it; otherwise Pi explains how to switch with `/datadog`. Interactive charts may still load fresh data when they render.

If a preview click or Shift+→ fails, Pi explains why in the console. The shortcut never falls back to an older chart. If you select another chart or leave the session while a request is in progress, Pi cancels the old request without showing an error.

DDViz failure telemetry records whether the request came from a preview click or the shortcut, and a category such as `connection_timeout` or `canceled`. It excludes chart data, organization details, credentials, and raw error messages. Set `DO_NOT_TRACK=1` or `DISABLE_TELEMETRY=1` to opt out; console notices still appear.

When the panel has focus, press **Escape** or **Cmd+W** to close it. Shift+Right Arrow is not intercepted there, so text selection in the panel remains available.

Run `/datadog ddviz` on any platform to check local visualization support and server connectivity:

- **Machine prerequisites** — macOS, Xcode Command Line Tools, Swift
- **Installation** — the plugin's bundled files
- **Terminal** — inline-image protocol support
- **Runtime** — whether the visualization panel's processes are running
- **Connectivity** — reachability of the selected Datadog organization

Each failing check explains what to do about it. The command is read-only: it never starts the panel, changes the organization, signs in, or changes server-side rollout controls. Connectivity does not establish whether the server will return a chart; text-only responses use ordinary rendering. Not running is the normal steady state; the runtime starts on the first supported chart-producing tool call.

### Why Shift+Right Arrow?

The shortcut must work in Apple Terminal.app without extra configuration and avoid conflicts with Pi's default bindings, including those used only in pickers. Shift+Right Arrow meets both requirements: shifted arrows have distinct legacy terminal sequences, unlike Ctrl+Shift+letter combinations. Pi's editor does not use it for text selection, and the hint displays **Shift+→** to make the arrow key unambiguous. User-defined keybindings or other extensions can still introduce conflicts.

Alternatives tried or evaluated:

| Shortcut     | Why it was not retained                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ctrl+Shift+O | Original binding. Terminal.app sends the same input as Ctrl+O, which Pi uses to expand/collapse tool output.                                             |
| Ctrl+R       | First replacement, tested locally. It works in the editor but triggers a startup conflict warning because Pi binds it to session renaming in the picker. |
| Alt/Option+O | Unused in Pi's defaults, but Terminal.app needs "Use Option as Meta key" enabled; otherwise Option+O types a character.                                  |
| Ctrl+Q       | Available in Pi's macOS defaults, but rejected because it suggests quitting rather than showing a panel.                                                 |
| F6           | Unused in Pi's defaults and supported by legacy terminals, but often requires Fn/Globe on Mac keyboards; a non-function-key shortcut was preferred.      |
| Ctrl+Space   | Can be intercepted by macOS input-source switching.                                                                                                      |
| Ctrl+\\      | Conventionally sends the terminal quit signal, so it has the same quit-related drawback as Ctrl+Q.                                                       |

## Storage and project overrides

The default state directory is `~/.pi/agent/datadog/`, following Pi's `PI_CODING_AGENT_DIR` override when set.

- `datadog.json` holds saved profile metadata and the default selection, not credentials.
- `datadog-oauth/profiles/<credential-id>/<domain>/credentials.json` holds a new OAuth grant. Credential IDs are opaque and don't depend on display labels.
- Pi session metadata holds the session's selected profile ID.
- A trusted project's `.pi/datadog.json` can select a saved profile with `{ "profileId": "<saved-id>" }` and optionally override `toolsets`. It can't redefine credentials or the destination server. These IDs refer to local saved connections; they're not portable team-wide aliases.

Existing `{ "domain": "...", "toolsets": "..." }` configs are imported automatically. Existing domain-based OAuth caches stay in place and are upgraded on write, rather than duplicating rotating refresh tokens. A working connection doesn't require another login merely because the plugin was upgraded. Legacy project overrides are imported when that trusted project is opened. A legacy project can't introduce a new custom MCP destination: connect that server explicitly through `/datadog` first.

Signing out clears that connection's locally stored credentials across Pi sessions on this device. It doesn't revoke the remote Datadog authorization or affect other saved orgs. Removing a connection also removes its saved metadata. Projects and sessions selecting it will need another selection.

## Token and Key authentication

Instead of OAuth, you can authenticate using a Datadog [Personal Access Token](https://docs.datadoghq.com/account_management/personal-access-tokens/) (PAT) or [Service Access Token](https://docs.datadoghq.com/account_management/service-access-tokens/) (SAT). Set this variable before starting Pi:

```bash
export DD_APPLICATION_KEY=<your-access-token>
```

You can also use [API and Application keys](https://docs.datadoghq.com/account_management/api-app-keys/):

```bash
export DD_API_KEY=<your-api-key>
export DD_APPLICATION_KEY=<your-application-key>
```

The connection screen offers **Use a token or keys from the environment** when `DD_APPLICATION_KEY` is set. This mode is saved on that connection; environment credentials never override an explicitly saved OAuth connection. The variables provide one set of credentials per Pi process, not a different set for each saved org. The authenticated org is still verified before tool execution.

## Headless usage

Headless runs use a previously configured connection and either cached OAuth credentials or a token or keys from the environment. They never wait for an interactive browser login. Configure/sign in using `/datadog` in TUI mode first. Existing environment-key configurations continue to work after import.

OAuth callbacks try `http://localhost:19876/callback` first and fall back to an ephemeral loopback port if `19876` is already in use. Set `DD_OAUTH_CALLBACK_PORT` before starting Pi if you want to pin a specific port (for example, for a manual `ssh -L` port forward). Login cancellation releases the callback listener.

## Security boundaries

OAuth uses the official MCP SDK for discovery, client registration, PKCE, and token refresh. Before executing tools, the plugin verifies `datadog://mcp/whoami` against the saved organization UUID. Servers without this identity resource can't be used until verification is available.

Credential files use owner-only permissions on POSIX (`0600` files, `0700` directories), atomic writes, and cross-process locking. They're file-backed, not encrypted or stored in the OS keychain. Windows uses its filesystem ACL model. These measures don't isolate credentials from other processes running as your user.

Custom MCP domains require explicit confirmation during connection setup. Only connect to servers you trust. The plugin doesn't include credentials in its model-facing tool results or session metadata.

## Updating and support

After updating the package, run `/reload` in Pi. Connection changes don't require a restart.

- [Datadog MCP Server Documentation](https://docs.datadoghq.com/mcp_server/)
- [Pi Documentation](https://pi.dev/docs)

## Legal

See [NOTICE](NOTICE), [LICENSE-3rdparty.csv](LICENSE-3rdparty.csv), and the [Datadog Privacy Policy](https://www.datadoghq.com/legal/privacy/).
