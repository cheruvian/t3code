# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, T3 Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
  **Keep worktrees with local changes** defaults to **Any local files**, which protects tracked edits, untracked files, and ignored files other than `node_modules`. **Uncommitted changes** protects tracked edits and untracked files while allowing ignored files such as `.env` and build output to be deleted. **Edited tracked files** protects tracked edits and allows untracked and ignored files to be deleted. Branches and thread history stay; starting another turn recreates the checkout.
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

To clean up now, open **Settings → Storage → Review worktrees**. **Remove all settled worktrees
pushed to default branch** checks the remote default branch. **Remove all settled worktrees pushed
to any remote branch** checks the branch's upstream, or its same-name branch on the primary remote.
It can remove an unmerged checkout after all its commits are backed up remotely. Both actions
check local changes and live sessions before removing a checkout, regardless of the automatic
policy. Expand a worktree's changed files to review local work, or select **Open conversation** to
return to its thread.

When you settle a conversation with local changes, review the file list and line summary in the
confirmation. Choose **Settle and keep worktree** to preserve them. To remove the checkout,
including untracked and ignored files, choose **Delete worktree and discard local changes**.
Closing the dialog cancels settlement.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (to settle it and keep its tasks running, clear **Remove bound automations** in the settlement dialog).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Settled without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-settle turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not settle it. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.

## Use global project actions

Global actions are available in every project connected to the same T3 Code environment.

1. Open **Settings** and select **General**.
2. Under **Global actions**, add the action name and command.
3. Enable **Run when a worktree is created** if the action prepares new worktrees.

A project action takes precedence when its ID, command, or name matches an inherited action. To
customize an inherited action for one checkout, open the project's settings and select
**Customize**. You can also disable an inherited action for one checkout and enable it again later.

Actions declared in `t3.json` run directly from the action menu without being imported. Effective
actions resolve in this order: project actions, `t3.json` actions, then global actions. Disabling an
inherited action hides either a `t3.json` or global action; project actions are never disabled by
that setting.

## Reserve a resource for a thread

On web or desktop, select a project in Settings, open its Actions, and add a
**Resource action** for a device, port, staging environment, or other named resource.
Choose a color and optional checkout and release scripts and agent prompts.
Scripts run on the project's server in the thread's workspace, followed by the
prompt in that thread. Resource scripts have no automatic timeout. Use **Abort**
while checkout or release is running to stop the local process or interrupt its
agent prompt. An aborted action keeps its reservation; release it explicitly
when ready. Stopping a deployment command does not undo work already started in
an external service.

To share a resource action through Git, add its `resource` hooks to a script in
`t3.json`. Use empty strings for hooks you don't need:

```json
{
  "scripts": [
    {
      "name": "SANDBOX",
      "command": "bash scripts/deploy-slownet.sh",
      "resource": {
        "color": "#3b82f6",
        "checkoutPrompt": "",
        "releaseCommand": "",
        "releasePrompt": ""
      }
    }
  ]
}
```

The action appears when each environment pulls the file; no import is required.
A saved project action with the same name or command takes precedence, so remove
that override to use the file's definition. Definitions are shared through Git,
but each environment stores its own reservations.

Run the action from a thread to check out the resource. Only one thread in that
project on that server can hold it at a time. The thread shows a colored indicator
and a Release control; mobile can check out and release configured resources too.
A release finishes automatically after its script and prompt complete. Resource
colors also mark the owning thread in the thread list, including compact rows.

Open **Resource logs** in the thread to see checkout and release results, commands,
and output. Output updates about once a second while the action runs and remains available after
release. Each output stream keeps its latest 16 KiB; longer output is marked as
truncated. **Checking out** means the hooks are still running, **Checked out** means
they succeeded, and **Failed** means the reservation needs attention.

To move a reservation to another thread, run **Take over** there and confirm the
current session name. This runs checkout hooks in the new thread without running
the previous thread’s release hooks. Wait for any running resource hooks to finish
before taking over.

Connected environments with checkouts in the same project
group also show each other's reservations for resources with the same name. The
action menu names the owning thread and environment. Taking over there clears
the other environment's reservation before checking out locally. This relies
on connected clients seeing current lock state; simultaneous checkouts and
disconnected environments can still conflict.

Failed hooks keep the resource reserved. Retry Release, or use Force release to
clear ownership without running cleanup. Restarting the server preserves ownership;
interrupted hooks are marked failed instead of being run again. Release resources
before archiving or deleting their thread. Project Actions also shows held resources,
even when their action definition has been changed or removed.
