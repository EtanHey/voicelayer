# Letting go after a lost connection (w283)

VoiceBar and the daemon talk over a command connection. The sound of a dictation goes over another one
(`formal/press-recorder`). So the command connection can drop, or another daemon can take the commands over, while the
daemon that was asked for a take goes on recording it. The bar then no longer shows this take, and he still holds the key.

The model has two daemons, two takes and up to four new connections. A daemon may open its microphone late, also when nobody
is connected to it. A replaced daemon stays connected and goes on talking. What a daemon says is read later, so he can let go
or press again in between.

| Rule | What it says | In the code |
| --- | --- | --- |
| `ReleaseCloses` | once he has let go, VoiceBar's microphone is not in that take | `VoiceState.endTake` |
| `HeldIsReachable` | the take he holds can always be ended | `unseenTakeIDs` |
| `EndedIsOwed` | a daemon that still has a take he has ended is known to be owed the stop | `owedStops` |
| `OwnerHears` | a daemon with the commands that still records such a take is told (temporal) | `settleLostTakes` |
| `OnlyTheOwnerDecides` | a replaced daemon does not change what the bar believes is recorded | `wasReplaced`, `withoutCapture` |

Run: `bash formal/lost-connection/check.sh` (about five seconds). `Complete` passes with 6,235 states. The four `Forget…`
variants are the code before w283: only the take on screen could be ended. `AnyoneDecidesMutant` lets a replaced daemon speak
about recordings, which the code also did.

The first version of the model failed on an order nobody had listed: the daemon comes back, he presses again, and only then
does it say that it still has the old take. The code was right about it, and
`testAPressBeforeTheDaemonSaysWhatItStillHasIsEndedByItsOwnRelease` now holds it there.

Not in the model: a take that waits behind another one, a refusal, a double tap that locks, an Ask, a daemon that dies with
what it had recorded, sound itself, and the messages he sees. `PressCaptureTests` and `RecordingJobOwnershipTests` have those.
A replaced daemon that is not connected when he lets go, and never connects again, is never told; its own silence limit ends
sox then. A take VoiceBar records ends at once either way.
