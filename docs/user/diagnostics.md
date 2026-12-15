# Maintenance, power, and diagnostics

Control how aggressively T3 Code runs background checks, keep your computer awake while agents work, inspect server health, and analyze local trace files.

## Background activity and power

Configure under **Settings → Maintenance** (per environment):

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn is running, or while a pull request watch waits on running checks to resume its thread.
- **Continue threads after restarts**: Automatically resumes supported active threads after an update, crash, or reboot ([details](./updating.md#continue-threads-after-restarts)).
- **Provider update checks**: Enables checking for newer provider CLIs and updated model catalogs.
- **Artifacts and logs / Delete now**: Manage disk cleanup ([Storage cleanup](./project-settings.md#storage-cleanup)) and database compaction ([Reclaim database space](./background-service.md#reclaim-database-space)).

## Diagnostics view

Open **Settings → Maintenance → Diagnostics** (select an environment) to inspect:

- Live server logs and recent failures
- Trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)
- **OpenTelemetry export** (OTLP HTTP endpoints; see [Export diagnostics](./telemetry.md#export-diagnostics-to-your-own-opentelemetry-receiver))

On mobile, startup crashes from the last 7 days are recorded under **Settings → Diagnostics** for bug reports.

## Inspect local trace files (`t3 trace`)

Summarize latency, rates, interrupts, and failures from the server's rotated trace files directly from the host terminal:

```sh
t3 trace summary                    # Top 25 busiest spans
t3 trace summary --since 30m        # Spans ended in the last 30 minutes
t3 trace summary --since 2h --limit 50
```

Pass `--base-dir <path>` (or set `T3CODE_HOME`) for a non-default data directory.

In the desktop app, open **Settings → Diagnostics**. If the interface feels consistently slow without freezing, select **Capture renderer CPU profile**.
T3 Code records five seconds of renderer activity and saves the profile in its diagnostics folder.
Profile capture is rate-limited and stops automatically. Use **Open logs folder** on the same page to
locate the diagnostics data when reporting a performance problem.

## Tune server responsiveness

Performance timing applies to every client connected to an environment. The defaults balance
streaming responsiveness with database and sidebar work. To tune an environment, add a
`performance` object to `<T3 home>/userdata/settings.json`:

```json
{
  "performance": {
    "shellStateBatchMs": 50,
    "shellTextBatchMs": 250,
    "codexTextFlushMs": 100,
    "gitBranchChangesCacheMs": 10000,
    "eventLoopReportIntervalMs": 30000
  }
}
```

Keep the rest of your settings when editing the file. You can also apply this object with
`t3 settings patch --file <json-file> --base-dir <T3 home>`. Omitted fields keep their current values
in a patch and use defaults in the settings file.

| Setting                     | What it controls                                      | Allowed range  |
| --------------------------- | ----------------------------------------------------- | -------------- |
| `shellStateBatchMs`         | Sidebar state updates                                 | 5–100 ms       |
| `shellTextBatchMs`          | Sidebar refreshes during assistant text and reasoning | 5–1000 ms      |
| `gitBranchChangesCacheMs`   | Reuse of branch diff totals between status refreshes  | 0–60000 ms     |
| `codexTextFlushMs`          | Codex text and reasoning streaming                    | 20–500 ms      |
| `eventLoopReportIntervalMs` | Event-loop delay reports in server traces             | 5000–300000 ms |

The text batching interval must be at least the state batching interval. Larger batching intervals
reduce repeated work but make streaming updates less frequent. A timer already in progress keeps
its deadline; new windows use the updated settings. Turn completion and interruption flush
buffered Codex text immediately. No restart is required.

Branch diff totals may lag file edits by up to `gitBranchChangesCacheMs`. Basic Git status stays
fresh. Explicit refreshes and Git actions bypass this cache; set the interval to `0` to disable it.
