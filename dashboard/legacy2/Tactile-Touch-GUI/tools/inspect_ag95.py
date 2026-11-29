"""Render the pinned official AG95 model with Blender; never connects to hardware."""

import hashlib
import json
import struct
import xml.etree.ElementTree as ET
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector


ROOT = Path(__file__).resolve().parents[4]
SOURCE = ROOT / "reference/dh-robotics/ag95"
PACKAGE = SOURCE / "dh_robotics_ag95_description"
OUTPUT = ROOT / "docs/validation/results/assets/ag95"
OUTPUT.mkdir(parents=True, exist_ok=True)
manifest = json.loads((SOURCE / "source-manifest.json").read_text(encoding="utf-8"))
for entry in manifest["files"]:
    data = (PACKAGE / entry["path"]).read_bytes()
    blob = b"blob " + str(len(data)).encode() + b"\0" + data
    assert len(data) == entry["bytes"], entry["path"]
    assert hashlib.sha1(blob).hexdigest() == entry["git_blob_sha1"], entry["path"]

robot = ET.parse(PACKAGE / "urdf/dh_robotics_ag95.urdf").getroot()
links = {link.attrib["name"]: link for link in robot.findall("link")}
joints = {joint.attrib["name"]: joint for joint in robot.findall("joint")}
assert len(links) == len(robot.findall("link"))
assert len(joints) == len(robot.findall("joint"))
assert all(j.find("parent").attrib["link"] in links and
           j.find("child").attrib["link"] in links for j in joints.values())


def origin(element):
    if element is None:
        return Matrix.Identity(4)
    xyz = Vector(map(float, element.get("xyz", "0 0 0").split()))
    rpy = tuple(map(float, element.get("rpy", "0 0 0").split()))
    return Matrix.Translation(xyz) @ Euler(rpy, "XYZ").to_matrix().to_4x4()


def angle(name, q, seen=()):
    assert name not in seen, "mimic cycle"
    mimic = joints[name].find("mimic")
    if mimic is None:
        return q if name == "gripper_finger1_joint" else 0.0
    return (float(mimic.get("multiplier", "1")) *
            angle(mimic.attrib["joint"], q, (*seen, name)) +
            float(mimic.get("offset", "0")))


def transforms(q):
    result = {"gripper_base_link": Matrix.Identity(4)}
    pending = [j for j in joints.values() if j.find("child").get("link") != "gripper_base_link"]
    while True:
        ready = [j for j in pending if j.find("parent").get("link") in result]
        if not ready:
            break
        for joint in ready:
            parent = joint.find("parent").get("link")
            child = joint.find("child").get("link")
            assert child not in result, "link cycle or multiple parents"
            motion = Matrix.Identity(4)
            if joint.get("type") in ("revolute", "continuous"):
                axis = Vector(map(float, joint.find("axis").get("xyz").split()))
                motion = Matrix.Rotation(angle(joint.get("name"), q), 4, axis)
            else:
                assert joint.get("type") == "fixed"
            result[child] = result[parent] @ origin(joint.find("origin")) @ motion
            pending.remove(joint)
    assert len(result) == 9, "expected base and eight finger links"
    return result


# Independent checks for URDF RPY order, mimic defaults and articulated movement.
probe = ET.fromstring('<origin xyz="1 2 3" rpy="0 0 1.5707963267948966"/>')
assert (origin(probe) @ Vector((1, 0, 0)) - Vector((1, 3, 3))).length < 1e-6
assert abs(angle("gripper_finger2_joint", 0.4) - 0.4) < 1e-9
assert abs(angle("gripper_finger1_finger_joint", 0.4) - 0.4 * 0.4563942) < 1e-9
assert (transforms(0)["gripper_finger1_finger_tip_link"].translation -
        transforms(0.6524)["gripper_finger1_finger_tip_link"].translation).length > 0.01

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
objects = {}
mesh_data = {}
mesh_stats = {}
colors = {"base_link.STL": (0.17, 0.20, 0.25, 1),
          "crank_Link.STL": (0.21, 0.36, 0.47, 1),
          "rod_Link.STL": (0.26, 0.43, 0.53, 1),
          "proximal_phalanx_Link.STL": (0.86, 0.52, 0.18, 1),
          "distal_phalanx_Link.STL": (0.70, 0.75, 0.80, 1)}
for name in transforms(0):
    visual = links[name].find("visual")
    mesh = visual.find("geometry/mesh")
    uri = mesh.get("filename")
    assert uri.startswith("package://dh_robotics_ag95_description/")
    path = PACKAGE / uri.removeprefix("package://dh_robotics_ag95_description/")
    if path.name not in mesh_data:
        data = path.read_bytes()
        triangles = struct.unpack_from("<I", data, 80)[0]
        assert len(data) == 84 + 50 * triangles, "expected binary STL"
        bpy.ops.wm.stl_import(filepath=str(path), forward_axis="Y", up_axis="Z")
        obj = bpy.context.object
        mesh_data[path.name] = obj.data
        mesh_stats[path.name] = {"bytes": len(data), "source_triangles": triangles,
                                "imported_triangles": len(obj.data.polygons)}
    else:
        obj = bpy.data.objects.new(name, mesh_data[path.name])
        bpy.context.collection.objects.link(obj)
    obj.name = name
    obj.color = colors[path.name]
    scale = tuple(map(float, mesh.get("scale", "1 1 1").split()))
    assert scale == (0.001, 0.001, 0.001)
    objects[name] = (obj, origin(visual.find("origin")) @ Matrix.Diagonal((*scale, 1)))

scene = bpy.context.scene
scene.render.engine = "BLENDER_WORKBENCH"
scene.render.resolution_x = 1000
scene.render.resolution_y = 1000
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.display.shading.light = "STUDIO"
scene.display.shading.color_type = "OBJECT"
scene.display.shading.show_shadows = True
scene.display.shading.show_cavity = True
scene.display.shading.cavity_type = "BOTH"
scene.display.shading.background_type = "WORLD"
scene.world.color = (0.055, 0.065, 0.085)
scene.view_settings.view_transform = "Standard"
bpy.ops.object.camera_add()
camera = bpy.context.object
camera.data.type = "ORTHO"
camera.data.ortho_scale = 0.25
scene.camera = camera

poses = []
for label, q in (("q0000", 0.0), ("q0326", 0.3262), ("q0652", 0.6524)):
    matrices = transforms(q)
    for name, (obj, visual_matrix) in objects.items():
        obj.matrix_world = matrices[name] @ visual_matrix
    bpy.context.view_layer.update()
    vertices = [obj.matrix_world @ vertex.co
                for obj, _ in objects.values() for vertex in obj.data.vertices]
    low = Vector([min(v[i] for v in vertices) for i in range(3)])
    high = Vector([max(v[i] for v in vertices) for i in range(3)])
    poses.append({"q_rad": q, "bounding_box_mm": [round(v * 1000, 3) for v in high - low],
                  "tip_frame_origins_mm": {name: [round(v * 1000, 3) for v in matrices[name].translation]
                                           for name in matrices if name.endswith("finger_tip_link")},
                  "joint_angles_rad": {name: angle(name, q) for name in joints if joints[name].get("type") != "fixed"}})
    target = Vector((0, 0, 0.095))
    for view, offset in (("front", (0, -0.6, 0.01)), ("oblique", (0.32, -0.6, 0.20))):
        camera.location = target + Vector(offset)
        camera.rotation_euler = (target - camera.location).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = str(OUTPUT / f"{label}-{view}.png")
        bpy.ops.render.render(write_still=True)

report = {"source_commit": manifest["commit"], "blender": bpy.app.version_string,
          "verified_original_files": len(manifest["files"]), "visual_instances": len(objects),
          "meshes": mesh_stats, "assembled_triangles": sum(len(o.data.polygons) for o, _ in objects.values()),
          "excluded_links": sorted(set(links) - set(objects)), "poses": poses,
          "scope": "mesh and URDF visualization only; colors added for inspection; no hardware calibration"}
(OUTPUT / "inspection.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print("AG95_INSPECTION", json.dumps(report))
