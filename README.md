# Pictures for the VoiceBar 2.4.25 release PR

Offscreen renders of the real SwiftUI and AppKit code with invented text. No capture of a running app.

- Before: `e0f86e1aa097181b5246012c888e4def6184f3b4`
- After: `49bf59bdf35a52dfa0f72f220ce01a947c565e18`
- `<case>-<desktop|390>-<before|after>.png`: 1440x900 and 390x844 points, light, drawn at 2x.
- `-diff-0` marks every changed pixel; `-diff-5` ignores changes under 5% (`magick compare -metric AE -fuzz 5%`).
- `flick.gif`: one fast upward pull on the selected Settings tab, before and after.

Keep this branch: the pull request links to its commit.
