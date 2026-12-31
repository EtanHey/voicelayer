# Broken variants by group

Written by `by-hand/groups.py`. 63 of 63 caught by the rule named.
`PressRecorder.tla` sha256 `3b2825e2271db1657436434abe451254f3b94c9e1dfb75eb29f19da5b4c066d5`.

| Variant | Rule | CrashLoseFull | CrashQuitRestart | CrashRefusePause | QuitFullPause | QuitLoseRefuse | RestartFullRefuse | RestartLosePause |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| NoLimitForeverMutant | `OwnerlessEnds` | caught | caught | caught | caught | caught | caught | caught |
| NeverCloseMutant | `ClosesUnused` | caught | caught | caught | caught | caught | caught | caught |
| NeverWrittenMutant | `KeptIsWritten` | caught | caught | caught | caught | caught | caught | caught |
| SilentEndMutant | `TheBarStopsToo` | caught | caught | caught | caught | caught | caught | caught |
| NeverImportedMutant | `FilesReachTheArchive` | caught | caught | caught | caught | caught | caught | caught |
| UntoldExpiryMutant | `ExpiredIsTold` | caught | caught | caught | caught | caught | caught | caught |
| StuckSlotMutant | `TheSlotIsFreed` | caught | caught | caught | caught | caught | caught | caught |
| StuckDrainMutant | `TheDrainEnds` | caught | caught | caught | caught | caught | caught | caught |
| NoSignalMutant | `ReaderIsAnswered` | caught | caught | caught | caught | caught | caught | caught |
