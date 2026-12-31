| Property | Exact-property failing mutant configs |
| --- | --- |
| DrainEnds | WaitsForEverMutant |
| EveryEndedTakeRetained | DropArchiveMutant |
| FinishedOnce | FinishesTwiceMutant |
| HeldAtLimitIsSaved | CloseAtLimitMutant |
| NoPausedAudio | AppendWhilePausedMutant |
| NoTimeoutDuringPause | PauseCountsTowardTimeoutMutant, TimeoutWhilePausedMutant |
| NoTimeoutDuringSpeech | WallClockMutant |
| PausedSpansClosed | OpenSpanMutant |
| RawAccurate | TrimWordsMutant, AsBuiltMutant, CutsBlindMutant |
| RecurringSpeechNeverTimesOut | ReintroducedCapMutant |
| SettlesAfterSilence | StallMutant |
| SilenceTimesOut | NoTimeoutMutant |
| SpeechRenewsDeadline | NoRenewalMutant |
| StopCancelFromPaused | NoStopWhilePausedMutant |
| UnpausedRetained | ClipAtPauseMutant, NewTakeOnResumeMutant |
| UnscopedStopNeverEndsCapture | UnscopedEndsCaptureMutant, OpeningFallbackMutant |
