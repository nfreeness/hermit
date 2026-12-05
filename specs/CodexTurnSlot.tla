---- MODULE CodexTurnSlot ----
\* One thread's single turn slot. The runtime does not refuse a second
\* `turn/start`: it merges the new input into the running turn. Hermit has to
\* keep the slot claimed until the runtime confirms the turn is gone.
\*
\* Guard is a model switch. FALSE is `hardAbort()` before the fix: it sends
\* `turn/interrupt` fire-and-forget, releases `activeTurns` immediately and
\* emits `turn_end`, so the next run can start while the old runtime turn is
\* still alive. TRUE is the fix: an active runtime turn keeps the slot until
\* its completion arrives or the connection is rebuilt.
EXTENDS Naturals, TLC

CONSTANTS Guard

VARIABLES run, turn, slot, merged

vars == <<run, turn, slot, merged>>

Init ==
    /\ run = "none"
    /\ turn = "none"
    /\ slot = FALSE
    /\ merged = FALSE

\* A run claims the thread's slot and issues turn/start. If a runtime turn is
\* still open, the runtime merges this input into it.
StartRun ==
    /\ run = "none"
    /\ ~slot
    /\ run' = "active"
    /\ slot' = TRUE
    /\ turn' = IF turn = "none" THEN "active" ELSE turn
    /\ merged' = merged \/ (turn = "active")

\* turn/completed (normal or after interrupt): the runtime turn is gone and
\* the slot can be released.
RuntimeCompletes ==
    /\ turn = "active"
    /\ turn' = "none"
    /\ slot' = FALSE
    /\ run' = "none"
    /\ UNCHANGED merged

\* Hard abort with a runtime turn in flight. The interrupt request is sent,
\* but its answer is not awaited.
HardAbort ==
    /\ run = "active"
    /\ turn = "active"
    /\ run' = "none"
    /\ turn' = turn
    /\ slot' = IF Guard THEN slot ELSE FALSE
    /\ UNCHANGED merged

\* Hard abort before turn/start: nothing can be merged, release at once.
HardAbortNoTurn ==
    /\ run = "active"
    /\ turn = "none"
    /\ run' = "none"
    /\ slot' = FALSE
    /\ UNCHANGED <<turn, merged>>

\* The last resort when the runtime never confirms: closing the connection
\* destroys the runtime turn, so releasing the slot is now sound.
CloseConnection ==
    /\ turn = "active"
    /\ turn' = "none"
    /\ slot' = FALSE
    /\ run' = "none"
    /\ UNCHANGED merged

\* An error after turn/start was sent (for example a timeout): the runtime
\* may or may not have started the turn. The buggy code just ended the run and
\* released the slot; the fix rebuilds the connection first.
StartFailsUnconfirmed ==
    /\ run = "active"
    /\ turn = "active"
    /\ run' = "none"
    /\ slot' = FALSE
    /\ turn' = IF Guard THEN "none" ELSE turn
    /\ UNCHANGED merged

TypeOK ==
    /\ run \in {"none", "active"}
    /\ turn \in {"none", "active"}
    /\ slot \in BOOLEAN
    /\ merged \in BOOLEAN

\* A live runtime turn always has its Hermit slot claimed. Without this, the
\* next run's turn/start is silently merged into the old turn.
NoOrphanTurn ==
    (turn = "active") => slot

NoMergedStart ==
    merged = FALSE

Next ==
    \/ StartRun
    \/ RuntimeCompletes
    \/ HardAbort \/ HardAbortNoTurn
    \/ CloseConnection
    \/ StartFailsUnconfirmed

Spec == Init /\ [][Next]_vars

====
