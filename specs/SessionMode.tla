---- MODULE SessionMode ----
\* A session's permission mode lives in three places: the choice this process
\* just accepted in memory, the copy on disk, and the mode a new run launches
\* under. The disk write is asynchronous and waits for a cross-process file
\* lock, so the three can disagree for a while.
\*
\* Fix is a model switch. FALSE is the old code: a send resolves only from the
\* file and a mode change publishes itself only after its write lands, so a
\* send that follows the change relaunches under the old mode; two queued mode
\* writes may also land in reverse order and revert the newer choice. TRUE is
\* the fix: the choice is published in memory first, start prefers it, and a
\* write that a newer one has overtaken skips itself inside the lock.
EXTENDS Naturals, TLC

CONSTANTS Fix

VARIABLES disk, chosen, mem, launch, launchChoice, launched, w1, w2, newest

Modes == {"plan", "acceptEdits"}

vars == <<disk, chosen, mem, launch, launchChoice, launched, w1, w2, newest>>

Init ==
    /\ disk = "plan"
    /\ chosen = "none"
    /\ mem = "none"
    /\ launch = "none"
    /\ launchChoice = "none"
    /\ launched = FALSE
    /\ w1 = "none"
    /\ w2 = "none"
    /\ newest = 0

\* The first mode change of this scenario.
Choose1(m) ==
    /\ m \in Modes
    /\ chosen = "none"
    /\ w1 = "none"
    /\ chosen' = m
    /\ mem' = IF Fix THEN m ELSE mem
    /\ w1' = m
    /\ newest' = 1
    /\ UNCHANGED <<disk, launch, launchChoice, launched, w2>>

\* A second choice arrives while the first write is still queued.
Choose2(m) ==
    /\ m \in Modes
    /\ chosen \in Modes
    /\ w2 = "none"
    /\ chosen' = m
    /\ mem' = IF Fix THEN m ELSE mem
    /\ w2' = m
    /\ newest' = 2
    /\ UNCHANGED <<disk, launch, launchChoice, launched, w1>>

\* A send resolves the launch mode. The fix prefers the accepted in-memory
\* choice; the buggy version reads only the file.
Start ==
    /\ ~launched
    /\ chosen \in Modes
    /\ launch' = IF Fix /\ mem /= "none" THEN mem ELSE disk
    /\ launchChoice' = chosen
    /\ launched' = TRUE
    /\ UNCHANGED <<disk, chosen, mem, w1, w2, newest>>

\* The first write reaches the lock while it is still the newest one.
Write1 ==
    /\ w1 /= "none"
    /\ (Fix => newest = 1)
    /\ disk' = w1
    /\ w1' = "none"
    /\ UNCHANGED <<chosen, mem, launch, launchChoice, launched, w2, newest>>

\* The accepted write checks inside the lock and finds a newer one already
\* issued, so it leaves the file alone.
Write1Stale ==
    /\ Fix
    /\ w1 /= "none"
    /\ newest = 2
    /\ w1' = "none"
    /\ UNCHANGED <<disk, chosen, mem, launch, launchChoice, launched, w2, newest>>

\* The second write always lands; it is the newest when it is issued.
Write2 ==
    /\ w2 /= "none"
    /\ disk' = w2
    /\ w2' = "none"
    /\ UNCHANGED <<chosen, mem, launch, launchChoice, launched, w1, newest>>

Next ==
    \/ \E m \in Modes : Choose1(m)
    \/ \E m \in Modes : Choose2(m)
    \/ Start
    \/ Write1
    \/ Write1Stale
    \/ Write2

TypeOK ==
    /\ disk \in Modes
    /\ chosen \in Modes \cup {"none"}
    /\ mem \in Modes \cup {"none"}
    /\ launch \in Modes \cup {"none"}
    /\ launchChoice \in Modes \cup {"none"}
    /\ launched \in BOOLEAN
    /\ w1 \in Modes \cup {"none"}
    /\ w2 \in Modes \cup {"none"}
    /\ newest \in 0..2

\* The mode resolved at start is the choice in force at that moment.
LaunchMatchesChoice ==
    ~launched \/ launch = launchChoice

\* Once every accepted write has settled, the file describes the latest
\* choice; an older write must not have reverted it.
QuiescentDisk ==
    (w1 = "none" /\ w2 = "none" /\ chosen \in Modes) => disk = chosen

====
