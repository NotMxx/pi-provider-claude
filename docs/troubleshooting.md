# Troubleshooting

Start with `/claude-status`: it says whether Claude Code is downloaded, whether you are signed in, your plan usage and your settings. The checks below start there.

## First checks

- `/claude-status` shows Claude Code's version, whether you are signed in, the plan usage, the settings and the data folder. A chip in pi's footer says what needs your action: see [Plan usage in `/claude-status` and the footer](plan-usage-and-cost.md#plan-usage-in-claude-status-and-the-footer).
- A turn that ends with "run `/claude-login`" means Claude Code is missing or you are not signed in. Run `/claude-login`.
- A turn that stops with an Extra Usage message: see [The Extra Usage brake](plan-usage-and-cost.md#the-extra-usage-brake).
- Cache reads dropped or turns feel slow: turn on Trace and run `/claude-trace`: see [Diagnostic trace](diagnostics.md#diagnostic-trace).
- Not covered here: [open an issue](https://github.com/smugtoast/pi-provider-claude/issues/new/choose) and never paste credentials, the sign-in file or full conversations.

## "pi-provider-claude needs a newer pi and was not loaded"

```
pi-provider-claude needs a newer pi and was not loaded. Your pi (version 0.50.1) lacks pi-ai createProvider and pi.registerTool; pi 1.2.0 or later is supported. Update pi with `pi update` (or `gentle-shell update`) and start it again. If pi is already the newest release, report it at https://github.com/smugtoast/pi-provider-claude/issues.
```

pi shows it at startup as an extension error, and nothing of the extension is registered: no provider, tools or commands, and the rest of pi works. When the extension loads, it checks that your pi has every API it calls (the pi-ai values and the extension API methods) and names the ones it lacks, with your pi's version when pi tells it. Update pi to 1.2.0 or later, with `pi update` or, in Gentle Shell, `gentle-shell update`, and start it again. If your pi is the newest release and the message still appears, a pi release removed an API: [open an issue](https://github.com/smugtoast/pi-provider-claude/issues) with the message.

A pi that has these APIs but lacks a later one used by [idle compaction](idle-compaction.md#idle-compaction) (`ctx.isIdle`, `ctx.compact`, `ctx.getContextUsage` or `ctx.sessionManager.getBranch`) loads the extension and warns once, "idle compaction is off because this pi has no ...": only that feature is off until you update pi.
