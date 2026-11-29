# Notch hover proof

Each image shows the result of an identical synthetic pointer sequence on the baseline and candidate. The candidate keeps History open at six rows in both cases.

| Sequence | Baseline | Candidate |
| --- | --- | --- |
| Mouse-down inside the grip strip, delivered to a window underneath | [Closed](before/routed-grip-press.png) | [Open](after/routed-grip-press.png) |
| Grip pushed upward past the six-row minimum, then released | [Closed](before/grip-pushed-past-minimum.png) | [Open at six rows](after/grip-pushed-past-minimum.png) |

The offscreen, ad-hoc QA bundles identified their source as `2fe316bf91cf50fde1b06f7f84a84c36657f4827` and `baa32be00057c17aeb1fe030aeaa5edc4406becb`. They included the same temporary synthetic fixture and captured only their own windows. The focused Swift tests drive tracking exit, delivered re-entry, missed re-entry, and genuine departure against History and reader geometry.
