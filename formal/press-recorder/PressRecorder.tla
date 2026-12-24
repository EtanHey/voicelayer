---------------------------- MODULE PressRecorder ----------------------------
(* w99: VoiceBar opens the microphone when the key goes down and holds the   *)
(* sound until the daemon fetches it. Main and the daemon may stall for ever  *)
(* or go away; only the recorder's own queue and the clock are fair.          *)
(* A take is a press ("pressed"), a dictation nobody reads yet ("claimed"),  *)
(* one the daemon reads ("fetched"), complete ("done") or wiped ("gone").    *)
(* Ghosts: `heard` is the sound a take was owed, `bad` names a broken rule.   *)
(* Sound before the device has opened is outside this model; it is measured.  *)
(*                                                                           *)
(* Mutant "noLimit":      an ownerless take has no running limit.            *)
(*        "noByteWait":   the daemon ends the take after the tail's wall     *)
(*                        time, as it does with sox, not at the last byte.   *)
(*        "endFirst":     the end is announced before the device is closed.  *)
(*        "closeAlways":  dropping one take closes the device under another. *)
(*        "lateDiscard":  a late discard also ends a claimed take.           *)
(*        "serveUnclaimed": a press can be fetched before it is a dictation. *)
(*        "neverClose":   the device stays open after its last take.         *)
EXTENDS Naturals, Integers
CONSTANTS Takes, Sound, Limit, Mutant
VARIABLES st, wants, started, open, heard, held, got, left, stopping, ending, ended, bad
vars == <<st, wants, started, open, heard, held, got, left, stopping, ending, ended, bad>>

Ownerless == {"pressed", "claimed"}
Using == {t \in Takes: wants[t]}
Running == IF Mutant = "noLimit" THEN -1 ELSE Limit

Init == /\ st = [t \in Takes |-> "none"] /\ open = FALSE
        /\ wants = [t \in Takes |-> FALSE] /\ started = [t \in Takes |-> FALSE]
        /\ heard = [t \in Takes |-> 0] /\ held = [t \in Takes |-> 0] /\ got = [t \in Takes |-> 0]
        /\ left = [t \in Takes |-> -1] /\ bad = {}
        /\ stopping = [t \in Takes |-> FALSE] /\ ending = [t \in Takes |-> FALSE] /\ ended = [t \in Takes |-> FALSE]

(* ---- the key thread ---- *)
Press(t) == /\ st[t] = "none" /\ st' = [st EXCEPT ![t] = "pressed"]
            /\ wants' = [wants EXCEPT ![t] = TRUE] /\ left' = [left EXCEPT ![t] = Running]
            /\ UNCHANGED <<started, open, heard, held, got, stopping, ending, ended, bad>>

\* The take is wiped. The device closes on the recorder's queue (Close), unless another take uses it.
Drop(S) == /\ st' = [t \in Takes |-> IF t \in S THEN "gone" ELSE st[t]]
           /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
           /\ held' = [t \in Takes |-> IF t \in S THEN 0 ELSE held[t]]
           /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]
           /\ open' = (open /\ (Mutant # "closeAlways" \/ S = {}))
           /\ UNCHANGED <<started, heard, got, stopping, ending, ended>>

\* A tap, Escape, sleep, hide, or the gesture decided on main.
Discard(t) == /\ st[t] = "pressed" \/ (Mutant = "lateDiscard" /\ st[t] = "claimed")
              /\ bad' = bad \union (IF st[t] = "pressed" THEN {} ELSE {"claimDiscarded"}) /\ Drop({t})

(* ---- main ---- *)
\* From a press, from a record without one, or over a speaker (nothing opens before the daemon connects).
Claim(t) == /\ st[t] \in {"pressed", "none"} /\ st' = [st EXCEPT ![t] = "claimed"]
            /\ \E early \in BOOLEAN:
                 /\ early \/ st[t] = "none"
                 /\ wants' = [wants EXCEPT ![t] = early]
            /\ left' = [left EXCEPT ![t] = Running]
            /\ UNCHANGED <<started, open, heard, held, got, stopping, ending, ended, bad>>

Stop(t) == /\ st[t] \in {"claimed", "fetched"} /\ wants[t] /\ ~stopping[t]
           /\ stopping' = [stopping EXCEPT ![t] = TRUE]
           /\ UNCHANGED <<st, wants, started, open, heard, held, got, left, ending, ended, bad>>

(* ---- the recorder's queue and the clock ---- *)
Open == /\ \E t \in Using: ~started[t]
        /\ open' = TRUE /\ started' = [t \in Takes |-> started[t] \/ wants[t]]
        /\ UNCHANGED <<st, wants, heard, held, got, left, stopping, ending, ended, bad>>

Hear == /\ open /\ \E t \in Using: started[t] /\ heard[t] < Sound
        /\ LET hears(t) == wants[t] /\ started[t] /\ heard[t] < Sound IN
             /\ heard' = [t \in Takes |-> IF hears(t) THEN heard[t] + 1 ELSE heard[t]]
             /\ held' = [t \in Takes |-> IF hears(t) THEN held[t] + 1 ELSE held[t]]
        /\ UNCHANGED <<st, wants, started, open, got, left, stopping, ending, ended, bad>>

TailEnds(t) == /\ stopping[t] /\ wants[t]
               /\ wants' = [wants EXCEPT ![t] = FALSE] /\ ending' = [ending EXCEPT ![t] = TRUE]
               /\ UNCHANGED <<st, started, open, heard, held, got, left, stopping, ended, bad>>

Close == /\ open /\ Using = {} /\ Mutant # "neverClose" /\ open' = FALSE
         /\ UNCHANGED <<st, wants, started, heard, held, got, left, stopping, ending, ended, bad>>

Announce(t) == /\ ending[t] /\ ~ended[t] /\ (~open \/ Using # {} \/ Mutant = "endFirst")
               /\ ended' = [ended EXCEPT ![t] = TRUE]
               /\ bad' = bad \union (IF open /\ Using = {} THEN {"endedOpen"} ELSE {})
               /\ UNCHANGED <<st, wants, started, open, heard, held, got, left, stopping, ending>>

\* The device goes away under every take that uses it.
Lose == /\ open /\ open' = FALSE
        /\ ending' = [t \in Takes |-> ending[t] \/ (wants[t] /\ started[t])]
        /\ wants' = [t \in Takes |-> wants[t] /\ ~started[t]]
        /\ UNCHANGED <<st, started, heard, held, got, left, stopping, ended, bad>>

Tick == /\ \E t \in Takes: left[t] > 0
        /\ left' = [t \in Takes |-> IF left[t] > 0 THEN left[t] - 1 ELSE left[t]]
        /\ UNCHANGED <<st, wants, started, open, heard, held, got, stopping, ending, ended, bad>>

Expire(t) == /\ st[t] \in Ownerless /\ left[t] = 0 /\ Drop({t}) /\ UNCHANGED bad

(* ---- the daemon ---- *)
Fetch(t) == /\ st[t] = "claimed" \/ (Mutant = "serveUnclaimed" /\ st[t] = "pressed")
            /\ st' = [st EXCEPT ![t] = "fetched"] /\ left' = [left EXCEPT ![t] = -1]
            /\ wants' = [wants EXCEPT ![t] = @ \/ (~started[t] /\ ~ending[t])]
            /\ bad' = bad \union (IF st[t] = "claimed" THEN {} ELSE {"leaked"})
            /\ UNCHANGED <<started, open, heard, held, got, stopping, ending, ended>>

Deliver(t) == /\ st[t] = "fetched" /\ held[t] > 0
              /\ got' = [got EXCEPT ![t] = @ + held[t]] /\ held' = [held EXCEPT ![t] = 0]
              /\ UNCHANGED <<st, wants, started, open, heard, left, stopping, ending, ended, bad>>

Finish(t) == /\ st[t] = "fetched"
             /\ (ended[t] /\ held[t] = 0) \/ (Mutant = "noByteWait" /\ ending[t])
             /\ st' = [st EXCEPT ![t] = "done"] /\ held' = [held EXCEPT ![t] = 0]
             /\ UNCHANGED <<wants, started, open, heard, got, left, stopping, ending, ended, bad>>

\* A restart or crash: every connection ends.
DaemonGone == /\ \E t \in Takes: st[t] = "fetched"
              /\ Drop({t \in Takes: st[t] = "fetched"}) /\ UNCHANGED bad

Recorder == Open \/ Close \/ \E t \in Takes: TailEnds(t) \/ Announce(t) \/ Expire(t)
Next == Recorder \/ Tick \/ Hear \/ Lose \/ DaemonGone
        \/ \E t \in Takes: Press(t) \/ Discard(t) \/ Claim(t) \/ Stop(t) \/ Fetch(t) \/ Deliver(t) \/ Finish(t)
Spec == /\ Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Open) /\ WF_vars(Close)
        /\ \A t \in Takes: WF_vars(TailEnds(t)) /\ WF_vars(Announce(t)) /\ WF_vars(Expire(t))

\* An open microphone always has an owner or a running limit; without a user it is about to close (ClosesUnused).
OwnedOrLimited == open => \/ Using = {}
                          \/ \E t \in Using: st[t] = "fetched" \/ (st[t] \in Ownerless /\ left[t] >= 0)
\* Every held byte reaches the take: a finished take has all the sound it was owed.
EveryByteArrives == \A t \in Takes: st[t] = "done" => got[t] = heard[t]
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
=============================================================================
