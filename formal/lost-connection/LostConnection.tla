--------------------------- MODULE LostConnection ---------------------------
(* w283: he lets go of a take whose daemon the bar has lost sight of. The    *)
(* command connection can drop while the daemon goes on recording, and       *)
(* another daemon can take the commands over while the old one stays         *)
(* connected. Sound does not go over this connection (press-recorder).       *)
(* `rec[d][t]`: "no"; "asked", `record` was sent; "open"; "over".            *)
(* `conn[d]`: "none"; "owner" of the commands; "replaced", still connected.  *)
(* `snap[d]` is what daemon d last said it records (0: nothing) and the bar  *)
(* has not read; -1: nothing to read.                                        *)
(* The bar: `shown`, the take it believes is recorded; `pending`, asked for  *)
(* and not yet confirmed, perhaps while it shows an older one;               *)
(* `unseen`, lost with its daemon and not ended; `owed`, ended, and no       *)
(* daemon is known to have heard so; `told`, stopped on this connection.     *)
(* `local`: VoiceBar's own microphone belongs to this take.                  *)
EXTENDS Integers
CONSTANTS Daemons, Takes, MaxChanges, Mutant
VARIABLES rec, conn, snap, key, ended, local, shown, pending, unseen, owed, told, changes, swayed
vars == <<rec, conn, snap, key, ended, local, shown, pending, unseen, owed, told, changes, swayed>>
bar == <<shown, pending, unseen, owed, told>>

Init ==
  /\ rec = [d \in Daemons |-> [t \in Takes |-> "no"]]
  /\ conn = [d \in Daemons |-> "none"]
  /\ snap = [d \in Daemons |-> -1]
  /\ key = 0 /\ ended = {} /\ local = 0
  /\ shown = 0 /\ pending = 0 /\ unseen = {} /\ owed = {} /\ told = 0
  /\ changes = 0 /\ swayed = FALSE

Has(d, t) == rec[d][t] \in {"asked", "open"}
Records(d) == IF \E t \in Takes: rec[d][t] = "open" THEN CHOOSE t \in Takes: rec[d][t] = "open" ELSE 0

(* A stop by the take's own id reaches the daemon that was asked for it, if a connection to it is open. *)
Reached(t) == {d \in Daemons: conn[d] # "none" /\ Has(d, t)}
After(d, t) == IF Records(d) = t THEN 0 ELSE Records(d)
StopEffect(t) ==
  /\ rec' = [d \in Daemons |-> IF d \in Reached(t) THEN [rec[d] EXCEPT ![t] = "over"] ELSE rec[d]]
  /\ snap' = [d \in Daemons |-> IF d \in Reached(t) THEN After(d, t) ELSE snap[d]]

(* The bar forgets what it showed; what he has not ended stays reachable, what he has ended stays owed. *)
LoseSight ==
  /\ shown' = 0 /\ pending' = 0 /\ told' = 0
  /\ LET lost == IF Mutant = "forget" THEN {} ELSE {shown, pending} \ ({0} \cup owed)
     IN unseen' = unseen \cup (lost \ {told}) /\ owed' = owed \cup (lost \cap {told})

Connect(d) ==
  /\ conn[d] = "none" /\ changes < MaxChanges
  /\ changes' = changes + 1
  /\ conn' = [e \in Daemons |-> IF e = d THEN "owner" ELSE IF conn[e] = "owner" THEN "replaced" ELSE conn[e]]
  /\ snap' = [snap EXCEPT ![d] = Records(d)]
  /\ LoseSight
  /\ UNCHANGED <<rec, key, ended, local, swayed>>

Drop(d) ==
  /\ conn[d] # "none"
  /\ conn' = [conn EXCEPT ![d] = "none"]
  /\ snap' = [snap EXCEPT ![d] = -1]
  /\ IF conn[d] = "owner" THEN LoseSight ELSE UNCHANGED bar
  /\ UNCHANGED <<rec, key, ended, local, changes, swayed>>

Press(t) ==
  /\ key = 0 /\ shown = 0 /\ t \notin ended /\ \A s \in Takes: s < t => s \in ended
  /\ \E d \in Daemons: conn[d] = "owner" /\ rec' = [rec EXCEPT ![d][t] = "asked"]
  /\ key' = t /\ local' = t /\ shown' = t /\ pending' = t
  /\ UNCHANGED <<conn, snap, ended, unseen, owed, told, changes, swayed>>

(* A daemon may be slow, and may open its microphone when nobody is connected any more. *)
Open(d, t) ==
  /\ rec[d][t] = "asked" /\ Records(d) = 0
  /\ rec' = [rec EXCEPT ![d][t] = "open"]
  /\ snap' = [snap EXCEPT ![d] = IF conn[d] = "none" THEN -1 ELSE t]
  /\ UNCHANGED <<conn, key, ended, local, bar, changes, swayed>>

Release ==
  /\ key # 0 /\ key' = 0 /\ ended' = ended \cup {key}
  /\ LET t == key
         ends == shown = t \/ (Mutant # "forget" /\ (pending = t \/ t \in unseen))
     IN /\ local' = IF ends THEN 0 ELSE local
        /\ IF ends THEN StopEffect(t) ELSE UNCHANGED <<rec, snap>>
        /\ told' = IF shown = t \/ pending = t THEN t ELSE told
        /\ owed' = IF ends /\ shown # t THEN owed \cup {t} ELSE owed
        /\ unseen' = unseen \ {t}
  /\ UNCHANGED <<conn, shown, pending, changes, swayed>>

(* The bar reads what a daemon says it records. Only the owner's word counts. *)
Read(d) ==
  /\ snap[d] # -1 /\ conn[d] # "none"
  /\ LET t == snap[d]
         counts == conn[d] = "owner" \/ Mutant = "anyone"
         late == counts /\ t # 0 /\ t \in owed /\ told # t
     IN IF ~counts
        THEN /\ snap' = [snap EXCEPT ![d] = -1]
             /\ UNCHANGED <<rec, bar>>
        ELSE /\ shown' = IF t = 0 THEN pending ELSE t
             /\ pending' = IF t = pending THEN 0 ELSE pending
             /\ unseen' = unseen \ {t}
             /\ owed' = owed
             /\ told' = IF late THEN t ELSE IF t = 0 THEN 0 ELSE told
             /\ IF late
                THEN /\ rec' = [e \in Daemons |-> IF e \in Reached(t) THEN [rec[e] EXCEPT ![t] = "over"] ELSE rec[e]]
                     /\ snap' = [e \in Daemons |-> IF e \in Reached(t) THEN After(e, t) ELSE IF e = d THEN -1 ELSE snap[e]]
                ELSE /\ snap' = [snap EXCEPT ![d] = -1]
                     /\ UNCHANGED rec
  /\ swayed' = (swayed \/ (conn[d] # "owner" /\ shown' # shown)) \* A ghost: another one changed what the bar believes.
  /\ UNCHANGED <<conn, key, ended, local, changes>>

Next == \/ \E d \in Daemons: Connect(d) \/ Drop(d) \/ Read(d) \/ \E t \in Takes: Open(d, t)
        \/ \E t \in Takes: Press(t)
        \/ Release

(* A daemon that lives reads and speaks in the end, and connects again while it may. He may hold for ever. *)
Spec == Init /\ [][Next]_vars /\ \A d \in Daemons: WF_vars(Read(d)) /\ WF_vars(Connect(d))

(* BLOCKING 1: once he has let go, VoiceBar's microphone is not in that take, whatever happened to the connection. *)
ReleaseCloses == \A t \in ended: local # t
(* The take he holds can always be ended: the bar shows it or remembers it. *)
HeldIsReachable == key # 0 => key \in {shown, pending} \cup unseen
(* A take he has ended and a daemon still records is known to be owed, or the stop is only a moment away. *)
EndedIsOwed == \A d \in Daemons, t \in ended: Has(d, t) => t \in owed \cup {told}
(* BLOCKING 2: a daemon that was replaced does not change what the bar believes is recorded. *)
OnlyTheOwnerDecides == ~swayed
(* Whoever has the commands hears of it: a daemon does not stay connected as owner and record a take he has ended. *)
OwnerHears == \A d \in Daemons, t \in Takes:
  (t \in ended /\ rec[d][t] = "open" /\ conn[d] = "owner") ~> (rec[d][t] = "over" \/ conn[d] # "owner")
=============================================================================
