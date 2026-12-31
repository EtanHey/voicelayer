# Post-merge deploy checklist

> Build-green and PR-merged is **not** deployed. A merge bumps the version in
> the repo, but the daily-driver keeps running whatever `/Applications/VoiceBar.app`
> was last built — until you actually rebuild + relaunch. This checklist closes
> the gap between "merged to main" and "the running Mac has it" (the recurring
> stale-app regression; "the stack didn't transfer to the M1").

## TL;DR — one command

```bash
scripts/voicelayer-deploy-check.sh
# or: bun run src/deploy-check-cli.ts
```

- **exit 0 + `RESULT: DEPLOYED`** — the merged artifact is built into the
  installed app and the stack is live. Nothing to do.
- **exit 1 + `RESULT: NOT DEPLOYED`** — the running stack is stale. Follow the
  per-check remedy printed in the report (usually `voicelayer update`).
- **exit 0 + `RESULT: INCONCLUSIVE`** — this box is not expected to run VoiceBar
  (CI / remote / non-macOS). Skipped, not failed.

## What it checks (and why)

`src/deploy-check.ts` evaluates these signals separately.

| Check | Signal | Why it matters |
|-------|--------|----------------|
| `app-present` | `/Applications/VoiceBar.app` exists | Nothing was ever deployed here. |
| `app-build-provenance` | bundled `Contents/Resources/package.json` version == repo version | `voicelayer build-app` copies the repo `package.json` into the bundle, so a mismatch means the merged code never rebuilt the app. |
| `app-plist-version` | `Info.plist` `CFBundleShortVersionString` == repo version | The marketing version users/agents see is stale. |
| `app-git-commit` | Installed `GitCommit` equals checkout HEAD | Without a checkout this check skips. Compare the stamp with the release tag. |
| `app-build-time-utc` | Installed `BuildTimeUTC` exists and parses | Process freshness depends on the build timestamp. |
| `voicebar-running` | `VoiceBar` process alive | A fresh app that isn't running is still stale at runtime. |
| `voicebar-process-fresh` | oldest matching `VoiceBar` process start time is not older than the installed bundle | A rebuilt app on disk is not deployed until the running app has restarted from it. |
| `daemon-child-alive` | `mcp-server-daemon` child alive | The audio path is down even if the app is up. |
| `daemon-child-fresh` | oldest matching `mcp-server-daemon` start time is not older than the installed bundle | A stale daemon child can keep serving old code after the app bundle was rebuilt. |

## Standard deploy flow (when the check fails)

1. **Deploy the merged code to this machine:**
   ```bash
   voicelayer update            # uses cask sync on a Homebrew-managed Mac
   ```
   or, for a source installation without a registered cask:
   ```bash
   voicelayer build-app         # rebuild + reinstall /Applications/VoiceBar.app, then restarts the stack
   ```
2. **Re-run the check** until it reports `DEPLOYED`:
   ```bash
   scripts/voicelayer-deploy-check.sh
   ```
3. **For daemon/socket/MCP-touching PRs**, also run the runtime verification gate
   (real F5 → speak → paste round-trip) and add the `Verified-Runtime: <sha>`
   marker — see `scripts/voicelayer-verify.sh` and the daemon-verification-gate
   workflow.

## Notes

- The builder stamps the installed plist version from `package.json`. Checking source versions alone cannot establish which build is installed.
- Override the app location with `VOICEBAR_APP_PATH=/path/to/VoiceBar.app`.
- Force the off-target verdict with `VOICELAYER_DEPLOY_CHECK_APPLICABLE=0`
  (auto-detected on CI / non-macOS).
