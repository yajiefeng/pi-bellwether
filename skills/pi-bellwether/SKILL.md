---
name: pi-bellwether
description: Manage Herdr agents and panes from Pi with Bellwether 🐏🔔. Use when listing Herdr agents, reading pane output, sending/submitting text to another agent, focusing panes, starting managed Herdr processes, or safely closing Herdr panes.
---

# Pi Bellwether 🐏🔔

Use this skill when Pi needs to coordinate with Herdr-managed terminal agents/panes.

## Operating rules

- Check `herdr_status` first when Herdr commands fail, especially for client/server protocol mismatch.
- Use `herdr_list_agents` before targeting an agent unless the user gave an exact terminal id, pane id, or unique agent label.
- Use `herdr_read_agent` before sending follow-up text if you are not sure what the target is doing.
- `herdr_send_message` writes literal text only. Use `herdr_submit` afterward to press Enter.
- Use `herdr_wait_agent` after submitting work to a target when the next step depends on that target's output.
- Use `herdr_moa_round` when the aggregator needs private advice before acting. By default it starts fresh stateless temporary Pi references for the round and closes them afterward; pass `referenceMode: "existing"` only when you explicitly want to reuse already-running Herdr reference targets.
- Use `/herdr-moa-act` instead of `/herdr-moa` when a slash-command flow should automatically hand the gathered reference context back to an aggregator target and submit it.
- `herdr_stop_agent` closes a terminal pane. Only call it when the user explicitly asks to stop/close the target, and set `confirm: true` only after checking the target.
- Prefer stable Herdr ids (`terminal_id` or `pane_id`) over broad names like `pi`, because multiple Pi agents are common.

## Slash commands

- `/herdr-status`
- `/herdr-agents [--panes]`
- `/herdr-start <name> -- <cmd ...>`
- `/herdr-send <target> <message>`
- `/herdr-submit <target>`
- `/herdr-read <target> [--lines N] [--source visible|recent|recent-unwrapped] [--ansi]`
- `/herdr-wait <target> [--status idle|done|blocked|working|unknown] [--timeout MS] [--interval MS]`
- `/herdr-moa [--refs reference-1,reference-2] [--existing-refs] [--timeout MS] [--lines N] -- <task>`
- `/herdr-moa-act [--target aggregator] [--refs reference-1,reference-2] [--existing-refs] [--timeout MS] [--lines N] -- <task>`
- `/herdr-focus <target>`
- `/herdr-stop <target>`

## Tool flow examples

Send a prompt to a known target:

1. `herdr_read_agent({ target })`
2. `herdr_send_message({ target, message })`
3. `herdr_submit({ target })`
4. `herdr_wait_agent({ target, statuses: ["idle", "done", "blocked"] })`
5. `herdr_read_agent({ target, lines: 120 })`

Run a Herdr-MoA reference round:

1. `herdr_moa_round({ task, refs: ["reference-1", "reference-2"] })`
2. Bellwether starts fresh stateless references, reads their advice, closes them, and returns the reference context.
3. Act as the aggregator/acting model.

Run a Herdr-MoA slash-command loop:

1. `/herdr-moa-act --target aggregator --refs reference-1,reference-2 -- <task>`
2. Bellwether waits for the temporary references, closes them, then submits the gathered context back to `aggregator`.

Stop a target safely:

1. `herdr_list_agents({ includePanes: true })`
2. `herdr_read_agent({ target, lines: 20 })`
3. `herdr_stop_agent({ target, confirm: true })`
