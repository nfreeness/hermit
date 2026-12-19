---- MODULE ExternalWriter ----
\* Two writers of the same transcript: an outside writer (a Claude external
\* process / background job or a Codex writer-lock holder) and a Hermit run.
\* The outside writer is autonomous and can appear or become unreachable while
\* Hermit is idle; only Hermit's start/dispatch paths are guarded here.
\*
\* StartGuard is a model switch: FALSE is the old behaviour (only the hub
\* direct-run and dispatch paths checked the registry, so interject and
\* queueSendNow could start while held/unknown), TRUE is the unified occupancy
\* guard used by every async entry point and by RunManager.start/dispatchNext.
\* A control-only change also pauses the session queue, and releasing the
\* control does not auto-resume it.
EXTENDS Naturals, Sequences, TLC

CONSTANTS StartGuard

VARIABLES occupancy, run, queue, paused, source

vars == <<occupancy, run, queue, paused, source>>

Init ==
    /\ occupancy = "idle"
    /\ run = "none"
    /\ queue = <<>>
    /\ paused = FALSE
    /\ source = "none"

\* An outside writer or a Claude background job starts owning the session.
ExternalStart ==
    /\ occupancy = "idle"
    /\ run = "none"
    /\ occupancy' = "held"
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, source>>

ExternalEnd ==
    /\ occupancy = "held"
    /\ occupancy' = "idle"
    /\ UNCHANGED <<run, queue, paused, source>>

\* Occupancy facts cannot be confirmed (job scan / registry / pulse failure).
UnknownStart ==
    /\ occupancy \in {"idle", "held"}
    /\ run = "none"
    /\ occupancy' = "unknown"
    /\ paused' = TRUE
    /\ UNCHANGED <<run, queue, source>>

UnknownResolveIdle ==
    /\ occupancy = "unknown"
    /\ occupancy' = "idle"
    /\ UNCHANGED <<run, queue, paused, source>>

UnknownResolveHeld ==
    /\ occupancy = "unknown"
    /\ occupancy' = "held"
    /\ UNCHANGED <<run, queue, paused, source>>

Enqueue ==
    /\ queue = <<>>
    /\ queue' = <<"q1">>
    /\ UNCHANGED <<occupancy, run, paused, source>>

\* Explicit user resume is itself a guarded write; releasing a control throws
\* no Resume transition by itself.
Resume ==
    /\ paused
    /\ (StartGuard => occupancy = "idle")
    /\ paused' = FALSE
    /\ UNCHANGED <<occupancy, run, queue, source>>

\* Hub direct-run and every other start path go through start().
DirectStart ==
    /\ run = "none"
    /\ occupancy = "idle"
    /\ run' = "running"
    /\ source' = "direct"
    /\ UNCHANGED <<occupancy, queue, paused>>

InterjectNow ==
    /\ run = "none"
    /\ (StartGuard => occupancy = "idle")
    /\ run' = "running"
    /\ source' = "interject"
    /\ UNCHANGED <<occupancy, queue, paused>>

QueueNowStart ==
    /\ run = "none"
    /\ queue # <<>>
    /\ (StartGuard => occupancy = "idle")
    /\ queue' = <<>>
    /\ run' = "running"
    /\ source' = "queue-now"
    /\ paused' = IF StartGuard THEN FALSE ELSE paused
    /\ UNCHANGED <<occupancy>>

Dispatch ==
    /\ run = "none"
    /\ occupancy = "idle"
    /\ ~paused
    /\ queue # <<>>
    /\ queue' = <<>>
    /\ run' = "running"
    /\ source' = "dispatch"
    /\ UNCHANGED <<occupancy, paused>>

TurnEnd ==
    /\ run = "running"
    /\ run' = "none"
    /\ UNCHANGED <<occupancy, queue, paused, source>>

TypeOK ==
    /\ occupancy \in {"idle", "held", "unknown"}
    /\ run \in {"none", "running"}
    /\ queue \in Seq({"q1"})
    /\ paused \in BOOLEAN
    /\ source \in {"none", "direct", "interject", "queue-now", "dispatch"}

\* A run must never own a session whose external/background occupancy is known
\* or unknown.
WriterExclusion ==
    (occupancy # "idle") => (run = "none")

\* While occupancy is not clear, the queue must stay paused.
BlockedPausesQueue ==
    (occupancy # "idle") => paused

Next ==
    \/ ExternalStart \/ ExternalEnd
    \/ UnknownStart \/ UnknownResolveIdle \/ UnknownResolveHeld
    \/ Enqueue \/ Resume
    \/ DirectStart \/ InterjectNow \/ QueueNowStart \/ Dispatch
    \/ TurnEnd

Spec == Init /\ [][Next]_vars

====
