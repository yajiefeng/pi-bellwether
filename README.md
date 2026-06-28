# Bellwether 🐏🔔

Bellwether is a Pi package for managing [Herdr](https://herdr.dev) agents, panes, and runtime sessions from Pi.

This is deliberately generic runtime plumbing. Product-specific loop control should depend on this package or adapt its commands/tools, not bury Herdr control inside a loop-specific extension.

## Install

Install from GitHub:

```bash
pi install git:github.com/joelhooks/pi-bellwether
```

Or use a local checkout:

```bash
pi install /path/to/pi-bellwether
```

For a one-off smoke test without installing:

```bash
PI_OFFLINE=1 pi -e /path/to/pi-bellwether --help
```

## Slash commands

- `/herdr-status` — show Herdr client/server status.
- `/herdr-agents [--panes]` — list detected Herdr agents, optionally with panes.
- `/herdr-start <name> [--cwd PATH] [--workspace ID] [--tab ID] [--split right|down] [--env KEY=VALUE] [--focus|--no-focus] -- <cmd ...>` — start a managed agent/process.
- `/herdr-send <target> <message>` — send literal text to a Herdr agent target.
- `/herdr-submit <target>` — press Enter in the target agent's pane.
- `/herdr-read <target> [--lines N] [--source visible|recent|recent-unwrapped] [--ansi]` — read recent output.
- `/herdr-wait <target> [--status idle|done|blocked|working|unknown] [--timeout MS] [--interval MS]` — wait until a target reaches a status.
- `/herdr-moa [--refs reference-1,reference-2] [--existing-refs] [--timeout MS] [--lines N] -- <task>` — ask fresh stateless references for MoA-style private guidance, wait for them, and preview the aggregator context.
- `/herdr-moa-act [--target aggregator] [--refs reference-1,reference-2] [--existing-refs] [--timeout MS] [--lines N] -- <task>` — ask fresh stateless references for guidance, then send and submit the synthesized context to the aggregator target.
- `/herdr-focus <target>` — focus an agent target.
- `/herdr-stop <target>` — close the target agent's pane after confirmation.

Targets are whatever `herdr agent` accepts: terminal ids, pane ids, unique agent names, detected/reported labels, and legacy pane ids.

`/herdr-moa` and `/herdr-moa-act` default to Hermes-style stateless references. For each round, Bellwether starts fresh temporary Pi agents named from `reference-1`, `reference-2`, etc., disables their tools/context files/skills/extensions, sends only the current task context, reads their advice, and closes the temporary panes. This prevents reference history from leaking across rounds.

Pass `--existing-refs` to use already-running Herdr targets instead. In that mode, the `--refs` values are treated as Herdr targets, and those agents may carry their own prior conversation history.

Use `/herdr-moa` when you want to inspect the reference context before acting. Use `/herdr-moa-act` when you want the full loop: references run in parallel, Bellwether waits for them, then the context is submitted to `aggregator` (or the target passed with `--target`) so it can continue.

## LLM tools

- `herdr_status`
- `herdr_list_agents`
- `herdr_start_agent`
- `herdr_send_message`
- `herdr_submit`
- `herdr_read_agent`
- `herdr_wait_agent`
- `herdr_moa_round`
- `herdr_focus_agent`
- `herdr_stop_agent`

`herdr_stop_agent` requires `confirm: true` because it closes a terminal pane. Read/list first, stop second. FFS, don't let the robot blindly close terminals.

## Development

```bash
npm install --ignore-scripts
npm run check
npm run smoke
pi-notes brain check
```

The extension uses `execFile`, not shell strings, so command arguments are passed without shell injection. It lazily resolves the `herdr` binary when a command/tool runs, so Pi startup does not fail on machines without Herdr installed.
