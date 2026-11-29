"""Bounded nominal HOME path search. All inputs and outputs are native raw goals."""

from collections import deque
from collections.abc import Mapping
import math
import time


JOINT_ORDER = (9, 6, 7, 8, 12, 11, 10, 13, 2, 17, 14, 15, 16, 5, 4, 3, 1)
DIGIT_SLICES = (slice(0, 4), slice(4, 7), slice(7, 10), slice(10, 13), slice(13, 16), slice(16, 17))
MAX_VIA = 12
SAMPLE_TICKS = 16
MAX_SEGMENT_SAMPLES = 128
MAX_POSE_CHECKS = 3200
TIME_LIMIT_S = 8.0


def plan_home(mapping, guard, actual, via=()):
    """Return native raw waypoints excluding actual and ending at mapping.reference.

    Call with fresh, frame-aligned feedback. Segment sampling uses the nominal
    geometry and rounded raw interpolation. The caller still guards every
    command against fresh feedback during actual execution.
    """
    if tuple(mapping.ids) != JOINT_ORDER:
        raise ValueError("HOME requires the canonical ordered 17-axis mapping")
    names = getattr(guard, "names", ())
    if not isinstance(names, (list, tuple)) or len(names) != 24 or len(set(names)) != 24:
        raise ValueError("HOME requires the 24-shape collision guard")
    if not isinstance(via, (tuple, list)) or len(via) > MAX_VIA:
        raise ValueError(f"HOME accepts up to {MAX_VIA} raw waypoint dictionaries")

    def pose_key(raw):
        if not isinstance(raw, Mapping):
            raise ValueError("HOME waypoint must be a native raw dictionary")
        mapping.require_bounds(raw)
        return tuple(raw[i] for i in JOINT_ORDER)

    def raw_pose(pose):
        return dict(zip(JOINT_ORDER, pose, strict=True))

    start, home = pose_key(actual), pose_key(mapping.reference)
    anchors = list(dict.fromkeys(pose_key(raw) for raw in via))
    anchors = [pose for pose in anchors if pose not in (start, home)]
    deadline = time.monotonic() + TIME_LIMIT_S
    poses, edges = {}, {}

    def clear_pose(pose):
        if time.monotonic() >= deadline or len(poses) >= MAX_POSE_CHECKS:
            raise RuntimeError("HOME planning budget reached before a clear route was found")
        if pose not in poses:
            raw = raw_pose(pose)
            mapping.require_bounds(raw)
            q = mapping.q(raw)
            if len(q) != 17 or not all(math.isfinite(value) for value in q):
                raise ValueError("HOME guard input must be a finite nominal 17-axis pose")
            hits = guard.check(q)
            if not isinstance(hits, list):
                raise RuntimeError("HOME collision guard returned an unknown result")
            poses[pose] = not hits
        return poses[pose]

    def clear_segment(begin, end):
        edge = (begin, end)
        if edge not in edges:
            delta = [b - a for a, b in zip(begin, end, strict=True)]
            samples = max(1, math.ceil(max(map(abs, delta)) / SAMPLE_TICKS))
            if samples > MAX_SEGMENT_SAMPLES:
                edges[edge] = False
            else:
                edges[edge] = all(
                    clear_pose(tuple(round(a + d * sample / samples) for a, d in zip(begin, delta, strict=True)))
                    for sample in range(samples + 1)
                )
        return edges[edge]

    if not clear_pose(start):
        raise RuntimeError("HOME start pose has a possible nominal self-collision")
    if start == home:
        return []
    if not clear_pose(home):
        raise RuntimeError("Saved HOME reference has a possible nominal self-collision")

    # Search from HOME so every discovered anchor already has a checked route back.
    toward_home = {home: None}
    queue = deque([home])

    def tail(anchor):
        path = []
        while anchor is not None:
            path.append(raw_pose(anchor))
            anchor = toward_home[anchor]
        return path

    while queue:
        anchor = queue.popleft()
        if clear_segment(start, anchor):
            return tail(anchor)
        for via_pose in anchors:
            if via_pose not in toward_home and clear_pose(via_pose) and clear_segment(via_pose, anchor):
                toward_home[via_pose] = anchor
                queue.append(via_pose)

    # With other axes held, move one whole digit (or the wrist) toward a known anchor.
    # Each intermediate pose is a subset of the six groups, so a search has at most 64 states.
    ranked = sorted(toward_home, key=lambda pose: sum(abs(a - b) for a, b in zip(start, pose, strict=True)))
    for anchor in ranked:
        parent = {start: None}
        queue.append(start)
        while queue:
            current = queue.popleft()
            if current == anchor:
                route = []
                while parent[current] is not None:
                    route.append(raw_pose(current))
                    current = parent[current]
                return list(reversed(route)) + tail(toward_home[anchor])
            for digit in DIGIT_SLICES:
                next_pose = current[:digit.start] + anchor[digit] + current[digit.stop:]
                if next_pose not in parent and clear_segment(current, next_pose):
                    parent[next_pose] = current
                    queue.append(next_pose)
    raise RuntimeError("No clear nominal HOME path found within the bounded search")
