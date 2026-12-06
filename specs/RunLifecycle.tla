---- MODULE RunLifecycle ----
\* The session's run/queue/edit-gate state machine, reduced to one session.
\* Sources map to the real entry points:
\*   DirectStart    -> ws/hub.ts run
\*   InterjectNow   -> ws/hub.ts interject (mode "now", no live run)
\*   QueueNowStart  -> RunManager.queueSendNow (no live run)
\*   Dispatch       -> RunManager.dispatchNext after turn_end
\* SideGuard is a model switch: FALSE is the code before the fix (start paths
\* do not consult the side-question map), TRUE is the code after it.
EXTENDS Naturals, Sequences, TLC

CONSTANTS Items, SideGuard

VARIABLES run, queue, paused, gate, side, startedBy

vars == <<run, queue, paused, gate, side, startedBy>>

Init ==
    /\ run = "none"
    /\ queue = <<>>
    /\ paused = FALSE
    /\ gate = "none"
    /\ side = "idle"
    /\ startedBy = "none"

Queued == { queue[i] : i \in 1 .. Len(queue) }

Enqueue(i) ==
    /\ i \in Items
    /\ i \notin Queued
    /\ queue' = Append(queue, i)
    /\ UNCHANGED <<run, paused, gate, side, startedBy>>

Pause ==
    /\ queue # <<>>
    /\ ~paused
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, gate, side, startedBy>>

Resume ==
    /\ paused
    /\ paused' = FALSE
    /\ UNCHANGED <<run, queue, gate, side, startedBy>>

\* The shared precondition of every real start(): no live run and no edit gate
\* who is still confirming. The side-question check is the disputed edge.
CanStart ==
    /\ run = "none"
    /\ gate \in {"none", "done"}
    /\ (SideGuard => side = "idle")

DirectStart ==
    /\ CanStart
    /\ run' = "running"
    /\ startedBy' = "direct"
    /\ UNCHANGED <<queue, paused, gate, side>>

InterjectNow ==
    /\ CanStart
    /\ run' = "running"
    /\ startedBy' = "interject"
    /\ UNCHANGED <<queue, paused, gate, side>>

\* queueSendNow with an item id does not consult the paused flag and can start
\* any item; consuming the head is enough to expose the missing side check.
QueueNowStart ==
    /\ CanStart
    /\ queue # <<>>
    /\ queue' = Tail(queue)
    /\ run' = "running"
    /\ startedBy' = "queue-now"
    /\ UNCHANGED <<paused, gate, side>>

Dispatch ==
    /\ CanStart
    /\ ~paused
    /\ queue # <<>>
    /\ queue' = Tail(queue)
    /\ run' = "running"
    /\ startedBy' = "dispatch"
    /\ UNCHANGED <<paused, gate, side>>

RequestAction ==
    /\ run = "running"
    /\ run' = "waiting"
    /\ UNCHANGED <<queue, paused, gate, side, startedBy>>

AnswerAction ==
    /\ run = "waiting"
    /\ run' = "running"
    /\ UNCHANGED <<queue, paused, gate, side, startedBy>>

FinishTurn ==
    /\ run \in {"running", "waiting"}
    /\ run' = "none"
    /\ UNCHANGED <<queue, paused, gate, side, startedBy>>

AbortRun ==
    /\ run \in {"running", "waiting"}
    /\ run' = "none"
    /\ UNCHANGED <<queue, paused, gate, side, startedBy>>

BeginEditGate ==
    /\ run = "none"
    /\ gate = "none"
    /\ gate' = "awaiting"
    /\ UNCHANGED <<run, queue, paused, side, startedBy>>

EditExits ==
    /\ gate = "awaiting"
    /\ gate' = "verifying"
    /\ UNCHANGED <<run, queue, paused, side, startedBy>>

EditVerified ==
    /\ gate = "verifying"
    /\ gate' = "done"
    /\ UNCHANGED <<run, queue, paused, side, startedBy>>

ReleaseGate ==
    /\ gate = "done"
    /\ gate' = "none"
    /\ UNCHANGED <<run, queue, paused, side, startedBy>>

AskSide ==
    /\ side = "idle"
    /\ run = "none"
    /\ side' = "asking"
    /\ UNCHANGED <<run, queue, paused, gate, startedBy>>

SideDone ==
    /\ side = "asking"
    /\ side' = "idle"
    /\ UNCHANGED <<run, queue, paused, gate, startedBy>>

Next ==
    \/ \E i \in Items : Enqueue(i)
    \/ Pause \/ Resume
    \/ DirectStart \/ InterjectNow \/ QueueNowStart \/ Dispatch
    \/ RequestAction \/ AnswerAction \/ FinishTurn \/ AbortRun
    \/ BeginEditGate \/ EditExits \/ EditVerified \/ ReleaseGate
    \/ AskSide \/ SideDone

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ run \in {"none", "running", "waiting"}
    /\ paused \in BOOLEAN
    /\ gate \in {"none", "awaiting", "verifying", "done"}
    /\ side \in {"idle", "asking"}
    /\ startedBy \in {"none", "direct", "interject", "queue-now", "dispatch"}
    /\ queue \in Seq(Items)

\* A side question resumes the same session with a second Claude process.
\* It is safe only while no Hermit run owns that session.
SideExcludesRun ==
    (side = "asking") => (run = "none")

\* The edit gate exists to keep every other starter off the old branch.
NoRunDuringGate ==
    (gate \in {"awaiting", "verifying"}) => (run = "none")

====
