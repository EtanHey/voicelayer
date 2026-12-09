# Read-aloud highlight after a native chunk boundary

The offscreen SwiftUI fixture renders the live `TeleprompterAView` at 1,100 ms into
the second synthetic chunk. Both versions receive the same socket fixture. The
successor's event arrives 30 ms after its first sample, and the clip contains
940 ms of leading silence. At the capture instant its first word is in progress.

| Source | Read clock at capture | Highlight | Highlight onset on read timeline |
| --- | ---: | --- | ---: |
| main, `1a45db05120b8385345eb770f2be73ecbba92764` | 4,070 ms | clock | 3,736 ms |
| H, `ada25fe7b4a8f2ec140d64f1b135f5b2ff476a37` | 4,100 ms | Set | 3,940 ms |

Main anchors the display clock to event receipt and spreads the startup word
estimate across the entire clip. H anchors the clock to the native uptime
origin and starts the estimate at the supplied speech onset.

| Viewport and appearance | Before | After | Diff 0% | Diff tolerance 5% |
| --- | --- | --- | --- | --- |
| Desktop dark | [Before](desktop-dark-before.png) | [After](desktop-dark-after.png) | [Diff](desktop-dark-diff-0.png) | [Diff with tolerance](desktop-dark-diff-5.png) |
| Desktop light | [Before](desktop-light-before.png) | [After](desktop-light-after.png) | [Diff](desktop-light-diff-0.png) | [Diff with tolerance](desktop-light-diff-5.png) |
| 390 px dark | [Before](390-dark-before.png) | [After](390-dark-after.png) | [Diff](390-dark-diff-0.png) | [Diff with tolerance](390-dark-diff-5.png) |
| 390 px light | [Before](390-light-before.png) | [After](390-light-after.png) | [Diff](390-light-diff-0.png) | [Diff with tolerance](390-light-diff-5.png) |

`TeleprompterHShotsTests` checks the highlight and the clock on normal test
runs. To export the four renders, set `VOICEBAR_H_SHOTS_DIR` and run the test
with `swift test --package-path flow-bar --filter TeleprompterHShotsTests`.
For the before renders, copy the same test into a clean checkout of the main
SHA above and set `VOICEBAR_H_SHOTS_BASELINE=1` for the baseline assertions.
The flag changes the assertions only. The fixture starts neither playback nor
capture. Images were compared with ImageMagick `compare -metric AE` at each
stated fuzz tolerance.

The [native handoff GIF](native-chunk-handoff.gif) is a 700 px, 10 fps excerpt
from 00:06–00:13 of the synthetic M1 system-audio proof, captured separately
with the speakers muted. In that recording the first chunk boundary is at
00:09.54.
