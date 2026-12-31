---------------------------- MODULE PressRecorder ----------------------------
(* w99: VoiceBar opens the microphone when the key goes down and holds the   *)
(* sound until the daemon fetches it. Main and the daemon may stall for ever  *)
(* or go away; only the recorder's own queues and the clock are fair.         *)
(* Take 1 is older than take 2. Sound is numbered in the order it was said.   *)
(*                                                                           *)
(* `st`, a take in VoiceBar: "pressed"; "claimed", a dictation the daemon has *)
(* not asked for; "fetched", it has; "done"; "kept", a file for the archive   *)
(* (in memory until Write); "gone", without sound. "noMic": VoiceBar could    *)
(* not open; "plain": so it offered nothing and the daemon records with sox.  *)
(* "refused": a third press.                                                  *)
(* `d`, the same take in the daemon: "asked", no header yet; "reading";       *)
(* "late", its take is over and VoiceBar still owes sound; "closed".          *)
(*                                                                           *)
(* Where sound is: `maybe` waits for a newer press to be decided, `held` is   *)
(* not sent, `wire` is sent, `got` the daemon's take, `mem` what came after   *)
(* it, `disk` a file for the archive, `arch` the archive. `hush` was said     *)
(* during a pause. Ghosts: `heard` is what a take was given and owes him,     *)
(* `lost` went with a process that died, `bad` names a broken rule.           *)
(* `begun`: the takes he ended while their microphone was already opening.    *)
(* `denied`: dictations whose microphone did not open, a ghost.               *)
(* `finals`: dictations whose end the recorder has told main, for good.       *)
(* Sound before the device has opened and the 200 ms after a Pause click are  *)
(* not modelled. The mutants are listed in README.md.                         *)
EXTENDS Naturals, Integers
CONSTANTS Takes, Sound, Limit, Mutant,
          Rare \* Which of "crash", "quit", "restart", "lose", "full", "refuse", "pause" and "alone" may happen.
ASSUME Takes \subseteq Nat \ {0}
VARIABLES st, wants, started, open, said, begun, denied, heard, hush, maybe, held, wire, got, mem, disk, arch, lost,
          left, due, stopping, ending, ended, paused, d, sox, recovery, bar, told, offer, slot, news, expired, finals, drain, quit, alone, bad
device == <<started, open, said, begun, denied>>
inBar == <<heard, hush, maybe, held>>
onTheWay == <<wire, got, mem, disk, arch, lost>>
clock == <<left, due>>
ends == <<stopping, ending, ended>>
daemon == <<d, sox, recovery>>
slots == <<slot, news, expired, finals, drain>>
shown == <<bar, told, offer, slots>>
life == <<quit, alone>>
vars == <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, shown, life, bad>>

Dictation(t) == st[t] \in {"claimed", "fetched"}
Using == {t \in Takes: wants[t]}
Hearing(t) == wants[t] /\ started[t]
Older(t) == {u \in Takes: u < t}
Running == IF Mutant = "noLimit" THEN -1 ELSE Limit
\* His key is down, or it is locked on.
Speaking(t) == st[t] = "claimed" /\ ~stopping[t] /\ ~ending[t]
\* The daemon's microphone is booked by another take until that one's connection has ended.
Free(t) == sox = 0 /\ \A u \in Takes \ {t}: d[u] \in {"none", "closed"}
\* A dictation that stands behind an older one. There is room for one.
Waiting(t) == st[t] = "claimed" /\ \E u \in Older(t): st[u] \in {"claimed", "plain"} \/ d[u] \in {"asked", "reading", "late"}
\* `slot`: the take the bar waits for, from a claim behind an older take until the daemon has opened it. While it is taken
\* the bar refuses the next press. `news`: takes whose limit has run out and main has not heard yet; `expired`, a ghost.
FreeOf(t) == slot' = IF slot = t THEN 0 ELSE slot
\* `drain`: the takes he has ended and the bar still waits for. Until an older one is out of it the next is not asked for.
Drained(t) == drain' = drain \ {t}
Behind(t) == drain \cap Older(t) # {}
\* The daemon records, or is about to, with its own recorder.
SoxTurn == Mutant # "besideSox" /\ (sox # 0 \/ \E t \in Takes: st[t] \in {"noMic", "plain"})
\* The device is closed for a take that no longer uses it.
ClosedForIt == ~open \/ Using # {}
\* The limit starts where these takes end, if nobody has asked for them.
LimitFor(S) == [t \in Takes |-> IF t \in S /\ st[t] = "claimed" /\ left[t] < 0 THEN Running ELSE left[t]]
None == [t \in Takes |-> {}]
No == [t \in Takes |-> FALSE]
All(f) == UNION {f[t]: t \in Takes}

Init == /\ st = [t \in Takes |-> "none"] /\ wants = No /\ started = No /\ open = FALSE /\ said = 0 /\ begun = {} /\ denied = {}
        /\ heard = None /\ hush = None /\ maybe = None /\ held = None
        /\ wire = None /\ got = None /\ mem = None /\ disk = None /\ arch = None /\ lost = {}
        /\ left = [t \in Takes |-> -1] /\ due = No /\ stopping = No /\ ending = No /\ ended = No /\ paused = No
        /\ d = [t \in Takes |-> "none"] /\ sox = 0
        /\ recovery = -1 \* The one recovery file: an earlier take's.
        /\ bar = 0 /\ told = {} /\ offer = [t \in Takes |-> 0] /\ quit = FALSE /\ bad = {}
        /\ alone = {} /\ slot = 0 /\ news = {} /\ expired = {} /\ finals = {} /\ drain = {}

(* ---- steps several actions share ---- *)
\* The takes in S are wiped. What an older take shared with such a press is the older one's again, unless another
\* undecided press may still get it.
Wipe(S, as) ==
  /\ st' = [t \in Takes |-> IF t \in S THEN as ELSE st[t]]
  /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
  /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]
  /\ LET others(t) == UNION {held[u] \union maybe[u]: u \in {v \in Takes \ S: t < v /\ st[v] = "pressed"}} IN
       /\ held' = [t \in Takes |-> IF t \in S THEN {} ELSE held[t] \union (maybe[t] \ others(t))]
       /\ maybe' = [t \in Takes |-> IF t \in S THEN {} ELSE maybe[t] \cap others(t)]
  \* A press was no dictation, so nothing is owed. A wiped dictation still is.
  /\ heard' = [t \in Takes |-> IF t \in S /\ st[t] = "pressed" THEN {} ELSE heard[t]]
  /\ open' = (open /\ (Mutant # "closeAlways" \/ S = {}))
  /\ UNCHANGED <<started, said, hush, onTheWay>> /\ begun' = begun \ S
\* What the recorder tells main about a dictation (`onEnded`). "nothing" and "kept" are its last word. "lost" is not: the
\* sound still waits for the daemon. After its last word it says nothing more.
Again(S) == IF S \cap finals # {} THEN {"toldAfterTheEnd"} ELSE {}
SaysLast(t) == bad' = bad \union Again({t}) /\ finals' = finals \union {t}
SaysLost(S) == bad' = bad \union Again(S) /\ UNCHANGED finals
\* He or the daemon ends a take whose microphone is not open yet. Is the opening still queued, it never opens. Has it
\* begun, it goes on, and TailEnds closes it. (With the device open already, the two moments are one: Open.)
LetGo(t) == IF wants[t] /\ ~started[t] /\ ~stopping[t]
            THEN \/ wants' = [wants EXCEPT ![t] = FALSE] /\ UNCHANGED begun
                 \/ ~open /\ UNCHANGED wants /\ begun' = begun \union {t}
            ELSE UNCHANGED <<wants, begun>>

\* The takes in S leave the daemon's reach in this one step; Write makes files of them.
Keep(S) == /\ st' = [t \in Takes |-> IF t \in S THEN "kept" ELSE st[t]]
           /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
           /\ ending' = [t \in Takes |-> t \in S \/ ending[t]]
           /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]

(* ---- the key thread ---- *)
\* Armed: no dictation waits already, and the daemon's own recorder does not run.
\* The device may already be open for the older take: then this one hears from here on.
Press(t) == /\ ~quit /\ st[t] = "none" /\ \A u \in Older(t): st[u] # "none"
            /\ slot = 0 /\ ~SoxTurn
            /\ st' = [st EXCEPT ![t] = "pressed"] /\ wants' = [wants EXCEPT ![t] = TRUE]
            /\ started' = [started EXCEPT ![t] = open] /\ left' = [left EXCEPT ![t] = Running]
            /\ UNCHANGED <<open, said, begun, denied, inBar, onTheWay, due, ends, paused, daemon, shown, life, bad>>

\* A third press while the second waits: he sees that it does not record.
Refuse(t) == /\ ~quit /\ st[t] = "none" /\ \A u \in Older(t): st[u] # "none"
             /\ slot # 0 /\ st' = [st EXCEPT ![t] = "refused"]
             /\ told' = IF Mutant = "silentThird" THEN told ELSE told \union {t}
             /\ wants' = [wants EXCEPT ![t] = (Mutant = "thirdRecords")]
             /\ UNCHANGED <<device, inBar, onTheWay, clock, ends, paused, daemon, bar, offer, slots, life, bad>>

\* A tap, Escape, sleep, hide, a replaced listener, or the gesture decided on main.
Discard(t) == /\ st[t] = "pressed" \/ (Mutant = "lateDiscard" /\ st[t] = "claimed")
              /\ bad' = bad \union (IF st[t] = "pressed" THEN {} ELSE {"claimDiscarded"})
              /\ Wipe({t}, "gone") /\ UNCHANGED <<denied, due, ends, paused, daemon, shown, life>>

(* ---- main ---- *)
\* From a press, from a record without one, or over a speaker or sox (nothing opens before the daemon connects).
\* With early sound, the older take ends where this one began. Main claims only the newest press it accepted and
\* throws older undecided ones away (`settle`); here that comes first.
Claim(t) == /\ ~quit /\ st[t] \in {"pressed", "none"} /\ \A u \in Older(t): st[u] \notin {"none", "pressed", "noMic"}
            /\ slot = 0
            /\ slot' = IF \E u \in Older(t): st[u] \in {"claimed", "plain"} \/ d[u] \in {"asked", "reading", "late"} THEN t ELSE 0
            /\ st' = [st EXCEPT ![t] = "claimed"] /\ bar' = t
            /\ \E early \in BOOLEAN:
                 LET over(u) == early /\ u \in Older(t)
                     ends1(u) == over(u) /\ Dictation(u) /\ wants[u] /\ Mutant # "comeBack" IN
                 /\ early \/ st[t] = "none"
                 /\ ~early \/ st[t] = "pressed" \/ ~SoxTurn
                 /\ started' = [started EXCEPT ![t] = IF st[t] = "none" THEN early /\ open ELSE @]
                 /\ wants' = [u \in Takes |-> IF u = t /\ st[t] = "none" THEN early ELSE wants[u] /\ ~ends1(u)]
                 /\ ending' = [u \in Takes |-> ending[u] \/ ends1(u)]
                 /\ maybe' = [u \in Takes |-> IF over(u) THEN {} ELSE maybe[u]]
                 /\ held' = [u \in Takes |-> IF over(u) /\ Mutant = "shareTail" THEN held[u] \union maybe[u] ELSE held[u]]
                 /\ heard' = [u \in Takes |-> IF over(u) /\ Mutant # "shareTail" THEN heard[u] \ maybe[u] ELSE heard[u]]
                 \* No limit while he speaks. It starts where the take ends, or now if its device is already gone.
                 /\ left' = [LimitFor({u \in Takes: ends1(u)}) EXCEPT
                              ![t] = IF ending[t] \/ Mutant = "limitFromStart" THEN Running ELSE -1]
            /\ UNCHANGED <<open, said, begun, denied, hush, onTheWay, due, stopping, ended, paused, daemon, told, offer, news, expired, finals, drain, life, bad>>

\* VoiceBar could not open: it offers nothing, and only then does the daemon use sox. Main hears of a press before the
\* next one is made.
ClaimPlain(t) == /\ ~quit /\ st[t] = "noMic" /\ \A u \in Takes: u > t => st[u] = "none"
                 /\ st' = [st EXCEPT ![t] = "plain"] /\ bar' = t
                 /\ UNCHANGED <<wants, device, inBar, onTheWay, clock, ends, paused, daemon, told, offer, slots, life, bad>>

\* His key goes up. If main is stalled, the key thread still starts the limit.
Stop(t) == /\ Dictation(t) \/ st[t] = "plain"
           /\ ~stopping[t] /\ stopping' = [stopping EXCEPT ![t] = TRUE]
           /\ left' = LimitFor({t}) /\ bar' = IF bar = t THEN 0 ELSE bar
           /\ drain' = drain \union {t} /\ LetGo(t)
           /\ UNCHANGED <<st, started, open, said, denied, inBar, onTheWay, due, ending, ended, paused, daemon, told, offer, slot, news, expired, finals, life, bad>>

Pause(t) == /\ "pause" \in Rare /\ Dictation(t) /\ Hearing(t) /\ ~stopping[t] /\ d[t] = "reading"
            /\ paused' = [paused EXCEPT ![t] = ~@]
            /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, daemon, shown, life, bad>>

\* Main learns that a microphone did not open from the recorder's word. For a take a daemon has asked for, its answer or
\* the bar's own limits on that daemon (`recordStartAckTimeout`, `acceptedTakeLimit`) do as well.
HeardOfIt(t) == st[t] # "gone" \/ t \in finals \/ d[t] # "none" \/ quit

\* A take ended by itself, and the bar says so.
Tell(t) == /\ bar = t /\ (ending[t] \/ st[t] \in {"kept", "gone", "done"}) /\ HeardOfIt(t)
           /\ Mutant # "silentEnd" /\ bar' = 0
           /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, told, offer, slots, life, bad>>

\* The daemon refused the take, or it was cancelled while it waited behind the older one. One that waits behind it is asked
\* for now, and stays on the bar.
NotFetched(t) == /\ st[t] = "claimed" /\ FreeOf(t)
                 /\ IF Mutant = "stuckDrain" THEN UNCHANGED drain ELSE Drained(t)
                 /\ bar' = IF Mutant = "refusalTakesTheBar" THEN 0 ELSE bar
                 /\ UNCHANGED <<due, stopping, ended, paused, daemon, told, offer, news, expired, finals, life, bad>>
                 /\ IF Mutant = "eraseUnfetched" THEN Wipe({t}, "gone") /\ UNCHANGED <<denied, ending>>
                    ELSE Keep({t}) /\ UNCHANGED <<device, inBar, onTheWay>>

\* Nobody will answer this `record` any more: an Ask opened its microphone first and the refusal is not heard, the daemon
\* accepted and ended without fetching, or a new daemon came before the old one was gone. That old one may still fetch.
\* Only a take that was sent can be left alone; one that waits its turn has not been asked for yet. If he has ended it,
\* `Expire` has it.
LeftAlone(t) == /\ "alone" \in Rare /\ st[t] = "claimed" /\ t \notin alone
                /\ ~Waiting(t) \/ Mutant = "cutWaiting"
                /\ alone' = alone \union {t}
                /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, shown, quit, bad>>

\* The one rule on main: a dictation nobody has fetched, that he has not ended and that no daemon is awaited for, closes
\* its microphone and is kept, and the bar says so. Whatever left it alone.
KeepAlone(t) == /\ Mutant # "askRace" /\ t \in alone /\ st[t] = "claimed" /\ ~stopping[t]
                /\ Keep({t}) /\ told' = told \union {t}
                /\ bar' = IF bar = t THEN 0 ELSE bar \* Nothing after this on the line: ELSE would take it in.
                /\ alone' = alone \ {t} /\ FreeOf(t)
                /\ bad' = bad \union (IF Waiting(t) THEN {"waitingCut"} ELSE {})
                /\ UNCHANGED <<device, inBar, onTheWay, due, stopping, ended, paused, daemon, offer, news, expired, finals, drain, quit>>

\* Main hears that a limit has run out: he is told, and nothing waits for that take any more.
HearExpired(t) == /\ t \in news /\ news' = news \ {t}
                  /\ told' = IF Mutant = "silentExpiry" THEN told ELSE told \union {t}
                  /\ bar' = IF bar = t THEN 0 ELSE bar
                  /\ IF Mutant = "stuckSlot" THEN UNCHANGED slot ELSE FreeOf(t)
                  /\ Drained(t)
                  /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, offer, expired, finals, life, bad>>

\* The bar waits for a take the recorder no longer has: its device did not open, or the daemon went away.
FreeSlot(t) == /\ slot = t /\ st[t] \in {"kept", "gone", "done"} /\ HeardOfIt(t) /\ t \notin news /\ Mutant # "stuckSlot" /\ slot' = 0
               /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, bar, told, offer, news, expired, finals, drain, life, bad>>

\* The daemon asks for a take whose device did not open, finds nothing and says so.
Answered(t) == /\ t \in drain /\ st[t] = "gone" /\ d[t] \in {"none", "closed"} /\ Drained(t)
               /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, bar, told, offer, slot, news, expired, finals, life, bad>>

Quit == /\ "quit" \in Rare /\ ~quit /\ quit' = TRUE /\ alone' = {} /\ drain' = {}
        /\ \A t \in Takes: st[t] # "pressed" \* Shutdown discards the presses first.
        /\ Keep({t \in Takes: Dictation(t)})
        /\ UNCHANGED <<device, inBar, onTheWay, due, stopping, ended, paused, daemon, bar, told, offer, slot, news, expired, finals, bad>>

\* VoiceBar is gone without a word. macOS closes its device. What was only in its memory is lost: a known limit.
Crash == /\ "crash" \in Rare /\ ~quit /\ quit' = TRUE /\ alone' = {} /\ drain' = {}
         /\ st' = [t \in Takes |-> IF st[t] \in {"pressed", "claimed", "fetched", "kept", "noMic"} THEN "gone" ELSE st[t]]
         /\ wants' = No /\ open' = FALSE /\ left' = [t \in Takes |-> -1] /\ bar' = 0
         /\ lost' = lost \union All(held) \union All(maybe) /\ held' = None /\ maybe' = None
         /\ UNCHANGED <<started, said, begun, denied, heard, hush, wire, got, mem, disk, arch, due, ends, paused, daemon, told, offer, slot, news, expired, finals, bad>>

(* ---- the recorder's queues and the clock ---- *)
\* A dictation that only now begins to hear (over a speaker) ends the older one too.
Open == /\ ~quit /\ \E t \in Using: ~started[t]
        \* A ghost: a take he had ended before its microphone began to open.
        /\ bad' = bad \union (IF \E t \in Using: ~started[t] /\ stopping[t] /\ t \notin begun THEN {"openedForNothing"} ELSE {})
        /\ LET over(u) == wants[u] /\ Dictation(u) /\ \E t \in Using: u < t /\ ~started[t] /\ Dictation(t) IN
             /\ wants' = [u \in Takes |-> wants[u] /\ ~over(u)]
             /\ ending' = [u \in Takes |-> ending[u] \/ over(u)]
             /\ left' = LimitFor({u \in Takes: over(u)})
        /\ open' = TRUE /\ started' = [t \in Takes |-> started[t] \/ wants[t]] /\ begun' = {}
        /\ UNCHANGED <<st, said, denied, inBar, onTheWay, due, stopping, ended, paused, daemon, shown, life>>

\* No permission, or the device refuses. There is no sound. A take that was offered already just fails. The recorder's
\* queue opens them in the order of their presses.
OpenFails(t) == /\ "refuse" \in Rare /\ ~open /\ wants[t] /\ ~started[t] /\ (\A u \in Older(t): ~wants[u]) /\ Wipe({t}, IF st[t] = "pressed" THEN "noMic" ELSE "gone")
                \* A dictation: the recorder says "nothing", also if he has let go and the bar shows it no more.
                /\ denied' = IF Dictation(t) THEN denied \union {t} ELSE denied
                /\ IF Dictation(t) /\ Mutant # "unsaidRefusal" THEN SaysLast(t) ELSE UNCHANGED <<finals, bad>>
                /\ UNCHANGED <<due, ends, paused, daemon, bar, told, offer, slot, news, expired, drain, life>>

\* The mutant, as the code was: a claim leaves a check on the recorder's queue. It found the refused take, already removed,
\* marked as ended, and reported it once more, as "lost". Not for one a daemon has asked for or he has ended.
ClaimLooksAgain(t) == /\ Mutant = "endToldTwice" /\ t \in denied /\ d[t] = "none" /\ ~stopping[t] /\ SaysLost({t})
                      /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, daemon, bar, told, offer, slot, news, expired, drain, life>>

\* One dictation hears, the newest; a press nobody has decided about hears too, and the older take waits for that.
Hear == /\ open /\ said < Sound /\ said' = said + 1
        /\ LET hears(t) == Hearing(t) /\ ~\E u \in Takes: t < u /\ Hearing(u) /\ Dictation(u)
               waits(t) == \E u \in Takes: t < u /\ Hearing(u) /\ st[u] = "pressed"
               add(f, t, yes) == IF hears(t) /\ yes THEN f[t] \union {said + 1} ELSE f[t] IN
             /\ heard' = [t \in Takes |-> add(heard, t, ~paused[t])]
             /\ hush' = [t \in Takes |-> add(hush, t, paused[t])]
             /\ held' = [t \in Takes |-> add(held, t, ~waits(t))]
             /\ maybe' = [t \in Takes |-> add(maybe, t, waits(t))]
        /\ UNCHANGED <<st, wants, started, open, begun, denied, onTheWay, clock, ends, paused, daemon, shown, life, bad>>

\* Only for a microphone that has opened. A take he ended before that has no tail.
TailEnds(t) == /\ stopping[t] /\ wants[t] /\ started[t]
               /\ wants' = [wants EXCEPT ![t] = FALSE] /\ ending' = [ending EXCEPT ![t] = TRUE]
               /\ UNCHANGED <<st, device, inBar, onTheWay, clock, stopping, ended, paused, daemon, shown, life, bad>>

\* The memory limit: the daemon has stopped reading. The take ends; what is held stays.
Full(t) == /\ "full" \in Rare /\ Dictation(t) /\ wants[t] /\ held[t] # {}
           /\ wants' = [wants EXCEPT ![t] = FALSE] /\ ending' = [ending EXCEPT ![t] = TRUE] /\ left' = LimitFor({t})
           /\ UNCHANGED <<st, device, inBar, onTheWay, due, stopping, ended, paused, daemon, shown, life, bad>>

Close == /\ open /\ Using = {} /\ Mutant # "neverClose" /\ open' = FALSE
         /\ UNCHANGED <<st, wants, started, said, begun, denied, inBar, onTheWay, clock, ends, paused, daemon, shown, life, bad>>

\* Closed for this take, and nothing of its sound is undecided any more.
Announce(t) == /\ ending[t] /\ ~ended[t] /\ maybe[t] = {} /\ st[t] \in {"claimed", "fetched", "kept"}
               /\ ClosedForIt \/ Mutant = "endFirst"
               /\ ended' = [ended EXCEPT ![t] = TRUE]
               /\ bad' = bad \union (IF ClosedForIt THEN {} ELSE {"endedOpen"})
               /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, stopping, ending, paused, daemon, shown, life>>

\* A write that fails changes nothing: the sound stays and is tried again. Paused speech stays out of the file.
Write(t) == /\ st[t] = "kept" /\ ended[t] /\ held[t] # {} /\ Mutant # "neverWritten"
            /\ disk' = [disk EXCEPT ![t] = @ \union (IF Mutant = "pausedInFile" THEN held[t] ELSE held[t] \ hush[t])]
            /\ held' = [held EXCEPT ![t] = {}]
            /\ UNCHANGED <<st, wants, device, heard, hush, maybe, wire, got, mem, arch, lost, clock, ends, paused, daemon, shown, life, bad>>

\* The device goes away under every take that uses it.
Lose == /\ "lose" \in Rare /\ open /\ open' = FALSE
        /\ ending' = [t \in Takes |-> ending[t] \/ Hearing(t)] /\ left' = LimitFor({t \in Takes: Hearing(t)})
        /\ wants' = [t \in Takes |-> wants[t] /\ ~started[t]]
        /\ SaysLost({t \in Takes: Hearing(t) /\ st[t] = "claimed" /\ ~stopping[t]})
        /\ UNCHANGED <<st, started, said, begun, denied, inBar, onTheWay, due, stopping, ended, paused, daemon, bar, told, offer, slot, news, expired, drain, life>>

Tick == /\ \E t \in Takes: left[t] > 0
        /\ left' = [t \in Takes |-> IF left[t] > 0 THEN left[t] - 1 ELSE left[t]]
        /\ UNCHANGED <<st, wants, device, inBar, onTheWay, due, ends, paused, daemon, shown, life, bad>>

\* Found ownerless and taken in one step, so a fetch comes before it or finds nothing.
Expire(t) == /\ Mutant # "splitExpiry" /\ st[t] \in {"pressed", "claimed"} /\ left[t] = 0
             /\ bad' = bad \union (IF Speaking(t) THEN {"cutWhileHeld"} ELSE {})
                             \union (IF st[t] = "claimed" THEN Again({t}) ELSE {})
             /\ finals' = IF st[t] = "claimed" THEN finals \union {t} ELSE finals
             /\ news' = IF st[t] = "claimed" THEN news \union {t} ELSE news
             /\ expired' = IF st[t] = "claimed" THEN expired \union {t} ELSE expired
             /\ alone' = alone \ {t}
             /\ UNCHANGED <<due, stopping, ended, paused, daemon, bar, told, offer, slot, drain, quit>>
             /\ IF st[t] = "pressed" THEN Wipe({t}, "gone") /\ UNCHANGED <<denied, ending>>
                ELSE Keep({t}) /\ UNCHANGED <<device, inBar, onTheWay>>

ExpiryChecks(t) == /\ Mutant = "splitExpiry" /\ st[t] \in {"pressed", "claimed"} /\ left[t] = 0 /\ ~due[t]
                   /\ due' = [due EXCEPT ![t] = TRUE]
                   /\ UNCHANGED <<st, wants, device, inBar, onTheWay, left, ends, paused, daemon, shown, life, bad>>
\* A fetch that came between the two is not seen.
ExpiryRemoves(t) == /\ due[t] /\ st[t] \in {"pressed", "claimed", "fetched"} /\ due' = [due EXCEPT ![t] = FALSE]
                    /\ UNCHANGED <<stopping, ended, paused, daemon, shown, life, bad>>
                    /\ IF st[t] = "claimed" THEN Keep({t}) /\ UNCHANGED <<device, inBar, onTheWay>>
                       ELSE Wipe({t}, "gone") /\ UNCHANGED <<denied, ending>>

Send(t) == /\ st[t] = "fetched" /\ held[t] # {}
           /\ wire' = [wire EXCEPT ![t] = @ \union held[t]] /\ held' = [held EXCEPT ![t] = {}]
           /\ UNCHANGED <<st, wants, device, heard, hush, maybe, got, mem, disk, arch, lost, clock, ends, paused, daemon, shown, life, bad>>

(* ---- the daemon ---- *)
\* It takes the starts in order, one at a time.
Connect(t) == /\ st[t] = "claimed" \/ (Mutant = "serveUnclaimed" /\ st[t] = "pressed")
              /\ Free(t) /\ ~Behind(t) /\ \A u \in Older(t): st[u] \notin {"claimed", "plain"}
              /\ st' = [st EXCEPT ![t] = "fetched"] /\ d' = [d EXCEPT ![t] = "asked"]
              /\ left' = [left EXCEPT ![t] = -1]
              \* The first to ask for the microphone, over a speaker. Not for a take that is over.
              /\ wants' = [wants EXCEPT ![t] = @ \/ (~started[t] /\ ~ending[t] /\ (~stopping[t] \/ Mutant = "opensForNothing"))]
              /\ bad' = bad \union (IF st[t] = "claimed" THEN {} ELSE {"leaked"})
              /\ UNCHANGED <<device, inBar, onTheWay, due, ends, paused, sox, recovery, shown, life>>

\* A take that was over before its microphone began to open: the connection ends without a header. No tail, no report. The
\* stop wakes the thread that waits to answer; without that (the mutant) it waits for ever.
AnswerNothing(t) == /\ Mutant # "noSignal" /\ st[t] = "fetched" /\ stopping[t] /\ ~started[t] /\ ~wants[t] /\ ~ending[t] /\ Wipe({t}, "gone")
                    /\ UNCHANGED <<denied, due, ends, paused, daemon, shown, life, bad>>

\* The device is open, so its format is known.
Header(t) == /\ d[t] = "asked" /\ started[t] /\ st[t] \in {"fetched", "kept"} /\ d' = [d EXCEPT ![t] = "reading"]
             /\ FreeOf(t)
             /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, sox, recovery, bar, told, offer, news, expired, finals, drain, life, bad>>

\* Eight seconds without a header, or a header still on its way: the start fails and says why. VoiceBar is told to
\* stop. Its microphone may be open, so nothing else starts before the connection ends, and what comes is kept.
HeaderLimit(t) == /\ d[t] = "asked" /\ d' = [d EXCEPT ![t] = "late"]
                  /\ stopping' = [stopping EXCEPT ![t] = TRUE] /\ bar' = IF bar = t THEN 0 ELSE bar
                  /\ FreeOf(t) /\ LetGo(t)
                  /\ told' = IF Mutant = "silentFailure" THEN told ELSE told \union {t}
                  \* A recovery file is offered only if this take wrote it.
                  /\ offer' = [offer EXCEPT ![t] = IF recovery = t \/ Mutant = "anyRecovery" THEN recovery ELSE 0]
                  /\ UNCHANGED <<st, started, open, said, denied, inBar, onTheWay, clock, ending, ended, paused, sox, recovery, news, expired, finals, drain, life, bad>>

\* Both cut the paused speech.
Receive(t) == /\ wire[t] # {} /\ d[t] \in {"reading", "late"} /\ wire' = [wire EXCEPT ![t] = {}]
              /\ got' = [got EXCEPT ![t] = IF d[t] = "reading" THEN @ \union (wire[t] \ hush[t]) ELSE @]
              /\ mem' = [mem EXCEPT ![t] = IF d[t] = "late" THEN @ \union (wire[t] \ hush[t]) ELSE @]
              /\ UNCHANGED <<st, wants, device, inBar, disk, arch, lost, clock, ends, paused, daemon, shown, life, bad>>

\* Nothing more can come: VoiceBar said so, or its end of the connection is closed, which follows its microphone.
Over(t) == wire[t] = {} /\ \/ st[t] = "fetched" /\ ended[t] /\ held[t] = {}
                           \/ st[t] \in {"kept", "gone"} /\ ClosedForIt

\* The take ends with everything, and is archived. Without a header the start has failed; no sox.
End(t) == /\ d[t] \in {"asked", "reading"} /\ Over(t) /\ d' = [d EXCEPT ![t] = "closed"]
          /\ arch' = [arch EXCEPT ![t] = @ \union got[t]] /\ got' = [got EXCEPT ![t] = {}]
          /\ recovery' = IF got[t] # {} THEN t ELSE recovery
          /\ told' = IF d[t] = "asked" /\ Mutant # "silentFailure" THEN told \union {t} ELSE told
          /\ st' = [st EXCEPT ![t] = IF @ = "fetched" THEN "done" ELSE @]
          /\ FreeOf(t) /\ Drained(t)
          /\ UNCHANGED <<wants, device, inBar, wire, mem, disk, lost, clock, ends, paused, sox, bar, offer, news, expired, finals, life, bad>>

\* Five seconds of silence on the line after Stop: the take goes on without the rest, which becomes its own recording.
StopLimit(t) == /\ d[t] = "reading" /\ stopping[t] /\ ~Over(t) /\ d' = [d EXCEPT ![t] = "late"]
                /\ arch' = [arch EXCEPT ![t] = @ \union got[t]] /\ got' = [got EXCEPT ![t] = {}]
                /\ recovery' = IF got[t] # {} THEN t ELSE recovery
                /\ IF Mutant = "cutAfterStop" \* VoiceBar is told to forget it.
                   THEN /\ st' = [st EXCEPT ![t] = "gone"] /\ wants' = [wants EXCEPT ![t] = FALSE]
                        /\ held' = [held EXCEPT ![t] = {}] /\ maybe' = [maybe EXCEPT ![t] = {}]
                   ELSE UNCHANGED <<st, wants, held, maybe>>
                /\ UNCHANGED <<device, heard, hush, wire, mem, disk, lost, clock, ends, paused, sox, shown, life, bad>>

\* What came late is a file before anything else.
LateEnd(t) == /\ d[t] = "late" /\ Over(t) /\ d' = [d EXCEPT ![t] = "closed"]
              /\ st' = [st EXCEPT ![t] = IF @ = "fetched" THEN "done" ELSE @]
              /\ mem' = [mem EXCEPT ![t] = {}] /\ Drained(t)
              /\ disk' = IF Mutant = "lateWithoutFile" THEN disk ELSE [disk EXCEPT ![t] = @ \union mem[t]]
              /\ UNCHANGED <<wants, device, inBar, wire, got, arch, lost, clock, ends, paused, sox, recovery, bar, told, offer, slot, news, expired, finals, life, bad>>

\* At once, and at every daemon start. A failed archive write leaves the file where it is.
Import(t) == /\ disk[t] # {} /\ Mutant # "neverImported" /\ disk' = [disk EXCEPT ![t] = {}]
             /\ \/ arch' = [arch EXCEPT ![t] = @ \union disk[t]]
                \/ Mutant = "dropOnFailure" /\ arch' = arch
             /\ UNCHANGED <<st, wants, device, inBar, wire, got, mem, lost, clock, ends, paused, daemon, shown, life, bad>>

\* Only for a take VoiceBar never offered. The mutant also uses it when an offered one does not come.
\* Assumed: a daemon needs longer to restart than VoiceBar's own queue needs to close a microphone it no longer uses.
Closing == open /\ Using = {} /\ \E u \in Takes: st[u] = "kept"
SoxStarts(t) == /\ \/ /\ st[t] = "plain" /\ ~stopping[t] /\ Free(t) /\ ~Behind(t) /\ ~Closing
                      /\ \A u \in Older(t): st[u] \notin {"claimed", "fetched"}
                   \/ Mutant = "soxFallback" /\ sox = 0 /\ d[t] = "asked" /\ (Over(t) \/ ~started[t])
                /\ sox' = t
                /\ UNCHANGED <<st, wants, device, inBar, onTheWay, clock, ends, paused, d, recovery, shown, life, bad>>

SoxEnds(t) == /\ st[t] = "plain" /\ sox \in {0, t} /\ stopping[t]
              /\ sox' = 0 /\ st' = [st EXCEPT ![t] = "done"] /\ Drained(t)
              /\ UNCHANGED <<wants, device, inBar, onTheWay, clock, ends, paused, d, recovery, bar, told, offer, slot, news, expired, finals, life, bad>>

\* A restart or crash: every connection ends. What was not sent is kept, also what still waited to be asked for. What the
\* daemon had only in its memory or on the line is lost, as with sox.
DaemonGone == /\ "restart" \in Rare /\ \E t \in Takes: st[t] = "claimed" \/ d[t] \in {"asked", "reading", "late"} \/ sox = t
              /\ LET S == {t \in Takes: Dictation(t)} IN
                   /\ st' = [t \in Takes |-> IF t \in S THEN "kept" ELSE IF st[t] = "plain" THEN "done" ELSE st[t]]
                   /\ wants' = [t \in Takes |-> t \notin S /\ wants[t]]
                   /\ ending' = [t \in Takes |-> t \in S \/ ending[t]]
                   /\ left' = [t \in Takes |-> IF t \in S THEN -1 ELSE left[t]]
              /\ d' = [t \in Takes |-> IF d[t] = "none" THEN "none" ELSE "closed"] /\ sox' = 0 /\ bar' = 0 /\ drain' = {}
              /\ lost' = lost \union All(wire) \union All(got) \union All(mem)
              /\ wire' = None /\ got' = None /\ mem' = None
              /\ UNCHANGED <<device, inBar, disk, arch, due, stopping, ended, paused, recovery, told, offer, slot, news, expired, finals, life, bad>>

Recorder == Open \/ Close \/ \E t \in Takes: \/ TailEnds(t) \/ Announce(t) \/ Expire(t) \/ Write(t) \/ Send(t)
                                             \/ OpenFails(t) \/ AnswerNothing(t) \/ ClaimLooksAgain(t) \/ Full(t) \/ ExpiryChecks(t) \/ ExpiryRemoves(t)
Daemon == DaemonGone \/ \E t \in Takes: \/ Connect(t) \/ Header(t) \/ HeaderLimit(t) \/ Receive(t) \/ End(t)
                                        \/ StopLimit(t) \/ LateEnd(t) \/ Import(t) \/ SoxStarts(t) \/ SoxEnds(t)
Next == Recorder \/ Daemon \/ Tick \/ Hear \/ Lose \/ Quit \/ Crash
        \/ \E t \in Takes: \/ Press(t) \/ Refuse(t) \/ Discard(t) \/ Claim(t) \/ ClaimPlain(t) \/ Stop(t)
                           \/ Pause(t) \/ Tell(t) \/ NotFetched(t) \/ LeftAlone(t) \/ KeepAlone(t)
                           \/ HearExpired(t) \/ FreeSlot(t) \/ Answered(t)
\* Main (Tell, KeepAlone, HearExpired, FreeSlot, Answered) and the archive (Import) are fair only for the rules that need them.
Spec == /\ Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Open) /\ WF_vars(Close)
        /\ \A t \in Takes: /\ WF_vars(TailEnds(t)) /\ WF_vars(Announce(t)) /\ WF_vars(Expire(t)) /\ WF_vars(Write(t))
                           /\ WF_vars(AnswerNothing(t))
                           /\ WF_vars(Tell(t)) /\ WF_vars(Import(t)) /\ WF_vars(KeepAlone(t))
                           /\ WF_vars(HearExpired(t)) /\ WF_vars(FreeSlot(t)) /\ WF_vars(Answered(t))

Places(t) == held[t] \union wire[t] \union got[t] \union mem[t] \union disk[t] \union arch[t]
\* Every sound a dictation was given is in the archive, on its way there, or went with a process that died.
EveryWordKept == \A t \in Takes: st[t] # "pressed" =>
                   heard[t] \subseteq lost \union UNION {Places(u) \union maybe[u]: u \in Takes}
TwoTakesShareNothing == \A t, u \in Takes: (t < u /\ st[t] # "pressed" /\ st[u] # "pressed") => Places(t) \cap Places(u) = {}
\* A take is one stretch of time, but for his pauses.
NoHole == \A t \in Takes: \A a, b \in heard[t]: a..b \subseteq heard[t] \union hush[t]
PausedNeverReachesTheDisk == \A t \in Takes: (disk[t] \union arch[t]) \cap hush[t] = {}
\* One microphone, whatever takes it is open for.
OneMicrophone == ~(open /\ sox # 0)
\* A take is never cut by the clock while his key is down.
HeldIsNeverCut == "cutWhileHeld" \notin bad
\* An open microphone always has an owner (his key, or the daemon) or a running limit; without a user it is about to
\* close (ClosesUnused).
OwnedOrLimited == open => Using = {} \/ \E t \in Using: st[t] = "fetched" \/ Speaking(t) \/ left[t] >= 0
\* A press that does not record, a start that failed and a dictation no daemon came for are seen; the first records nothing.
NothingFailsSilently == \A t \in Takes: /\ st[t] = "refused" => (t \in told /\ ~wants[t] /\ heard[t] = {})
                                        /\ (d[t] = "late" /\ ~started[t]) => t \in told
                                        /\ t \in expired => t \in told \union news
\* No microphone opens for a take that was over before its opening began.
NeverOpensForNothing == "openedForNothing" \notin bad
\* A dictation whose microphone did not open, or that no daemon came for, is told as over: once, and nothing after it.
EndIsToldOnce == denied \union expired \subseteq finals /\ "toldAfterTheEnd" \notin bad
RecoveryIsItsOwn == \A t \in Takes: offer[t] \in {0, t}
\* The daemon books the microphone free on this word, so it comes after the close.
EndMeansClosed == "endedOpen" \notin bad
\* A take that hears is never cut by another one's end.
NeverCutByAnother == \A t \in Using: started[t] => open
ClaimedIsNeverDiscarded == "claimDiscarded" \notin bad
\* Nothing leaves VoiceBar before the press is a dictation.
OnlyDictationsLeave == "leaked" \notin bad
\* Nothing cuts a take that waits its turn behind another one.
WaitingIsNeverCut == "waitingCut" \notin bad
\* The dictation he speaks is the one on the bar, so its release is heard, whatever happens to an older one.
HisTakeIsShown == \A t \in Takes: (/\ Dictation(t) /\ ~stopping[t] /\ ~ending[t]
                                   /\ \A u \in Takes: u > t => st[u] \in {"none", "pressed", "noMic", "refused"}) => bar = t
\* A take nobody will fetch does not go on, though his key is down or it is locked on.
NobodyElseEnds == \A t \in Takes: (t \in alone /\ Speaking(t)) ~> (~wants[t] \/ st[t] = "fetched")
\* With main and the daemon stalled for good, the microphone still closes once his key is up.
Ownerless(t) == st[t] = "pressed" \/ (st[t] = "claimed" /\ ~Speaking(t))
OwnerlessEnds == \A t \in Takes: Ownerless(t) ~> ~Ownerless(t)
ClosesUnused == (open /\ Using = {}) ~> (~open \/ Using # {})
KeptIsWritten == \A t \in Takes: (st[t] = "kept" /\ held[t] # {}) ~> (held[t] = {})
\* A take that ended by itself is not shown as recording for long.
TheBarStopsToo == \A t \in Takes: (bar = t /\ (ending[t] \/ st[t] \in {"kept", "gone", "done"})) ~> (bar # t)
\* Main hears of every limit that ran out, and a take that is over never blocks the next press for good.
ExpiredIsTold == \A t \in Takes: (t \in expired) ~> (t \in told)
TheSlotIsFreed == \A t \in Takes: (slot = t /\ st[t] \in {"kept", "gone", "done"}) ~> (slot # t)
\* The bar does not wait for a take that is over, so the next one is asked for.
TheDrainEnds == \A t \in Takes: (t \in drain /\ st[t] \in {"kept", "gone", "done"} /\ d[t] \in {"none", "closed"}) ~> (t \notin drain)
\* A daemon that has asked for a take is never left waiting: the microphone opens, or it hears that nothing comes.
ReaderIsAnswered == \A t \in Takes: (st[t] = "fetched" /\ ~started[t]) ~> (st[t] # "fetched" \/ started[t] \/ ended[t])
FilesReachTheArchive == \A t \in Takes: (disk[t] # {}) ~> (disk[t] = {})
=============================================================================
