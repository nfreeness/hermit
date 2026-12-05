---- MODULE ExternalWriter ----
\* Two writers of the same transcript: an outside CLI process (registered by
\* the Claude session registry) and a Hermit run. Only the start paths marked
\* here can be guarded inside this process; the outside writer is autonomous.
\*
\* StartGuard is a model switch: FALSE is the code before the fix (the check
\* lives only in the ws/hub entry points), TRUE is the check inside
\* RunManager.start, which every start path goes through.
EXTENDS Naturals, Sequences, TLC

CONSTANTS StartGuard

VARIABLES external, run, queue, source

vars == <<external, run, queue, source>>

Init ==
    /\ external = "idle"
    /\ run = "none"
    /\ queue = <<>>
    /\ source = "none"

\* An outside CLI is an autonomous writer: Hermit cannot stop it from starting
\* in the middle of a local run. The model therefore assumes the outside
\* writer appears while Hermit is idle (the case Hermit can govern) and checks
\* that no local start path then ignores it.
ExternalStart ==
    /\ external = "idle"
    /\ run = "none"
    /\ external' = "held"
    /\ UNCHANGED <<run, queue, source>>

ExternalEnd ==
    /\ external = "held"
    /\ external' = "idle"
    /\ UNCHANGED <<run, queue, source>>

Enqueue ==
    /\ queue = <<>>
    /\ queue' = <<"q1">>
    /\ UNCHANGED <<external, run, source>>

\* ws/hub.ts checks the registry before calling start().
DirectStart ==
    /\ run = "none"
    /\ external = "idle"
    /\ run' = "running"
    /\ source' = "direct"
    /\ UNCHANGED <<external, queue>>

\* interject only checks for a live run; with none it calls start().
InterjectNow ==
    /\ run = "none"
    /\ (StartGuard => external = "idle")
    /\ run' = "running"
    /\ source' = "interject"
    /\ UNCHANGED <<external, queue>>

\* queueSendNow with no live run calls start() without a registry check.
QueueNowStart ==
    /\ run = "none"
    /\ queue # <<>>
    /\ (StartGuard => external = "idle")
    /\ queue' = <<>>
    /\ run' = "running"
    /\ source' = "queue-now"
    /\ UNCHANGED <<external>>

\* dispatchNext already checks the registry, but the shared start() guard is
\* what makes that check impossible to bypass from a future caller.
Dispatch ==
    /\ run = "none"
    /\ external = "idle"
    /\ queue # <<>>
    /\ queue' = <<>>
    /\ run' = "running"
    /\ source' = "dispatch"
    /\ UNCHANGED <<external>>

TurnEnd ==
    /\ run = "running"
    /\ run' = "none"
    /\ UNCHANGED <<external, queue, source>>

TypeOK ==
    /\ external \in {"idle", "held"}
    /\ run \in {"none", "running"}
    /\ queue \in Seq({"q1"})
    /\ source \in {"none", "direct", "interject", "queue-now", "dispatch"}

\* A run and an outside writer must never own the same session at once.
WriterExclusion ==
    (external = "held") => (run = "none")

Next ==
    \/ ExternalStart \/ ExternalEnd
    \/ Enqueue
    \/ DirectStart \/ InterjectNow \/ QueueNowStart \/ Dispatch
    \/ TurnEnd

Spec == Init /\ [][Next]_vars

====
