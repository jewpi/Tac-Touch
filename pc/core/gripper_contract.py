"""Observation deadlines shared by managed gripper clients and the backend."""

COMMAND_OBSERVATION_TIMEOUT_S = 10.0
# A grip confirms the requested position, then the observed anchor position.
# Leave one second for API transport around the two bounded observation waits.
GRIP_REQUEST_TIMEOUT_S = 2 * COMMAND_OBSERVATION_TIMEOUT_S + 1.0
