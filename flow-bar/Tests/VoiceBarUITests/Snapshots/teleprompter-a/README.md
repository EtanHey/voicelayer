# U5 Teleprompter A frames

Opt-in receipt from `TeleprompterAShotsTests`, recorded 2026-11-05 on the M1 Pro (MacBookPro18,3, macOS 26.5.1 build 25F80).
These are review frames, not a pixel-compared catalog: the catalog under `Snapshots/` stays M4-recorded.

Regenerate: `VOICEBAR_U5_SHOTS_DIR=<dir> swift test --package-path flow-bar --filter TeleprompterAShotsTests` (heavy.sh on the M1).

Offscreen `TeleprompterAView` with synthetic text, a 300 ms/word `speech_words` table and a fixed clock, at 2×. It never opens audio or the installed app.
The light frames use the contrast suite's light-glass backdrop; the dark frames sit on notch black.

| Frame | Shows |
| --- | --- |
| first-line | reading starts flush on line 1; no top fade |
| 3-line | focus held in the middle row after scrolling; top fade present |
| 8-line | handle-extended panel; the focus row is the middle (row 4); nothing scrolled yet |
| paused | footer "Paused"; tiers unchanged; words are inert |
| queued-2 | footer "Reading · 1×" plus the "+2 queued" chip |

The `browsing/` comparisons were captured on the M1 Pro (macOS 27.2.1, build 26B131).
They show the paused browsing state at 545 and 390 pt, with light above dark in each 2× image.
The fixtures enter browsing through the mounted scroll handler. The diffs mark the capsule's old and new positions.
The `*-before.png` and diff images were captured on the M1 Pro; the `*-after.png` images were re-rendered on the M4 (macOS 27) after the capsule gained its opaque backing (round 2).

Contrast (`contrast.md`, asserted by `testContrastTable`): spoken and read ink, and the footer, are ≥ 4.5:1 on every backdrop. **Unread 36 % ink is below 4.5:1** (2.16–2.96:1). That is the SPEC value as built, and it is raised as an open question for the lead.
