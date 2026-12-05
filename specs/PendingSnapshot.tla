---- MODULE PendingSnapshot ----
\* Permission, question and approval cards live in three places:
\*   1. the harness's resolver maps (a process may still need an answer),
\*   2. RunManager's per-run maps (what `hello` replays to reconnecting
\*      windows),
\*   3. each window's run view.
\* The turn can end while (1) still has a card, e.g. the user stops the run
\* while a permission card is up. The harness aborts its resolver and clears
\* its map; RunManager never sees `permission_resolved` in that path.
\*
\* SnapshotGuard is a model switch. FALSE is the code before the fix:
\* `pendingApprovals()/pendingQuestions()` walk every run map and `turn_end`
\* does not clear them. TRUE is the fix: ended runs are excluded and the maps
\* are cleared when the turn ends.
EXTENDS Naturals, TLC

CONSTANTS Requests, SnapshotGuard

VARIABLES runState, pending, harness, helloPayload, helloRunState

vars == <<runState, pending, harness, helloPayload, helloRunState>>

Init ==
    /\ runState = "none"
    /\ pending = {}
    /\ harness = {}
    /\ helloPayload = {}
    /\ helloRunState = "none"

StartRun ==
    /\ runState = "none"
    /\ runState' = "active"
    /\ pending' = {}
    /\ harness' = {}
    /\ UNCHANGED <<helloPayload, helloRunState>>

Request(k) ==
    /\ runState = "active"
    /\ k \in Requests
    /\ k \notin pending
    /\ pending' = pending \cup {k}
    /\ harness' = harness \cup {k}
    /\ UNCHANGED <<runState, helloPayload, helloRunState>>

\* The UI answers; the harness removes the card and emits a resolved event,
\* so RunManager removes its copy too.
Answer(k) ==
    /\ runState = "active"
    /\ k \in harness
    /\ harness' = harness \ {k}
    /\ pending' = pending \ {k}
    /\ UNCHANGED <<runState, helloPayload, helloRunState>>

\* Abort signal path: the resolver is removed and resolved with a deny, but
\* no resolved event reaches RunManager.
AbortSignal(k) ==
    /\ runState = "active"
    /\ k \in harness
    /\ harness' = harness \ {k}
    /\ pending' = pending
    /\ UNCHANGED <<runState, helloPayload, helloRunState>>

\* The stream ends and emits turn_end before its `finally` clears the maps.
TurnEnd ==
    /\ runState = "active"
    /\ runState' = "ended"
    /\ harness' = {}
    /\ pending' = IF SnapshotGuard THEN {} ELSE pending
    /\ UNCHANGED <<helloPayload, helloRunState>>

\* A reconnecting window gets the maps of every run still in `runs` (until the
\* 30s cleanup). This is the server snapshot, independent of the window's own
\* filtering.
Hello ==
    /\ helloRunState' = runState
    /\ helloPayload' = pending
    /\ UNCHANGED <<runState, pending, harness>>

Cleanup ==
    /\ runState = "ended"
    /\ runState' = "none"
    /\ pending' = {}
    /\ harness' = {}
    /\ UNCHANGED <<helloPayload, helloRunState>>

TypeOK ==
    /\ runState \in {"none", "active", "ended"}
    /\ pending \subseteq Requests
    /\ harness \subseteq Requests
    /\ helloPayload \subseteq Requests
    /\ helloRunState \in {"none", "active", "ended"}

\* A snapshot handed out for an ended run may not contain a card whose owner
\* is gone: the card cannot be answered and its text is stale.
EndedSnapshotIsEmpty ==
    (helloRunState = "ended") => (helloPayload = {})

\* Cards are only meaningful while a turn is live.
PendingOnlyWhileActive ==
    (pending = {}) \/ (runState = "active")

HarnessOnlyWhileActive ==
    (harness = {}) \/ (runState = "active")

Next ==
    \/ StartRun
    \/ \E k \in Requests : Request(k) \/ Answer(k) \/ AbortSignal(k)
    \/ TurnEnd \/ Hello \/ Cleanup

Spec == Init /\ [][Next]_vars

====
