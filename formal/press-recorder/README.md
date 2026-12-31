# Record from key-down (w99)

VoiceBar opens the microphone when the key goes down and holds the sound until the daemon fetches it. Main and the
daemon may stall for ever or go away; only the recorder's own queues and the clock are assumed to make progress. Two
takes share one device, so a new press can overlap the last take's tail. Every piece of sound carries a number, so the
model can say where each one went: held in VoiceBar, on the line, in the daemon's take, in a file, in the archive, or
lost with a process that died.

The model covers a tap, Escape, sleep or hide (`Discard`), a refused or cancelled waiting take (`NotFetched`), the limit
that counts from the end of a take (`Expire`), a third press while the second waits (`Refuse`), a device that does not
open or goes away, the memory limit (`Full`), Pause, a start without a header after 8 s and a header that still comes
(`HeaderLimit`), five silent seconds after Stop (`StopLimit`), a failed archive write and its retry (`Import`), the
daemon's own sox for a take VoiceBar never offered (`SoxStarts`), a daemon restart, VoiceBar's shutdown and its crash.

A `record` can also be left without an answer, before or after he has ended the take (`LeftAlone`): an Ask opened its
microphone first and the refusal is not heard, the daemon accepted and ended without fetching, or a new daemon came before
the old one was gone. One rule on main ends every such take (`KeepAlone`; in the code
`VoiceState.keepDictationsNobodyAwaits`): nobody has fetched it, he has not ended it and no daemon is awaited for it, so its
microphone closes and it is kept. One he has ended is closed by its limit (`Expire`); then main tells him and stops waiting
for it (`HearExpired`). `slot` is the one take the bar waits for: while it is taken the next press is refused, so every way a
take can end must free it (`FreeSlot` for one the recorder no longer has). The first version of this model did not have the
first case and the second did not have the others, and neither had the code.

`drain` is the other wait: the takes he has ended and the bar still waits for. Until an older one is out of it, the next
dictation is not asked for. So every way a take can end must also take it out of `drain` (`TheDrainEnds`): the daemon's end, a
refusal (`NotFetched`), a limit that ran out (`HearExpired`), a device that did not open (`Answered`) and a daemon that went
away. And whatever happens to the older take, the one he speaks stays on the bar, or its release would not be heard
(`HisTakeIsShown`). The model did not have this wait until a review found that a refused start left the next dictation waiting
for ever.

A take can be over before its microphone was opened: he let go while something was read aloud, or before the recorder's queue
came to it. Then nothing opens, a later fetch gets an empty answer (`AnswerNothing`) and there is no tail. If the opening has
already begun when he lets go (`begun`), it goes on and the take ends with its normal tail. `LetGo` has both. The model takes a
queued stop and the opening it overtakes as one step where the device is already open.

If a dictation's microphone does not open, the recorder says "nothing" once (`denied`), also when he has let go and the bar no
longer shows it. Main learns of it only from that word, or through the daemon if one has asked for the take (`HeardOfIt`). `EndIsToldOnce`:
the recorder's last word about such a take, or about one whose limit ran out, is said (`finals`), and nothing comes after it, also
no "lost". A "lost" may come before it: the sound still waits for the daemon then, and "kept" may follow.

A daemon that has asked for a take is never left waiting (`ReaderIsAnswered`): the microphone opens, or it hears that nothing comes.

Status 2026-12-26: `results/run.json` is the receipt, recorded on an M4 in 14 minutes: 11 configs pass and each of the 32
broken variants of that day breaks its rule. It counts only if its hashes match these files; the shared checker says so. Before `LeftAlone` and `KeepAlone` were added, the full sizes were run once, with every rare event of that time allowed: two takes and three sounds (3,690,794 states), three takes and one sound (8,706,843 states), both with
every invariant, and `Progress` (133,492 states). With them, `Progress` was run once more by hand with every rare event and
a take left alone, against every temporal rule: 282,309 states, no error. The larger of the first two did not fit the 180 s per config of that time, so the
committed `Overlap` and `ThirdPress` leave the rare events out (`Rare`: a crash, quit, daemon restart, lost or refused
microphone, full memory, Pause) and `Complete` has them all with two sounds.

The first runs also found three paths the code does not have. The model now says that presses open the microphone in their
order, and that sound two undecided presses may still get waits for both. The third is the assumption below.

Run: `bash formal/press-recorder/check.sh`.

## What the seven `Progress` configs cover, and what they do not

`Progress` used to be one config with all seven rare events. With the rules of 25 December it no longer fitted the 180 s per
config. This folder has 600 s since 26 December, for GitHub's slower Macs; the whole config would still be too slow there. The seven configs keep every temporal rule and split the rare events in threes, so that every single event and every
pair of events is checked. Each of nine broken variants of these rules is caught in each of the seven groups
(the tenth, `UnsaidRefusalMutant`, needs a refused microphone and has its own config only):
`by-hand/GROUPS.md` has the table and the hash of the model it was made from, `by-hand/groups.py` makes it again.

No committed config checks the temporal rules with four or more kinds of rare event in one run, or with these threes:
crash + quit + lose; crash + quit + full; crash + quit + refuse; crash + quit + pause; crash + restart + lose; crash + restart + full; crash + restart + refuse; crash + restart + pause; crash + lose + refuse; crash + lose + pause; crash + full + refuse; crash + full + pause; quit + restart + lose; quit + restart + full; quit + restart + refuse; quit + restart + pause; quit + lose + full; quit + lose + pause; quit + full + refuse; quit + refuse + pause; restart + lose + full; restart + lose + refuse; restart + full + pause; restart + refuse + pause; lose + full + refuse; lose + full + pause; lose + refuse + pause; full + refuse + pause.
The invariants are not affected: `Complete` has all seven events together.

The whole config was last run by hand on 31 December 2026, with the model whose hash is in `by-hand/GROUPS.md`: 259,614 states,
every rule holds.
It is `by-hand/ProgressWhole.cfg`, listed under `unusedConfigs`, and takes about eight minutes. After a change to the model,
run it again from this folder:

    bash ../tlc.sh -workers 1 -metadir ../../.build.noindex/press-recorder/whole -config by-hand/ProgressWhole.cfg PressRecorder.tla

| Config | Expected |
| --- | --- |
| Complete (two takes, two sounds, all rare events, every invariant) | PASS |
| Overlap (two takes, three sounds, no rare event, every invariant) | PASS |
| ThirdPress (three takes, one sound, no rare event, every invariant) | PASS |
| ProgressCrashQuitRestart (two takes, one sound, crash, quit and restart, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressQuitFullPause (two takes, one sound, quit, full and pause, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressRestartLosePause (two takes, one sound, restart, lose and pause, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressQuitLoseRefuse (two takes, one sound, quit, lose and refuse, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressCrashRefusePause (two takes, one sound, crash, refuse and pause, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressCrashLoseFull (two takes, one sound, crash, lose and full, every temporal rule but `NobodyElseEnds`) | PASS |
| ProgressRestartFullRefuse (two takes, one sound, restart, full and refuse, every temporal rule but `NobodyElseEnds`) | PASS |
| LeftAlone (two takes, one sound, a take left alone and a daemon restart, every temporal rule) | PASS |
| EraseUnfetchedMutant (a refused or cancelled take is wiped) | `EveryWordKept` fails |
| SplitExpiryMutant (the limit checks first and removes later; a fetch comes between) | `EveryWordKept` fails |
| CutAfterStopMutant (five seconds after Stop VoiceBar is told to forget the rest) | `EveryWordKept` fails |
| LateWithoutFileMutant (late sound is archived from memory and that write fails) | `EveryWordKept` fails |
| DropOnFailureMutant (a failed archive write removes the file) | `EveryWordKept` fails |
| ShareTailMutant (an older take keeps what a newer one began with) | `TwoTakesShareNothing` fails |
| ComeBackMutant (an older take hears again after a shorter newer one) | `NoHole` fails |
| PausedInFileMutant (VoiceBar's own file ignores Pause) | `PausedNeverReachesTheDisk` fails |
| SoxFallbackMutant (sox stands in for an offered take that does not come) | `OneMicrophone` fails |
| BesideSoxMutant (a press opens the microphone while the daemon's sox still records) | `OneMicrophone` fails |
| LimitFromStartMutant (the limit counts from the start of a dictation) | `HeldIsNeverCut` fails |
| NoLimitMutant (an ownerless take has no running limit) | `OwnedOrLimited` fails |
| SilentThirdMutant (a third press is refused without a word) | `NothingFailsSilently` fails |
| ThirdRecordsMutant (a refused third press still wants the microphone) | `NothingFailsSilently` fails |
| SilentFailureMutant (a start without a header fails without its reason) | `NothingFailsSilently` fails |
| AnyRecoveryMutant (a failed start offers an earlier take's recovery file) | `RecoveryIsItsOwn` fails |
| OpensForNothingMutant (a fetch after the release asks for the microphone of a take that never opened) | `NeverOpensForNothing` fails |
| EndToldTwiceMutant (the check a claim leaves behind reports a refused take again, as "lost") | `EndIsToldOnce` fails |
| UntoldRefusalMutant (a claimed take whose microphone may not open is dropped without a word) | `EndIsToldOnce` fails |
| NoSignalMutant (a stop before the opening does not wake the thread that answers the daemon) | `ReaderIsAnswered` fails (temporal) |
| UnsaidRefusalMutant (a claimed take whose microphone may not open is dropped without a word) | `TheSlotIsFreed` fails (temporal) |
| EndFirstMutant (the end is announced before the device is closed) | `EndMeansClosed` fails |
| CloseAlwaysMutant (dropping one take closes the device under another) | `NeverCutByAnother` fails |
| LateDiscardMutant (a late discard also ends a claimed take) | `ClaimedIsNeverDiscarded` fails |
| ServeUnclaimedMutant (a press can be fetched before it is a dictation) | `OnlyDictationsLeave` fails |
| CutWaitingMutant (the rule also takes one that waits its turn) | `WaitingIsNeverCut` fails |
| RefusalTakesTheBarMutant (a refused older take clears the bar of the one he speaks) | `HisTakeIsShown` fails |
| NoLimitForeverMutant (an ownerless take has no running limit) | `OwnerlessEnds` fails (temporal) |
| NeverCloseMutant (the device stays open after its last take) | `ClosesUnused` fails (temporal) |
| NeverWrittenMutant (a kept take never becomes a file) | `KeptIsWritten` fails (temporal) |
| SilentEndMutant (a take that ended by itself is still shown as recording) | `TheBarStopsToo` fails (temporal) |
| NeverImportedMutant (nobody tries a file again) | `FilesReachTheArchive` fails (temporal) |
| SilentExpiryMutant (the limit keeps a dictation he has ended, and nobody tells him) | `NothingFailsSilently` fails |
| UntoldExpiryMutant (the same mistake, against the rule that he is told in the end) | `ExpiredIsTold` fails (temporal) |
| StuckSlotMutant (the bar goes on waiting for a take that is over, so every later press is refused) | `TheSlotIsFreed` fails (temporal) |
| StuckDrainMutant (the bar goes on waiting for a refused take, so the next is never asked for) | `TheDrainEnds` fails (temporal) |
| AskRaceMutant (no rule: only a refusal that is heard ends such a take) | `NobodyElseEnds` fails (temporal) |

Two places where the model says less than `VoiceState.swift`. It would pass with either fault in the code, so only a test
covers them (`PressCaptureTests`):

- `HearExpired` never touches the bar of another take. In the code the message about an old take could take the bar from
  the next one, whose release was then ignored: `testTheNoticeForAnOldTakeDoesNotSwallowTheReleaseOfTheNextOne`, and
  `testTheNoticeForAnOldTakeIsShownAfterTheNextOnes` for a message that waits.
- He cannot cancel after `record` was sent, and the model has no Ask to stop. In the code Escape or Stop on an Ask could
  reach his own take beside it instead: `testStoppingTheAskBesideAnUnfetchedHoldEndsTheAsk`,
  `testCancellingTheAskDoesNotSilenceTheHoldItReplaced`, and `testCancellingTheAskLeavesTheTakeThatIsOpeningAlone` for a
  second take the daemon has only just been asked for.

## Steps the model leaves out

The model checks where every piece of sound goes, who may hold the microphone, and that the bar does not wait for ever for a
take that is over. It takes several steps of `VoiceState.swift` as one, or not at all, so it says nothing about a fault inside
them. A review of 26 December listed them:

- **From waiting to recording.** In the code a dictation waits (`.queued`), is sent (`.opening`) and is confirmed by the
  daemon. The model has no `.opening`: `Connect` is the daemon taking the start, not the bar sending it. It has no connection
  either, no check of what a daemon can do, and no reply that comes late or for another take. The review found a fault exactly
  there: a daemon that went away after such a start was sent, and before it answered, left the bar waiting, and every later
  press was refused. In the model `DaemonGone` ends that take in one step, so it could not show this. Tests cover it:
  `testAStartItsDaemonNeverConfirmedDoesNotHoldUpEveryLaterPress` (`RecordingJobOwnershipTests`) and
  `testATakeItsDaemonNeverConfirmedKeepsItsSoundAndLetsGoOfTheBarAtOnce` (`PressCaptureTests`).
- **A lost or replaced command connection.** The sound has a connection of its own, so a daemon can go on reading a take the bar
  has lost sight of. Here `DaemonGone` ends both at once. A second review found that letting go then ended nothing.
  `formal/lost-connection` is the small model for that; in this one it would multiply the states of `Progress`.
- **Two takes that end.** The model lets the second dictation be claimed before the first has ended, and keeps every take he
  has ended in one set (`drain`), also one that still waits. The code has one stopping take and holds back the stop of the
  second until its microphone is open.
- **A refusal.** `NotFetched` stands for a refusal and for a cancelled waiting take. It keeps the sound and frees the bar in one
  step, and it may come before anything was sent. The code matches the take, stops its timers, keeps the sound, frees the bar
  and chooses the message one after the other.
- **A start without VoiceBar's sound.** `ClaimPlain` never waits behind an older take, though in the code it can. No rule here
  says that such a start is answered in the end.
- **He sees and presses.** Taps, holds and locks are single steps, and how long a message stays is not modelled.

Lost by design, and only there: what a process had in its memory or on the line when it died (`Crash`, `DaemonGone`).

Assumed: a daemon needs longer to restart than VoiceBar's own queue needs to close a microphone it no longer uses. Without
that, a daemon that dies and comes back at once could start sox a moment before the close (`Closing`).

How long the microphone stays open after Stop is not in the model: `TailEnds` may come at any moment after `Stop`, so
every length the sound may choose (`ReleaseTail.swift`, w146) is covered. The daemon ends a take only at `Over` or
`StopLimit`, never by a clock that starts at Stop. That it may hear the end before the stop command, and then waits for
the command, is not modelled; `voicebar-recorder.test.ts` tests it.

Outside the model: sound before the device has opened (measured, see the PR), the 200 ms kept after a Pause click, which
press main claims and which key or button may end it (`PressCaptureTests`), late sound on a full disk, which can be neither written nor
archived (it stays in memory and is tried again, `voicebar-recorder.test.ts`), and a press made before main has heard that the microphone did not open
for the last one. The Swift and TypeScript tests are the conformance check; no replay runs from the TLC graph.
