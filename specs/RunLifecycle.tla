---- MODULE RunLifecycle ----
\* The session's run/queue/edit-gate state machine, reduced to one session.
\* Sources map to the real entry points:
\*   DirectStart    -> ws/hub.ts run
\*   InterjectNow   -> ws/hub.ts interject (mode "now", no live run)
\*   QueueNowStart  -> RunManager.queueSendNow (no live run)
\*   Dispatch       -> RunManager.dispatchNext after turn_end
\* SideGuard is a model switch: FALSE is the code before the fix (start paths
\* do not consult the side-question map), TRUE is the code after it.
\* Control is the unified occupancy guard (held/unknown blocks writes and
\* starts); a control appearing pauses the queue, and clearing it never
\* auto-resumes the queue.
EXTENDS Naturals, Sequences, TLC

CONSTANTS Items, SideGuard

VARIABLES run, queue, paused, gate, side, control, startedBy

vars == <<run, queue, paused, gate, side, control, startedBy>>

Init ==
    /\ run = "none"
    /\ queue = <<>>
    /\ paused = FALSE
    /\ gate = "none"
    /\ side = "idle"
    /\ control = "clear"
    /\ startedBy = "none"

Queued == { queue[i] : i \in 1 .. Len(queue) }

Enqueue(i) ==
    /\ i \in Items
    /\ i \notin Queued
    /\ queue' = Append(queue, i)
    /\ UNCHANGED <<run, paused, gate, side, control, startedBy>>

Pause ==
    /\ queue # <<>>
    /\ ~paused
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, gate, side, control, startedBy>>

Resume ==
    /\ paused
    /\ control = "clear"
    /\ paused' = FALSE
    /\ UNCHANGED <<run, queue, gate, side, control, startedBy>>

\* Occupancy control appears while no local run owns the session; the queue
\* is paused and broadcast, but the control does not kill queued items.
ControlAppearsHeld ==
    /\ control = "clear"
    /\ run = "none"
    /\ control' = "held"
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, gate, side, startedBy>>

ControlAppearsUnknown ==
    /\ control = "clear"
    /\ run = "none"
    /\ control' = "unknown"
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, gate, side, startedBy>>

ControlResolvesUnknown ==
    /\ control = "held"
    /\ control' = "unknown"
    /\ UNCHANGED <<run, queue, paused, gate, side, startedBy>>

\* Clearing a control leaves paused untouched: no automatic resume/flush.
ControlClears ==
    /\ control \in {"held", "unknown"}
    /\ control' = "clear"
    /\ UNCHANGED <<run, queue, paused, gate, side, startedBy>>

ControlResolvesHeld ==
    /\ control = "unknown"
    /\ control' = "held"
    /\ UNCHANGED <<run, queue, paused, gate, side, startedBy>>

\* The shared precondition of every real start(): no live run, no edit gate
\* still confirming, no occupancy control, and no side question (for the fixed
\* SideGuard). The side-question check is the disputed edge in the buggy run.
CanStart ==
    /\ run = "none"
    /\ gate \in {"none", "done"}
    /\ control = "clear"
    /\ (SideGuard => side = "idle")

DirectStart ==
    /\ CanStart
    /\ run' = "running"
    /\ startedBy' = "direct"
    /\ UNCHANGED <<queue, paused, gate, side, control>>

InterjectNow ==
    /\ CanStart
    /\ run' = "running"
    /\ startedBy' = "interject"
    /\ UNCHANGED <<queue, paused, gate, side, control>>

\* queueSendNow with an item id does not consult the paused flag, but it does
\* require the unified write guard (control = clear) and unpauses on success.
QueueNowStart ==
    /\ CanStart
    /\ queue # <<>>
    /\ queue' = Tail(queue)
    /\ run' = "running"
    /\ paused' = FALSE
    /\ startedBy' = "queue-now"
    /\ UNCHANGED <<gate, side, control>>

Dispatch ==
    /\ CanStart
    /\ ~paused
    /\ queue # <<>>
    /\ queue' = Tail(queue)
    /\ run' = "running"
    /\ startedBy' = "dispatch"
    /\ UNCHANGED <<paused, gate, side, control>>

RequestAction ==
    /\ run = "running"
    /\ run' = "waiting"
    /\ UNCHANGED <<queue, paused, gate, side, control, startedBy>>

AnswerAction ==
    /\ run = "waiting"
    /\ run' = "running"
    /\ UNCHANGED <<queue, paused, gate, side, control, startedBy>>

FinishTurn ==
    /\ run \in {"running", "waiting"}
    /\ run' = "none"
    /\ UNCHANGED <<queue, paused, gate, side, control, startedBy>>

AbortRun ==
    /\ run \in {"running", "waiting"}
    /\ run' = "none"
    /\ UNCHANGED <<queue, paused, gate, side, control, startedBy>>

BeginEditGate ==
    /\ run = "none"
    /\ gate = "none"
    /\ gate' = "awaiting"
    /\ UNCHANGED <<run, queue, paused, side, control, startedBy>>

EditExits ==
    /\ gate = "awaiting"
    /\ gate' = "verifying"
    /\ UNCHANGED <<run, queue, paused, side, control, startedBy>>

EditVerified ==
    /\ gate = "verifying"
    /\ gate' = "done"
    /\ UNCHANGED <<run, queue, paused, side, control, startedBy>>

ReleaseGate ==
    /\ gate = "done"
    /\ gate' = "none"
    /\ UNCHANGED <<run, queue, paused, side, control, startedBy>>

AskSide ==
    /\ side = "idle"
    /\ run = "none"
    /\ control = "clear"
    /\ side' = "asking"
    /\ UNCHANGED <<run, queue, paused, gate, control, startedBy>>

SideDone ==
    /\ side = "asking"
    /\ side' = "idle"
    /\ UNCHANGED <<run, queue, paused, gate, control, startedBy>>

Next ==
    \/ \E i \in Items : Enqueue(i)
    \/ Pause \/ Resume
    \/ ControlAppearsHeld \/ ControlAppearsUnknown \/ ControlResolvesUnknown \/ ControlClears \/ ControlResolvesHeld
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
    /\ control \in {"clear", "held", "unknown"}
    /\ startedBy \in {"none", "direct", "interject", "queue-now", "dispatch"}
    /\ queue \in Seq(Items)

\* A side question resumes the same session with a second Claude process.
\* It is safe only while no Hermit run owns that session.
SideExcludesRun ==
    (side = "asking") => (run = "none")

\* The edit gate exists to keep every other starter off the old branch.
NoRunDuringGate ==
    (gate \in {"awaiting", "verifying"}) => (run = "none")

\* No local run may own a session with a known/unknown occupancy control.
ControlBlocksRun ==
    (control # "clear") => (run = "none")

\* A control appearing pauses the queue; clearing it never auto-resumes.
BlockedQueuePaused ==
    (control # "clear") => paused

====
