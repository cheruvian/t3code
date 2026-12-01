# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.

## Installed web app

Open T3 Code over HTTPS, then choose **Settings → General → Background push** and enable push for each environment you want alerts from. Allow notifications when your browser asks. On iPhone and iPad, this requires iOS or iPadOS 16.4 or later: add T3 Code to your Home Screen and open it from that icon before enabling push.

When thread notifications are enabled, you receive alerts when a thread finishes, fails, needs approval, or asks for input, even when the web app is closed. Tap an alert to open its thread. Your environment must remain running with internet access. T3 Connect is not required, and alerts can arrive while another device is viewing the thread.

Push settings apply to this device and website address. To stop alerts, choose **Disable push** for the environment. Browser and system notification settings also control delivery. **Thread notifications** also controls automatic thread push alerts: **Off** and **Sound only** disable them, **Notifications only** requests silent alerts, and **Notifications with sound** allows system notification sounds. Sound-only playback requires T3 Code to stay open. Custom API and CLI notifications remain independent of thread preferences.

## Send notifications from scripts

Enable **Background push** on each device you want to receive alerts. Other jobs can then send notifications to all devices subscribed to that environment:

```sh
t3 notify --base-dir /path/to/t3-home \
  --title "Backup complete" \
  --message "The database archive is ready." \
  --url https://example.com/backups/42 \
  --tag backups \
  --idempotency-key backup-42
```

Use `--message-file /path/to/message.txt` instead of `--message` for file content. The CLI requires the selected server to be running. It prints JSON delivery counts and exits with an error if delivery fails or no active devices are subscribed.

For an HTTP integration, send a JSON request to `POST /api/notifications/send` using your environment's HTTPS origin and a bearer token with `orchestration:operate` access:

```sh
curl --fail-with-body "$T3_URL/api/notifications/send" \
  -H "Authorization: Bearer $T3_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"title":"Backup complete","body":"The database archive is ready.","url":"https://example.com/backups/42","tag":"backups","idempotencyKey":"backup-42"}'
```

Only `title` and `body` are required. Links can be T3 paths beginning with `/` or external HTTPS URLs. A tag replaces the previous visible alert with that tag. Reuse an idempotency key only when retrying the same notification; each device retains its last 128 delivered keys.

The response reports `subscribed`, `sent`, `failed`, `expired`, and `skipped` counts. `sent` means the browser's push service accepted the notification; `skipped` means that device already received the idempotency key. The encoded notification must fit within 3,500 bytes. The helper agent can use the same input through `api_call` with operation `notifications.send`.
