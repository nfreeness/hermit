---- MODULE CodexConnection ----
\* One Codex execution connection: the stdio child, its transport and the
\* registry entry that hands it out. The transport and the process are
\* separate: a transport can die while the child is still alive, and the
\* registry keeps the connection until the real exit (so the next session
\* cannot inherit a writer lock the child still holds).
\*
\* WaitForExit is a model switch. FALSE is `ensure()` before the fix: it starts
\* a new child from `closed` even when the previous child has not exited.
\* TRUE is `ensure()` after the fix: a rebuild waits for the previous real
\* exit.
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Procs, WaitForExit

VARIABLES state, procs

vars == <<state, procs>>

Init ==
    /\ state = "idle"
    /\ procs = {}

\* Spawn and handshake. Concurrent callers share one `starting` attempt; the
\* model only needs the one process it creates.
Ensure ==
    /\ state \in {"idle", "closed"}
    /\ (WaitForExit => (state = "idle" \/ procs = {}))
    /\ \E p \in Procs : p \notin procs /\ procs' = procs \cup {p}
    /\ state' = "starting"

StartOk ==
    /\ state = "starting"
    /\ state' = "ready"
    /\ UNCHANGED procs

\* initialize failed: the code settles and disposes at once, but the child may
\* still be shutting down. The next ensure must not overlap it.
StartFail ==
    /\ state = "starting"
    /\ state' = "closed"
    /\ UNCHANGED procs

\* stdio closed, child not yet exited. Subscribers settle now; disposal and the
\* registry removal wait for the process.
TransportLost ==
    /\ state = "ready"
    /\ state' = "closed"
    /\ UNCHANGED procs

\* Intentional close (idle timer, shutdown, interrupt, binary restart), then
\* the transport loss it triggers.
Close ==
    /\ state = "ready"
    /\ state' = "closing"
    /\ UNCHANGED procs

\* The child is really gone. A closed connection with no child becomes idle,
\* so the same owner can start again; a ready connection that loses its child
\* is a crash.
ProcessExit ==
    /\ \E p \in procs :
        /\ procs' = procs \ {p}
        /\ state' = IF procs' = {} /\ state \in {"closed", "closing"}
                     THEN "idle"
                     ELSE IF state \in {"ready", "starting"}
                       THEN "closed"
                       ELSE state

TypeOK ==
    /\ state \in {"idle", "starting", "ready", "closing", "closed"}
    /\ procs \subseteq Procs

\* The single invariant the whole resident-connection design rests on: one
\* app-server child per session/thread at any moment.
AtMostOneProcess ==
    Cardinality(procs) <= 1

\* An idle owner has no child; a starting owner has exactly one.
StateProcessShape ==
    /\ (state = "idle") => procs = {}
    /\ (state = "starting") => Cardinality(procs) = 1

Next ==
    \/ Ensure
    \/ StartOk \/ StartFail
    \/ TransportLost \/ Close
    \/ ProcessExit

Spec == Init /\ [][Next]_vars

====
