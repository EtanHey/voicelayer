# Record from key-down (w99)

VoiceBar opens the microphone when the key goes down and holds the sound until the daemon fetches it. Main and the
daemon may stall for ever or go away; only the recorder's own queue and the clock are assumed to make progress. Two
takes share one device, so a new press can overlap the last take's tail. The model covers a tap, Escape, sleep or hide
(`Discard`), a lost device, a daemon restart and a take the daemon never fetches.

Status 2026-12-24: written, not checked yet. The table lists what each config must show.

Run: `bash formal/press-recorder/check.sh`.

| Config | Expected |
| --- | --- |
| Complete | PASS |
| NoLimitMutant (an ownerless take has no running limit) | `OwnedOrLimited` fails |
| NoLimitForeverMutant (the same) | `OwnerlessEnds` fails (temporal) |
| NoByteWaitMutant (the daemon ends the take after the tail's wall time, as with sox) | `EveryByteArrives` fails |
| EndFirstMutant (the end is announced before the device is closed) | `EndMeansClosed` fails |
| CloseAlwaysMutant (dropping one take closes the device under another) | `NeverCutByAnother` fails |
| LateDiscardMutant (a late discard also ends a claimed take) | `ClaimedIsNeverDiscarded` fails |
| ServeUnclaimedMutant (a press can be fetched before it is a dictation) | `OnlyDictationsLeave` fails |
| NeverCloseMutant (the device stays open after its last take) | `ClosesUnused` fails (temporal) |

Outside the model: sound before the device has opened (measured, about 40 ms), and which press main claims
(`PressCaptureTests`). The Swift and TypeScript tests are the conformance check; no replay runs from the TLC graph.
