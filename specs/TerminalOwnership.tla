---- MODULE TerminalOwnership ----
\* A terminal shell belongs to the window (deviceId + viewId) that created it.
\* The machine has three clocks:
\*   - the view's last socket closes -> a reconnect grace timer;
\*   - a shell with no attached view -> a 30 minute idle timer;
\*   - a device key is revoked -> every shell that key opened dies at once.
\* This model validates the ownership invariant those paths must preserve.
EXTENDS Naturals, TLC

CONSTANTS Devices, Views

DeviceOf == [v \in Views |-> IF v = "v1" THEN "d1" ELSE "d2"]
VARIABLES owner, alive, connected, grace, valid

vars == <<owner, alive, connected, grace, valid>>

OwnerDevice == IF owner = "none" THEN "none" ELSE DeviceOf[owner]

Init ==
    /\ owner = "none"
    /\ alive = FALSE
    /\ connected = [v \in Views |-> FALSE]
    /\ grace = [v \in Views |-> FALSE]
    /\ valid = [d \in Devices |-> TRUE]

Create(v) ==
    /\ valid[DeviceOf[v]]
    /\ owner = "none"
    /\ owner' = v
    /\ alive' = TRUE
    /\ connected' = [connected EXCEPT ![v] = TRUE]
    /\ grace' = [grace EXCEPT ![v] = FALSE]
    /\ UNCHANGED valid

Disconnect(v) ==
    /\ owner = v
    /\ alive
    /\ connected[v]
    /\ connected' = [connected EXCEPT ![v] = FALSE]
    /\ grace' = [grace EXCEPT ![v] = TRUE]
    /\ UNCHANGED <<owner, alive, valid>>

Reconnect(v) ==
    /\ owner = v
    /\ alive
    /\ grace[v]
    /\ valid[DeviceOf[v]]
    /\ connected' = [connected EXCEPT ![v] = TRUE]
    /\ grace' = [grace EXCEPT ![v] = FALSE]
    /\ UNCHANGED <<owner, alive, valid>>

\* The last socket did not come back before the grace window.
GraceExpire(v) ==
    /\ owner = v
    /\ alive
    /\ grace[v]
    /\ alive' = FALSE
    /\ owner' = "none"
    /\ grace' = [grace EXCEPT ![v] = FALSE]
    /\ UNCHANGED <<connected, valid>>

\* The user closed the terminal tab, or the idle timer fired.
Terminate ==
    /\ alive
    /\ alive' = FALSE
    /\ owner' = "none"
    /\ UNCHANGED <<connected, grace, valid>>

\* Revoking a key closes its sockets and kills the shells it owned; another
\* device's terminal is untouched.
RevokeDevice(d) ==
    /\ valid[d]
    /\ LET ownedByRevoked == (owner # "none") /\ DeviceOf[owner] = d
       IN /\ valid' = [valid EXCEPT ![d] = FALSE]
          /\ connected' = [v \in Views |-> connected[v] /\ DeviceOf[v] # d]
          /\ grace' = [v \in Views |-> grace[v] /\ DeviceOf[v] # d]
          /\ alive' = IF ownedByRevoked THEN FALSE ELSE alive
          /\ owner' = IF ownedByRevoked THEN "none" ELSE owner

TypeOK ==
    /\ owner \in Views \cup {"none"}
    /\ alive \in BOOLEAN
    /\ connected \in [Views -> BOOLEAN]
    /\ grace \in [Views -> BOOLEAN]
    /\ valid \in [Devices -> BOOLEAN]

\* A live shell is always owned by a window whose device key is still valid.
AliveOwnerValid ==
    alive => (owner # "none" /\ valid[OwnerDevice])

\* A live shell either has an attached view or is inside that view's reconnect
\* grace; it never survives on a dead socket without a timer.
AliveConnectedOrGrace ==
    alive => (owner # "none" /\ (connected[owner] \/ grace[owner]))

GraceOnlyWhenDisconnected ==
    \A v \in Views : grace[v] => ~connected[v]

Next ==
    \/ \E v \in Views : Create(v) \/ Disconnect(v) \/ Reconnect(v) \/ GraceExpire(v)
    \/ Terminate
    \/ \E d \in Devices : RevokeDevice(d)

Spec == Init /\ [][Next]_vars

====
