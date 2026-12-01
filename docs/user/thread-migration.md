# Threads from older T3 Code versions

On your first V2 launch, T3 Code automatically copies your V1 database (`state.sqlite`) to `statev2.sqlite` in the same data directory and migrates it. V1 and V2 stay independent afterward (changes in one do not sync to the other), while settings, attachments, and workspace files remain shared.

## What migrates

- **Included**: Thread metadata (title, project, provider/model, modes, branch/worktree, archive/settle/snooze/pin state, linked PR), user/assistant messages, timestamps, and supported attachments. On desktop, first launch also copies V1 stashed prompts, drafts, layout, and theme (browser cookies/caches do not carry over).
- **Not included**: Live provider sessions, old run records, checkpoints/diffs, tool activity, approvals, and proposed plan history.

## Continuing a migrated thread

Sending your first message starts a fresh provider session using the [portable handoff budget](./portable-handoffs.md). Omitted text remains saved in the thread and readable by the agent, though for long or critical threads it's worth restating key constraints—or starting a fresh thread with a short summary.

## Keeping a recovery copy

Before a major server update, stop the server and back up your `userdata` directory (`~/.t3/userdata` by default, or `<base-dir>/userdata`).

If a migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```

## Moving a thread to another environment

Connect both environments and open the same repository as a project on the destination.
Configure and sign in to Codex or Claude there. In the thread menu, choose **Move to environment**
and select the destination. Both servers must support thread moves.

The thread must be stopped and use its own Git worktree. T3 Code transfers its history,
attachments, checkpoints, committed files, staged changes, and other non-ignored files. The
provider resumes the same native session. Provider credentials stay on their own machines.
Ignored files and untracked `node_modules` are excluded. T3 Code runs the destination project’s
configured setup script after import to install dependencies and prepare local configuration.
Without a setup script, install dependencies or recreate local configuration yourself.
Threads with child agents or shared lineage, sparse checkouts, submodules, and unsupported Git
index layouts cannot move.

The destination receives a clean worktree and branch at the same commit, then applies the source’s
changes. Shared Git history is reused when available. After the destination
confirms success, the source becomes an ordinary settled thread. Its worktree and native session
files remain available, and you can reopen it normally. If the move is interrupted, reconnect both
environments and select the move action again to retry. A move that needs reconciliation keeps the
source intact and blocks new work until its outcome is confirmed.

Moving the thread back updates an untouched matching copy in place, preserving the same T3 thread
and provider session identities. T3 Code keeps the replaced worktree and session artifacts for
recovery. If the matching destination copy has new work, a running task, or an open terminal, the
move stops with a conflict instead of merging or overwriting it.

Before changing or continuing the destination thread, choose **Undo move** in its thread menu.
Both environments must be connected. Undo settles the destination and reopens the source. It
refuses to discard changes made after the move.
