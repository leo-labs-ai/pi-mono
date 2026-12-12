# Persistent thinking in Pi

Use Persistent for a task that warrants hours of reasoning. A turn can run for up to 24 hours and consume a large share of your personal subscription allowance. ClawRouter requires a subscription grant. Keep the personal route selected.

Run this command with the fork's CLI and the personal provider configured.

```sh
pi --provider clawrouter-personal --model gpt-6.3-astra-200k --thinking persistent
```

Both `gpt-6.3-astra` and `gpt-6.3-astra-200k` on `clawrouter-personal` support this selection through Responses. In an open session, use `/thinking persistent` or select **persistent** in `/thinking`. The footer shows the active level. Shift+Tab skips Persistent. Pi keeps its usual default of `medium`.

To select it for future sessions with one model, use `/settings` → **Default thinking level per model**. You can also merge the following fields into the agent's `settings.json`.

```json
{
  "modelThinkingLevels": { "clawrouter-personal/gpt-6.3-astra-200k": "persistent" },
  "persistentTimeoutMs": 86400000
}
```

`persistentTimeoutMs` controls the request and stream idle limits independently of ordinary timeouts. The default is 24 hours. Set it to `0` or `"disabled"` to disable the idle limit. A gateway can still close a connection. Press Escape to abort.

If a WebSocket connection fails before Pi sends the request, Pi can switch to HTTP streaming. Pi can also recover when the server explicitly rejects a stale continuation or a connection over its limit. Once a request might be running, Pi will not replay it automatically. Check the previous turn before starting another one.

For a compatible Responses model, `thinkingLevelMap` in `models.json` can declare `"persistent": "persistent"`. This exposes the choice without selecting it. The two personal Astra entries have this declaration built in. Set `"persistent": null` to hide it. On unsupported models Pi falls back to the highest available ordinary level.

To roll back, run `/thinking medium`, clear the per-model override, and remove any `persistentTimeoutMs` or Persistent default you saved. No Codex profile changes are needed.
