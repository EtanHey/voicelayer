----------------------- MODULE PttSilenceTimeout -----------------------
EXTENDS Naturals, Sequences
CONSTANT Policy
VARIABLE s
vars == <<s>>
\* Frames are "word" (speech), "quiet" (silence) or "aside": what the mic hears while the take is paused.
\* `said` and `quiet`, `owed` are spec ghosts: the frames the user is owed, the unpaused quiet minutes, and
\* the one tail frame (~200 ms) still owed after a Pause click. Everything else is the implementation.
\* BARE-STOP (2026-11-08): a take starts "opening" (record accepted, mic not yet open). A control that
\* arrives then is buffered and applied when the mic opens. `endedBy` records what ended the take.
Init == s = [phase |-> "opening", speech |-> FALSE, silence |-> 0, quiet |-> 0,
             wall |-> 0, event |-> "init", endedBy |-> "none", buffered |-> "none",
             paused |-> FALSE, grace |-> 0, owed |-> 0, spanOpen |-> FALSE, spans |-> 0,
             pcm |-> <<>>, said |-> <<>>, saved |-> <<>>, text |-> <<>>,
             held |-> <<>>, late |-> <<>>, tail |-> 0,
             seen |-> 0, silero |-> TRUE, lastWord |-> 0, unchecked |-> FALSE, finishes |-> 0]
\* The silence limit on VoiceBar's recorder: phase "draining", from the limit until the take ends. `held` is in VoiceBar
\* and not read yet; `tail`, the microphone may still give one more frame; `late`, what became a recording of its own.
\* What decides the text after the limit: `seen`, how much of the take Silero has looked at; `silero`, it works;
\* `lastWord`, the last speech it saw (pttLastSpeechEndSample; 0 is none); `unchecked`, the code's flag pttUncheckedAudio.
\* `finishes`, a ghost: how often the take was finished.
Open == /\ s.phase = "opening"
        /\ s' = IF s.buffered = "none" THEN [s EXCEPT !.phase = "recording", !.event = "open"]
                ELSE [s EXCEPT !.phase = "ended", !.finishes = 1, !.event = "open", !.endedBy = s.buffered, !.saved = s.pcm]
\* The take's own stop while the mic is still opening: F5/side button, Stop button or PTT release, carrying its
\* take id. It is buffered and applied at Open. Once recording, the take's own stop is Finish("stop").
ScopedStop == /\ s.phase = "opening"
              /\ s' = [s EXCEPT !.buffered = "stop", !.event = "scoped-stop"]
\* A stop with no take id (speak --stop, a read Stop, Hide over speech). Fixed: it stops speech only.
\* "unscopedEndsCapture" is the pre-fix redirect of a bare stop onto the live take (socket-handlers hasF5Capture
\* stamping); "openingFallback" is the pre-fix opening fallback (f5-capture bufferOpeningCaptureControl).
UnscopedStop ==
  /\ s.phase \in {"opening", "recording"}
  /\ s' = IF Policy = "unscopedEndsCapture" /\ s.phase = "recording"
            THEN [s EXCEPT !.phase = "ended", !.finishes = 1, !.event = "unscoped-stop", !.endedBy = "unscoped", !.saved = s.pcm,
                           !.paused = FALSE, !.grace = 0, !.owed = 0, !.spanOpen = FALSE]
          ELSE IF Policy = "openingFallback" /\ s.phase = "opening" /\ s.buffered = "none"
            THEN [s EXCEPT !.buffered = "unscoped", !.event = "unscoped-stop"]
          ELSE [s EXCEPT !.event = "speech-stop"]
\* One timer step is one minute. Wall age is only a saturated observation monitor.
SilenceDeadline == 10
ObservationLimit == 20
PcmBound == 4
SpanBound == 2
\* The last word Silero saw in the first n frames.
LastWord(seq, n) == LET words == {i \in 1..n: seq[i] = "word"} IN IF words = {} THEN 0 ELSE CHOOSE i \in words: \A k \in words: k <= i
MinSilence(n) == IF n > SilenceDeadline THEN SilenceDeadline ELSE n
Keep(seq, frame) == IF Len(seq) < PcmBound THEN Append(seq, frame) ELSE seq
Frame(spoken) ==
  /\ s.phase = "recording"
  /\ LET owedFrame == ~s.paused \/ s.owed > 0
         admitted == ~s.paused \/ s.grace > 0 \/ Policy = "appendWhilePaused"
         frame == IF ~owedFrame THEN "aside" ELSE IF spoken THEN "word" ELSE "quiet"
     IN s' = [s EXCEPT !.pcm = IF admitted THEN Keep(@, frame) ELSE @,
                       !.said = IF owedFrame THEN Keep(@, frame) ELSE @,
                       !.grace = IF s.paused /\ @ > 0 THEN @ - 1 ELSE @,
                       !.owed = IF s.paused /\ @ > 0 THEN @ - 1 ELSE @,
                       !.speech = IF admitted THEN spoken ELSE @,
                       !.event = IF ~admitted THEN "gated" ELSE IF spoken THEN "speech" ELSE "silence",
                       !.silence = IF admitted /\ spoken /\ Policy # "noRenewal" THEN 0 ELSE @,
                       !.quiet = IF owedFrame /\ spoken THEN 0 ELSE @]
\* A paused minute is neither silence nor speech: the deadline clock stands still.
Tick == /\ s.phase = "recording"
        /\ s' = [s EXCEPT !.wall = IF @<ObservationLimit + 1 THEN @+1 ELSE @, !.event="tick",
                          !.speech = IF s.paused THEN @ ELSE FALSE,
                          !.silence = IF s.paused /\ Policy # "pauseCounts" THEN @ ELSE MinSilence(@ + 1),
                          !.quiet = IF s.paused THEN @ ELSE MinSilence(@ + 1)]
LimitReached ==
           /\ s.phase = "recording"
           /\ Policy # "noTimeout"
           /\ (~s.paused \/ Policy = "timeoutWhilePaused")
           /\ IF Policy = "wall" THEN s.wall >= 2 ELSE
                 (~s.speech /\ s.silence = SilenceDeadline) \/ (Policy = "cap" /\ s.wall >= ObservationLimit)
\* sox ends at once. VoiceBar is asked for its end and read on; the old way (closeAtLimit) told it to forget what it held.
\* The limit comes only when Silero has seen everything read so far. PcmBound holds for frames before the limit: the two
\* that can still come always have room.
Timeout ==
  /\ LimitReached
  /\ LET at == [s EXCEPT !.endedBy = "timeout", !.seen = Len(s.pcm), !.lastWord = LastWord(s.pcm, Len(s.pcm))]
         over == [at EXCEPT !.phase = "ended", !.event = "end", !.finishes = 1,
                            !.saved = IF Policy = "dropArchive" THEN <<>> ELSE s.pcm] IN
     \/ s' = over
     \/ \E rest \in {<<>>, <<"word">>, <<"quiet">>}:
          s' = IF Policy = "closeAtLimit" THEN [over EXCEPT !.said = @ \o rest]
               ELSE [at EXCEPT !.phase = "draining", !.event = "limit", !.wall = 0, !.tail = 1, !.held = rest, !.said = @ \o rest]
\* Sound that still comes belongs to this take. The limit has run out: a word no longer renews it.
DrainFrame(spoken) == LET frame == IF spoken THEN "word" ELSE "quiet" IN
  /\ s.phase = "draining" /\ s.tail = 1
  /\ s' = [s EXCEPT !.tail = 0, !.held = Append(@, frame), !.said = Append(@, frame), !.event = "drain"]
DrainRead == /\ s.phase = "draining" /\ s.held # <<>>
             /\ s' = [s EXCEPT !.pcm = @ \o s.held, !.held = <<>>, !.event = "drain"]
\* Silero looks at what was read, a chunk at a time and later than the reading. Or it fails, and looks at nothing more.
DrainCheck == /\ s.phase = "draining" /\ s.silero /\ s.seen < Len(s.pcm)
              /\ s' = [s EXCEPT !.seen = @ + 1, !.lastWord = LastWord(s.pcm, s.seen + 1), !.event = "drain"]
DrainFails == /\ s.phase = "draining" /\ s.silero /\ s.seen < Len(s.pcm)
              /\ s' = [s EXCEPT !.silero = FALSE, !.event = "drain"]
\* He presses Stop, or cancels: nobody waits for Silero any more, only for END. A Pause is refused now ("stopping"), so it
\* is no step here. The mutant (SecondStop) lets a Stop finish the take, and END finishes it again.
DrainStop == /\ s.phase = "draining" /\ ~s.unchecked /\ s' = [s EXCEPT !.unchecked = TRUE, !.event = "drain"]
DrainCancel == /\ s.phase = "draining" /\ s' = [s EXCEPT !.unchecked = TRUE, !.endedBy = "cancel", !.event = "drain"]
Over(rest, flag) == [s EXCEPT !.phase = IF s.endedBy = "cancel" THEN "cancelled" ELSE "ended", !.event = "end",
                              !.saved = s.pcm, !.held = <<>>, !.late = rest, !.tail = 0, !.finishes = @ + 1, !.unchecked = flag]
\* END: every byte VoiceBar held has been read. The take ends once Silero has seen it all, or is not waited for, and the
\* flag is set from what is so at that moment. The mutant asBuilt (526a4442c) neither waited nor had the flag; cutsBlind
\* forgets that Silero failed.
DrainEnd == /\ s.phase = "draining" /\ s.held = <<>>
            /\ Policy = "asBuilt" \/ s.unchecked \/ ~s.silero \/ s.seen = Len(s.pcm)
            /\ s' = Over(<<>>, Policy # "asBuilt" /\ (s.unchecked \/ IF s.silero THEN s.seen < Len(s.pcm) ELSE Policy # "cutsBlind"))
\* Five seconds without sound before END: the take ends with what it has, the rest is its own recording. The reader is not
\* done, so the flag is set. A lost connection, and five seconds of waiting for Silero after END, end here too.
DrainGivesUp == /\ s.phase = "draining" /\ Policy # "waitsForEver"
                /\ s' = Over(s.held, TRUE)
SecondStop == /\ Policy = "finishesTwice" /\ s.phase = "draining" /\ s.finishes = 0
              /\ s' = [s EXCEPT !.finishes = 1]
\* The click keeps one more frame (~200 ms) so a word in flight is not clipped.
Pause == /\ s.phase = "recording" /\ ~s.paused /\ s.spans < SpanBound
         /\ s' = [s EXCEPT !.paused = TRUE, !.grace = IF Policy = "clip" THEN 0 ELSE 1, !.owed = 1,
                           !.spanOpen = TRUE, !.spans = @ + 1, !.event = "pause"]
Resume == /\ s.phase = "recording" /\ s.paused
          /\ s' = [s EXCEPT !.paused = FALSE, !.grace = 0, !.owed = 0, !.spanOpen = FALSE, !.event = "resume",
                            !.pcm = IF Policy = "newTake" THEN <<>> ELSE @]
\* Stop and Cancel end the take from either state; every take, cancelled too, is archived whole.
Finish(how) == /\ s.phase = "recording"
               /\ (~s.paused \/ Policy # "noStopWhilePaused")
               /\ s' = [s EXCEPT !.phase = IF how = "cancel" THEN "cancelled" ELSE "ended", !.event = "end",
                                 !.endedBy = how, !.finishes = 1, !.saved = s.pcm, !.paused = FALSE, !.grace = 0, !.owed = 0,
                                 !.spanOpen = IF Policy = "openSpan" THEN @ ELSE FALSE]
Transcribe == /\ s.phase = "ended" /\ Policy # "stall"
              /\ s' = [s EXCEPT !.phase = "transcribed", !.event="transcribe",
                                !.text = IF Policy = "trim" /\ Len(s.pcm) > 0
                                         THEN SubSeq(s.pcm, 1, Len(s.pcm) - 1)
                                         ELSE IF s.endedBy = "timeout" /\ ~s.unchecked
                                         \* No speech: nothing is decoded. Otherwise up to the last speech; the code adds 3 s.
                                         THEN SubSeq(s.pcm, 1, s.lastWord) ELSE s.pcm]
Next == (\E spoken \in BOOLEAN: Frame(spoken)) \/ Tick \/ Timeout \/ Pause \/ Resume
        \/ Finish("stop") \/ Finish("cancel") \/ Transcribe \/ (\E spoken \in BOOLEAN: DrainFrame(spoken))
        \/ DrainRead \/ DrainCheck \/ DrainFails \/ DrainStop \/ DrainCancel \/ DrainEnd \/ DrainGivesUp \/ SecondStop \/ Open \/ ScopedStop \/ UnscopedStop
Spec == Init /\ [][Next]_vars /\ WF_vars(Open) /\ WF_vars(Tick) /\ WF_vars(Timeout) /\ WF_vars(Transcribe)
        /\ WF_vars(DrainGivesUp)
NoTimeoutDuringSpeech == s.endedBy = "timeout" => ~s.speech /\ s.silence = SilenceDeadline
\* BARE-STOP: only the take's own stop, a cancel, or its silence timeout ends a dictation capture.
UnscopedStopNeverEndsCapture == s.endedBy \in {"none", "stop", "cancel", "timeout"}
EveryEndedTakeRetained == s.phase \notin {"recording", "draining"} => s.saved = s.pcm
\* The text is the take. After the silence limit it may stop early, but no word of his may come after that place.
RawAccurate == s.phase = "transcribed" =>
  \/ s.text = s.pcm
  \/ /\ s.endedBy = "timeout" /\ s.text = SubSeq(s.pcm, 1, Len(s.text))
     /\ \A i \in Len(s.text) + 1..Len(s.pcm): s.pcm[i] # "word"
SettlesAfterSilence == s.phase = "ended" ~> s.phase = "transcribed"
SpeechRenewsDeadline == s.event="speech" => s.silence=0
RecurringSpeechNeverTimesOut == (s.phase="recording" /\ (s.speech \/ s.silence < SilenceDeadline)) => ~ENABLED Timeout
\* A paused take is not silent, so only unpaused silence owes a timeout.
SilenceTimesOut == (s.phase="recording" /\ ~s.paused /\ ~s.speech /\ s.silence=SilenceDeadline)
                  ~> (s.phase # "recording" \/ s.speech \/ s.paused)
\* Pause/resume (Etan 2026-11-08): nothing the mic hears while paused reaches the take...
NoPausedAudio == \A i \in 1..Len(s.pcm): s.pcm[i] # "aside"
\* ...and everything said while not paused, plus the click's tail, stays in the same take.
UnpausedRetained == s.phase \notin {"ended", "cancelled", "transcribed"} => s.pcm \o s.held = s.said
\* What VoiceBar still held at the limit, and what came after it, is in the saved take. Only what never came in five
\* seconds, or was behind a lost connection, is a recording of its own.
HeldAtLimitIsSaved == s.phase \in {"ended", "cancelled", "transcribed"} => s.saved \o s.late = s.said
FinishedOnce == s.phase \in {"ended", "cancelled", "transcribed"} => s.finishes = 1
DrainEnds == s.phase = "draining" ~> s.phase # "draining"
\* Paused time never counts toward the silence deadline, and no timeout fires during a pause.
NoTimeoutDuringPause == s.endedBy = "timeout" => ~s.paused /\ s.quiet = SilenceDeadline
StopCancelFromPaused == s.phase = "recording" => ENABLED Finish("stop") /\ ENABLED Finish("cancel")
\* Every paused span is closed in the metadata once the take ends.
PausedSpansClosed == s.phase # "recording" => ~s.spanOpen
=============================================================================
