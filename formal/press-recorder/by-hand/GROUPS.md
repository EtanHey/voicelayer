# Broken variants by group

Written by `by-hand/groups.py`. 56 of 56 caught by the rule named.
`PressRecorder.tla` sha256 `c9c9b81be9b75f79e9a65e04cbebe180f26a478e6b6a4baf3a1bb3f168949ae5`.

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
