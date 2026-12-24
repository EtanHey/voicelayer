---------------------------- MODULE PressRecorder ----------------------------
(* w99: VoiceBar opens the microphone when the key goes down and holds the   *)
(* sound until the daemon fetches it. Main and the daemon may stall for ever  *)
(* or go away; only the recorder's own queues and the clock are fair.         *)
(* A take is a press ("pressed"), a dictation nobody reads yet ("claimed"),  *)
(* one the daemon reads ("fetched"), complete ("done"), a file for the        *)
(* archive ("kept", in memory until Write), or without sound ("gone").        *)
(* Take 1 is older than take 2. Sound is numbered in the order it was said.   *)
(* `held` is not sent yet, `maybe` waits for a newer press to be decided,     *)
(* `got` reached the daemon, `file` the disk. `sox` are the takes the daemon  *)
(* records by itself. Ghosts: `heard` is the sound a take was given, `bad`    *)
(* names a broken rule. Sound before the device has opened is not modelled.   *)
(*                                                                           *)
(* Mutant "noLimit":      an ownerless take has no running limit.            *)
(*        "eraseUnfetched": a refused or cancelled take is wiped (finding 1). *)
(*        "shareTail":    an older take keeps what a newer one began with (2).*)
(*        "comeBack":     an older take hears again after a shorter newer one.*)
(*        "splitExpiry":  the limit checks first and removes later (4).      *)
(*        "soxEarly":     the daemon opens sox when no header came in time (5).*)
(*        "cutAfterStop": the daemon closes the take a fixed time after Stop (7).*)
(*        "neverWritten": a kept take never becomes a file.                  *)
(*        "endFirst":     the end is announced before the device is closed.  *)
(*        "closeAlways":  dropping one take closes the device under another. *)
(*        "lateDiscard":  a late discard also ends a claimed take.           *)
(*        "serveUnclaimed": a press can be fetched before it is a dictation. *)
(*        "neverClose":   the device stays open after its last take.         *)
EXTENDS Naturals, Integers
CONSTANTS Takes, Sound, Limit, Mutant
VARIABLES st, wants, started, open, said, heard, held, maybe, got, file, left, due,
          stopping, ending, ended, sox, quit, bad
device == <<started, open, said>>
sounds == <<heard, held, maybe, got, file>>
ends == <<stopping, ending, ended>>
vars == <<st, wants, device, sounds, left, due, ends, sox, quit, bad>>

Ownerless == {"pressed", "claimed"}
Dictation(t) == st[t] \in {"claimed", "fetched"}
Using == {t \in Takes: wants[t]}
Hearing(t) == wants[t] /\ started[t]
Older(t) == {u \in Takes: u < t}
Running == IF Mutant = "noLimit" THEN -1 ELSE Limit
None == [t \in Takes |-> {}]
No == [t \in Takes |-> FALSE]

Init == /\ st = [t \in Takes |-> "none"] /\ wants = No /\ started = No /\ open = FALSE /\ said = 0
        /\ heard = None /\ held = None /\ maybe = None /\ got = None /\ file = None
        /\ left = [t \in Takes |-> -1] /\ due = No /\ stopping = No /\ ending = No /\ ended = No
        /\ sox = {} /\ quit = FALSE /\ bad = {}

(* ---- steps several actions share ---- *)
\* The takes in S are wiped. What an older take shared with such a press is the older one's again.
Wipe(S) == /\ st' = [t \in Takes |-> IF t \in S THEN "gone" ELSE st[t]]
           /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
           /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]
           /\ LET back(t) == \E u \in S: t < u IN
                /\ held' = [t \in Takes |-> IF t \in S THEN {} ELSE IF back(t) THEN held[t] \union maybe[t] ELSE held[t]]
                /\ maybe' = [t \in Takes |-> IF t \in S \/ back(t) THEN {} ELSE maybe[t]]
           \* A press was no dictation, so nothing is owed. A wiped dictation still is.
           /\ heard' = [t \in Takes |-> IF t \in S /\ st[t] = "pressed" THEN {} ELSE heard[t]]
           /\ open' = (open /\ (Mutant # "closeAlways" \/ S = {}))
           /\ UNCHANGED <<started, said, got, file>>

\* The takes in S leave the daemon's reach in this one step; Write makes files of them.
Keep(S) == /\ st' = [t \in Takes |-> IF t \in S THEN "kept" ELSE st[t]]
           /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
           /\ ending' = [t \in Takes |-> t \in S \/ ending[t]]
           /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]

(* ---- the key thread ---- *)
\* The device may already be open for the older take: then this one hears from here on.
Press(t) == /\ ~quit /\ st[t] = "none" /\ \A u \in Older(t): st[u] # "none"
            /\ st' = [st EXCEPT ![t] = "pressed"] /\ wants' = [wants EXCEPT ![t] = TRUE]
            /\ started' = [started EXCEPT ![t] = open] /\ left' = [left EXCEPT ![t] = Running]
            /\ UNCHANGED <<open, said, sounds, due, ends, sox, quit, bad>>

\* A tap, Escape, sleep, hide, a replaced listener, or the gesture decided on main.
Discard(t) == /\ st[t] = "pressed" \/ (Mutant = "lateDiscard" /\ st[t] = "claimed")
              /\ bad' = bad \union (IF st[t] = "pressed" THEN {} ELSE {"claimDiscarded"})
              /\ Wipe({t}) /\ UNCHANGED <<due, ends, sox, quit>>

(* ---- main ---- *)
\* From a press, from a record without one, or over a speaker (nothing opens before the daemon connects).
\* With early sound, the older take ends where this one began. Main claims only the newest press it accepted and
\* throws older undecided ones away (`settle`); here that comes first.
Claim(t) == /\ ~quit /\ st[t] \in {"pressed", "none"} /\ \A u \in Older(t): st[u] \notin {"none", "pressed"}
            /\ st' = [st EXCEPT ![t] = "claimed"] /\ left' = [left EXCEPT ![t] = Running]
            /\ \E early \in BOOLEAN:
                 LET over(u) == early /\ u \in Older(t)
                     ends1(u) == over(u) /\ Dictation(u) /\ wants[u] /\ Mutant # "comeBack" IN
                 /\ early \/ st[t] = "none"
                 /\ started' = [started EXCEPT ![t] = IF st[t] = "none" THEN early /\ open ELSE @]
                 /\ wants' = [u \in Takes |-> IF u = t /\ st[t] = "none" THEN early ELSE wants[u] /\ ~ends1(u)]
                 /\ ending' = [u \in Takes |-> ending[u] \/ ends1(u)]
                 /\ maybe' = [u \in Takes |-> IF over(u) THEN {} ELSE maybe[u]]
                 /\ held' = [u \in Takes |-> IF over(u) /\ Mutant = "shareTail" THEN held[u] \union maybe[u] ELSE held[u]]
                 /\ heard' = [u \in Takes |-> IF over(u) /\ Mutant # "shareTail" THEN heard[u] \ maybe[u] ELSE heard[u]]
            /\ UNCHANGED <<open, said, got, file, due, stopping, ended, sox, quit, bad>>

Stop(t) == /\ Dictation(t) /\ wants[t] /\ ~stopping[t]
           /\ stopping' = [stopping EXCEPT ![t] = TRUE]
           /\ UNCHANGED <<st, wants, device, sounds, left, due, ending, ended, sox, quit, bad>>

\* The daemon refused the take, or it was cancelled while it waited behind the older one.
NotFetched(t) == /\ st[t] = "claimed" /\ UNCHANGED <<due, stopping, ended, sox, quit, bad>>
                 /\ IF Mutant = "eraseUnfetched" THEN Wipe({t}) /\ UNCHANGED ending
                    ELSE Keep({t}) /\ UNCHANGED <<device, sounds>>

Quit == /\ ~quit /\ quit' = TRUE
        /\ \A t \in Takes: st[t] # "pressed" \* Shutdown discards the presses first.
        /\ Keep({t \in Takes: Dictation(t)}) /\ UNCHANGED <<device, sounds, due, stopping, ended, sox, bad>>

(* ---- the recorder's queues and the clock ---- *)
\* A dictation that only now begins to hear (over a speaker) ends the older one too.
Open == /\ ~quit /\ \E t \in Using: ~started[t]
        /\ LET over(u) == wants[u] /\ Dictation(u) /\ \E t \in Using: u < t /\ ~started[t] /\ Dictation(t) IN
             /\ wants' = [u \in Takes |-> wants[u] /\ ~over(u)]
             /\ ending' = [u \in Takes |-> ending[u] \/ over(u)]
        /\ open' = TRUE /\ started' = [t \in Takes |-> started[t] \/ wants[t]]
        /\ UNCHANGED <<st, said, sounds, left, due, stopping, ended, sox, quit, bad>>

\* No permission, or the device refuses. There is no sound, and the daemon may use sox.
OpenFails(t) == /\ ~open /\ wants[t] /\ ~started[t] /\ Wipe({t}) /\ UNCHANGED <<due, ends, sox, quit, bad>>

\* One dictation hears, the newest; a press nobody has decided about hears too, and the older take waits for that.
Hear == /\ open /\ said < Sound /\ said' = said + 1
        /\ LET hears(t) == Hearing(t) /\ ~\E u \in Takes: t < u /\ Hearing(u) /\ Dictation(u)
               waits(t) == \E u \in Takes: t < u /\ Hearing(u) /\ st[u] = "pressed" IN
             /\ heard' = [t \in Takes |-> IF hears(t) THEN heard[t] \union {said + 1} ELSE heard[t]]
             /\ held' = [t \in Takes |-> IF hears(t) /\ ~waits(t) THEN held[t] \union {said + 1} ELSE held[t]]
             /\ maybe' = [t \in Takes |-> IF hears(t) /\ waits(t) THEN maybe[t] \union {said + 1} ELSE maybe[t]]
        /\ UNCHANGED <<st, wants, started, open, got, file, left, due, ends, sox, quit, bad>>

TailEnds(t) == /\ stopping[t] /\ wants[t]
               /\ wants' = [wants EXCEPT ![t] = FALSE] /\ ending' = [ending EXCEPT ![t] = TRUE]
               /\ UNCHANGED <<st, device, sounds, left, due, stopping, ended, sox, quit, bad>>

\* The memory limit: the daemon has stopped reading. The take ends; what is held stays.
Full(t) == /\ Dictation(t) /\ wants[t] /\ held[t] # {}
           /\ wants' = [wants EXCEPT ![t] = FALSE] /\ ending' = [ending EXCEPT ![t] = TRUE]
           /\ UNCHANGED <<st, device, sounds, left, due, stopping, ended, sox, quit, bad>>

Close == /\ open /\ Using = {} /\ Mutant # "neverClose" /\ open' = FALSE
         /\ UNCHANGED <<st, wants, started, said, sounds, left, due, ends, sox, quit, bad>>

\* Closed for this take, and nothing of its sound is undecided any more.
Announce(t) == /\ ending[t] /\ ~ended[t] /\ maybe[t] = {} /\ st[t] \in {"claimed", "fetched", "kept"}
               /\ ~open \/ Using # {} \/ Mutant = "endFirst"
               /\ ended' = [ended EXCEPT ![t] = TRUE]
               /\ bad' = bad \union (IF open /\ Using = {} THEN {"endedOpen"} ELSE {})
               /\ UNCHANGED <<st, wants, device, sounds, left, due, stopping, ending, sox, quit>>

Write(t) == /\ st[t] = "kept" /\ ended[t] /\ held[t] # {} /\ Mutant # "neverWritten"
            /\ file' = [file EXCEPT ![t] = held[t]] /\ held' = [held EXCEPT ![t] = {}]
            /\ UNCHANGED <<st, wants, device, heard, maybe, got, left, due, ends, sox, quit, bad>>

\* The device goes away under every take that uses it.
Lose == /\ open /\ open' = FALSE
        /\ ending' = [t \in Takes |-> ending[t] \/ Hearing(t)]
        /\ wants' = [t \in Takes |-> wants[t] /\ ~started[t]]
        /\ UNCHANGED <<st, started, said, sounds, left, due, stopping, ended, sox, quit, bad>>

Tick == /\ \E t \in Takes: left[t] > 0
        /\ left' = [t \in Takes |-> IF left[t] > 0 THEN left[t] - 1 ELSE left[t]]
        /\ UNCHANGED <<st, wants, device, sounds, due, ends, sox, quit, bad>>

\* Found ownerless and taken in one step, so a fetch comes before it or finds nothing.
Expire(t) == /\ Mutant # "splitExpiry" /\ st[t] \in Ownerless /\ left[t] = 0
             /\ UNCHANGED <<due, stopping, ended, sox, quit, bad>>
             /\ IF st[t] = "pressed" THEN Wipe({t}) /\ UNCHANGED ending
                ELSE Keep({t}) /\ UNCHANGED <<device, sounds>>

ExpiryChecks(t) == /\ Mutant = "splitExpiry" /\ st[t] \in Ownerless /\ left[t] = 0 /\ ~due[t]
                   /\ due' = [due EXCEPT ![t] = TRUE]
                   /\ UNCHANGED <<st, wants, device, sounds, left, ends, sox, quit, bad>>
\* A fetch that came between the two is not seen.
ExpiryRemoves(t) == /\ due[t] /\ st[t] \in {"pressed", "claimed", "fetched"} /\ due' = [due EXCEPT ![t] = FALSE]
                    /\ UNCHANGED <<stopping, ended, sox, quit, bad>>
                    /\ IF st[t] = "claimed" THEN Keep({t}) /\ UNCHANGED <<device, sounds>>
                       ELSE Wipe({t}) /\ UNCHANGED ending

(* ---- the daemon ---- *)
Fetch(t) == /\ st[t] = "claimed" \/ (Mutant = "serveUnclaimed" /\ st[t] = "pressed")
            /\ st' = [st EXCEPT ![t] = "fetched"] /\ left' = [left EXCEPT ![t] = -1]
            /\ wants' = [wants EXCEPT ![t] = @ \/ (~started[t] /\ ~ending[t])]
            /\ bad' = bad \union (IF st[t] = "claimed" THEN {} ELSE {"leaked"})
            /\ UNCHANGED <<device, sounds, due, ends, sox, quit>>

Deliver(t) == /\ st[t] = "fetched" /\ held[t] # {}
              /\ got' = [got EXCEPT ![t] = @ \union held[t]] /\ held' = [held EXCEPT ![t] = {}]
              /\ UNCHANGED <<st, wants, device, heard, maybe, file, left, due, ends, sox, quit, bad>>

Finish(t) == /\ st[t] = "fetched" /\ ended[t] /\ held[t] = {} /\ st' = [st EXCEPT ![t] = "done"]
             /\ UNCHANGED <<wants, device, sounds, left, due, ends, sox, quit, bad>>

\* The limit after Stop. The daemon hands the take on without the rest and archives the rest when it comes, so for the
\* sound nothing changes: Deliver goes on. The mutant tells VoiceBar to forget it.
StopLimit(t) == /\ Mutant = "cutAfterStop" /\ st[t] = "fetched" /\ stopping[t]
                /\ Wipe({t}) /\ UNCHANGED <<due, ends, sox, quit, bad>>

\* The connection of a take VoiceBar no longer has ends once the device is closed for it. That is the leave to use sox.
Sox(t) == /\ t \notin sox /\ sox' = sox \union {t}
          /\ \/ st[t] \in {"kept", "gone"} /\ (~open \/ Using # {})
             \/ Mutant = "soxEarly" /\ st[t] = "fetched" /\ ~started[t]
          /\ UNCHANGED <<st, wants, device, sounds, left, due, ends, quit, bad>>

\* A restart or crash: every connection ends. What was not sent is kept.
DaemonGone == /\ \E t \in Takes: st[t] = "fetched"
              /\ Keep({t \in Takes: st[t] = "fetched"}) /\ sox' = {}
              /\ UNCHANGED <<device, sounds, due, stopping, ended, quit, bad>>

Recorder == Open \/ Close \/ \E t \in Takes: \/ TailEnds(t) \/ Announce(t) \/ Expire(t) \/ Write(t)
                                             \/ OpenFails(t) \/ Full(t) \/ ExpiryChecks(t) \/ ExpiryRemoves(t)
Next == Recorder \/ Tick \/ Hear \/ Lose \/ DaemonGone \/ Quit
        \/ \E t \in Takes: \/ Press(t) \/ Discard(t) \/ Claim(t) \/ Stop(t) \/ NotFetched(t)
                           \/ Fetch(t) \/ Deliver(t) \/ Finish(t) \/ StopLimit(t) \/ Sox(t)
Spec == /\ Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Open) /\ WF_vars(Close)
        /\ \A t \in Takes: WF_vars(TailEnds(t)) /\ WF_vars(Announce(t)) /\ WF_vars(Expire(t)) /\ WF_vars(Write(t))

Places(t) == held[t] \union got[t] \union file[t]
\* Every sound a dictation was given is with the daemon, on disk, or still held for one of the two.
EveryWordKept == \A t \in Takes: st[t] # "pressed" => heard[t] \subseteq UNION {Places(u) \union maybe[u]: u \in Takes}
TwoTakesShareNothing == \A t, u \in Takes: (t < u /\ st[t] # "pressed" /\ st[u] # "pressed") => Places(t) \cap Places(u) = {}
\* A take is one stretch of time.
NoHole == \A t \in Takes: \A a, b \in heard[t]: a..b \subseteq heard[t]
\* An open microphone always has an owner or a running limit; without a user it is about to close (ClosesUnused).
OwnedOrLimited == open => \/ Using = {}
                          \/ \E t \in Using: st[t] = "fetched" \/ (st[t] \in Ownerless /\ left[t] >= 0)
\* The daemon never records a take that VoiceBar still records.
NeverTwoMicrophones == \A t \in sox: ~(open /\ Hearing(t))
\* The daemon books the microphone free on this word, so it comes after the close.
EndMeansClosed == "endedOpen" \notin bad
\* A take that hears is never cut by another one's end.
NeverCutByAnother == \A t \in Using: started[t] => open
ClaimedIsNeverDiscarded == "claimDiscarded" \notin bad
\* Nothing leaves VoiceBar before the press is a dictation.
OnlyDictationsLeave == "leaked" \notin bad
\* With main and the daemon stalled for good, the microphone still closes.
OwnerlessEnds == \A t \in Takes: (st[t] \in Ownerless) ~> (st[t] \notin Ownerless)
ClosesUnused == (open /\ Using = {}) ~> (~open \/ Using # {})
KeptIsWritten == \A t \in Takes: (st[t] = "kept" /\ held[t] # {}) ~> (held[t] = {})
=============================================================================
