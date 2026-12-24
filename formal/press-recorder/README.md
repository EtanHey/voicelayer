# Record from key-down (w99)

VoiceBar opens the microphone when the key goes down and holds the sound until the daemon fetches it. Main and the
daemon may stall for ever or go away; only the recorder's own queues and the clock are assumed to make progress. Two
takes share one device, so a new press can overlap the last take's tail. Every piece of sound carries a number, so the
model can say where each one went: to the daemon, to a file for the archive, or still in memory for one of the two.

The model covers a tap, Escape, sleep or hide (`Discard`), a refused or cancelled queued take (`NotFetched`), a take the
daemon never fetches (`Expire`), a device that does not open or goes away, the memory limit (`Full`), a daemon restart,
the daemon's change to sox, its limit after Stop, and VoiceBar's shutdown (`Quit`).

Status 2026-12-24: written and parsed, **not checked yet**. The table lists what each config must show.

Run: `bash formal/press-recorder/check.sh`.

| Config | Expected |
| --- | --- |
| Complete | PASS |
| EraseUnfetchedMutant (a refused or cancelled take is wiped) | `EveryWordKept` fails |
| SplitExpiryMutant (the limit checks first and removes later; a fetch comes between) | `EveryWordKept` fails |
| CutAfterStopMutant (the daemon closes the take a fixed time after Stop) | `EveryWordKept` fails |
| ShareTailMutant (an older take keeps what a newer one began with) | `TwoTakesShareNothing` fails |
| ComeBackMutant (an older take hears again after a shorter newer one) | `NoHole` fails |
| SoxEarlyMutant (the daemon opens sox when no header came in time) | `NeverTwoMicrophones` fails |
| NeverWrittenMutant (a kept take never becomes a file) | `KeptIsWritten` fails (temporal) |
| NoLimitMutant (an ownerless take has no running limit) | `OwnedOrLimited` fails |
| NoLimitForeverMutant (the same) | `OwnerlessEnds` fails (temporal) |
| EndFirstMutant (the end is announced before the device is closed) | `EndMeansClosed` fails |
| CloseAlwaysMutant (dropping one take closes the device under another) | `NeverCutByAnother` fails |
| LateDiscardMutant (a late discard also ends a claimed take) | `ClaimedIsNeverDiscarded` fails |
| ServeUnclaimedMutant (a press can be fetched before it is a dictation) | `OnlyDictationsLeave` fails |
| NeverCloseMutant (the device stays open after its last take) | `ClosesUnused` fails (temporal) |

Outside the model: sound before the device has opened (measured, about 40 ms), which press main claims
(`PressCaptureTests`), a crash of VoiceBar itself (what is only in its memory is lost), and a press made in the moment the
daemon falls back to sox for an older take: then both are open, for two different takes. The Swift and TypeScript tests
are the conformance check; no replay runs from the TLC graph.
