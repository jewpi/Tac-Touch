"""NumPy-only nominal geometry guard, not measured real clearance.

Carpal pairs and the middle-PP/index-PP pair use the original concave source
surface on the Carpal/middle side, not cavity-filling convex hulls. Other pairs
retain the convex hulls. Carpal is nonmanifold: its signed ray containment is a
diagnostic, not a closed-solid proof. No hardware/Sim/mesh runtime imports.
"""

import json
from pathlib import Path

import numpy as np

MODEL = Path(__file__).resolve().parent / "models/collision_guard.npz"


def _signed_ray_inside(triangles, lows, highs, point):
    """Oriented ray counts; inconsistent/nonzero axes conservatively reject."""
    point = point + np.array([1.9e-10, 2.7e-10, 3.1e-10])
    for axis in range(3):
        y, z = (axis + 1) % 3, (axis + 2) % 3
        mask = (highs[:, axis] > point[axis]) & (lows[:, y] <= point[y]) & (highs[:, y] >= point[y])
        mask &= (lows[:, z] <= point[z]) & (highs[:, z] >= point[z])
        tri = triangles[mask]
        if not len(tri):
            continue
        a, edge1, edge2 = tri[:, 0], tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]
        determinant = edge1[:, y] * edge2[:, z] - edge1[:, z] * edge2[:, y]
        valid = np.abs(determinant) > 1e-18
        denominator = np.where(valid, determinant, 1)
        dy, dz = point[y] - a[:, y], point[z] - a[:, z]
        u = (dy * edge2[:, z] - dz * edge2[:, y]) / denominator
        v = (edge1[:, y] * dz - edge1[:, z] * dy) / denominator
        valid &= (u >= 0) & (v >= 0) & (u + v <= 1)
        valid &= a[:, axis] + u * edge1[:, axis] + v * edge2[:, axis] > point[axis] + 1e-10
        if np.sign(determinant[valid]).sum() != 0:
            return True
    return False


def _cross3(a, b):
    x, y, z = a
    u, v, w = b
    return np.array((y * w - z * v, z * u - x * w, x * v - y * u))


def _line(simplex):
    a, b = simplex[-1], simplex[-2]
    ab, ao = b - a, -a
    if np.dot(ab, ao) > 0:
        return [b, a], _cross3(_cross3(ab, ao), ab)
    return [a], ao


def _triangle(simplex):
    a, b, c = simplex[-1], simplex[-2], simplex[-3]
    ab, ac, ao = b - a, c - a, -a
    abc = _cross3(ab, ac)
    if np.dot(_cross3(abc, ac), ao) > 0:
        if np.dot(ac, ao) > 0:
            return [c, a], _cross3(_cross3(ac, ao), ac)
        return _line([b, a])
    if np.dot(_cross3(ab, abc), ao) > 0:
        return _line([b, a])
    return ([c, b, a], abc) if np.dot(abc, ao) > 0 else ([b, c, a], -abc)


def _tetrahedron(simplex):
    a, b, c, d = simplex[-1], simplex[-2], simplex[-3], simplex[-4]
    for x, y, opposite in ((b, c, d), (c, d, b), (d, b, c)):
        normal = _cross3(x - a, y - a)
        if np.dot(normal, opposite - a) > 0:
            x, y = y, x
            normal = -normal
        if np.dot(normal, -a) > 0:
            return False, *_triangle([y, x, a])
    return True, simplex, np.zeros(3)


def _intersects(vertices_a, vertices_b):
    """Support-mapping GJK; numerically ambiguous pairs fail closed."""
    def support(direction):
        return vertices_a[np.argmax(vertices_a @ direction)] - vertices_b[np.argmin(vertices_b @ direction)]

    direction = vertices_b.mean(axis=0) - vertices_a.mean(axis=0)
    if np.linalg.norm(direction) < 1e-14:
        direction = np.array([1.0, 0.0, 0.0])
    simplex = [support(direction)]
    direction = -simplex[0]
    for _ in range(48):
        norm = np.linalg.norm(direction)
        if norm < 1e-12:
            return True
        direction = direction / norm
        point = support(direction)
        if np.dot(point, direction) < -1e-10:
            return False
        if any(np.linalg.norm(point - old) < 1e-13 for old in simplex):
            return True
        simplex.append(point)
        if len(simplex) == 2:
            simplex, direction = _line(simplex)
        elif len(simplex) == 3:
            simplex, direction = _triangle(simplex)
        else:
            hit, simplex, direction = _tetrahedron(simplex)
            if hit:
                return True
    return True


def _surface_intersects(triangles, lows, highs, other, directions):
    low, high = other.min(axis=0), other.max(axis=0)
    candidate = np.all(highs >= low, axis=1) & np.all(lows <= high, axis=1)
    selected = triangles[candidate]
    if len(selected):
        # Support planes only cull; surviving triangles get exact GJK.
        bounds = (other @ directions.T).max(axis=0)
        distances = np.einsum("tvc,pc->tvp", selected, directions, optimize=False)
        outside = np.any(distances.min(axis=1) > bounds + 1e-10, axis=1)
        if any(_intersects(triangle, other) for triangle in selected[~outside]):
            return True
    return _signed_ray_inside(triangles, lows, highs, other.mean(axis=0))


class CollisionGuard:
    def __init__(self, path=MODEL):
        with np.load(path, allow_pickle=False) as data:
            self.metadata = json.loads(str(data["metadata"].item()))
            self.origins = data["origins"].copy()
            self.axes = data["axes"].copy()
            self.parents = data["parents"].copy()
            self.joint_indices = data["joint_indices"].copy()
            self.shape_nodes = data["shape_nodes"].copy()
            self.pairs = data["pairs"].copy()
            self.vertices = [data[f"vertices_{i}"].copy() for i in range(len(self.shape_nodes))]
            self.carpal_triangles = data["carpal_triangles"].copy()
            self.carpal_triangle_lows = data["carpal_triangle_lows"].copy()
            self.carpal_triangle_highs = data["carpal_triangle_highs"].copy()
            self.middle_triangles = data["middle_triangles"].copy()
            self.middle_triangle_lows = data["middle_triangle_lows"].copy()
            self.middle_triangle_highs = data["middle_triangle_highs"].copy()
            self.surface_directions = data["surface_directions"].copy()
        self.names = self.metadata["shape_names"]
        self.carpal_index = self.names.index("L-Carpals_719fff8c")
        self.middle_index = self.names.index("M-PP_08efa608")
        self.index_index = self.names.index("I-PP_3df4f91d")

    def _carpal_surface_intersects(self, other):
        return _surface_intersects(self.carpal_triangles, self.carpal_triangle_lows,
                                   self.carpal_triangle_highs, other, self.surface_directions)

    def world_vertices(self, q17):
        return self._world_geometry(q17)[0]

    def _world_geometry(self, q17):
        q = np.asarray(q17, dtype=np.float64)
        if q.shape != (17,) or not np.isfinite(q).all():
            raise ValueError("Finite ordered q17 required")
        transforms = [np.eye(4)]
        for origin, axis, parent, index in zip(self.origins, self.axes, self.parents, self.joint_indices, strict=True):
            rotation = np.eye(4)
            if index >= 0:
                angle = q[index]
                cross = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
                rotation[:3, :3] = np.eye(3) + np.sin(angle) * cross + (1 - np.cos(angle)) * (cross @ cross)
            transforms.append(transforms[parent] @ origin @ rotation)
        vertices = [v @ transforms[node][:3, :3].T + transforms[node][:3, 3]
                    for v, node in zip(self.vertices, self.shape_nodes, strict=True)]
        return vertices, transforms

    def check(self, q17):
        vertices, transforms = self._world_geometry(q17)
        lows = np.array([v.min(axis=0) for v in vertices])
        highs = np.array([v.max(axis=0) for v in vertices])
        pairs = self.pairs
        broad = np.all(highs[pairs[:, 0]] >= lows[pairs[:, 1]], axis=1)
        broad &= np.all(highs[pairs[:, 1]] >= lows[pairs[:, 0]], axis=1)
        hits = []
        for a, b in pairs[broad]:
            if not _intersects(vertices[a], vertices[b]):
                continue
            carpal_pair = self.carpal_index in (a, b)
            middle_index_pair = {a, b} == {self.middle_index, self.index_index}
            if carpal_pair:
                other = b if a == self.carpal_index else a
                if not self._carpal_surface_intersects(vertices[other]):
                    continue
            if middle_index_pair:
                transform = transforms[self.shape_nodes[self.middle_index]]
                # Source middle triangles are in its body frame; move the
                # convex index partner into that frame for the same query.
                other = (vertices[self.index_index] - transform[:3, 3]) @ transform[:3, :3]
                if not _surface_intersects(self.middle_triangles, self.middle_triangle_lows,
                                           self.middle_triangle_highs, other, self.surface_directions):
                    continue
            hits.append({"a": self.names[a], "b": self.names[b],
                         "kind": "nominal_source_surface_possible_collision" if carpal_pair or middle_index_pair
                         else "nominal_convex_possible_collision"})
        return hits

    def check_segment(self, previous_q17, candidate_q17):
        previous = np.asarray(previous_q17, dtype=np.float64)
        candidate = np.asarray(candidate_q17, dtype=np.float64)
        if previous.shape != (17,) or candidate.shape != (17,):
            raise ValueError("Ordered q17 segment endpoints required")
        if np.array_equal(previous, candidate):
            hits = self.check(previous)
            return [{**hit, "fraction": fraction} for fraction in (0.0, 0.5, 1.0) for hit in hits]
        hits = []
        for fraction in (0.0, 0.5, 1.0):
            hits.extend({**hit, "fraction": fraction}
                        for hit in self.check(previous + fraction * (candidate - previous)))
        return hits


Guard = CollisionGuard
