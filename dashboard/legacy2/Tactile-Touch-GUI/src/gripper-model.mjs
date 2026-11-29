import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import URDFLoader from 'urdf-loader';

export function createGripperModel({ urdf, meshes, model = 'ag95' }) {
  const xml = new DOMParser().parseFromString(urdf, 'text/xml');
  if (xml.querySelector('parsererror')) throw new Error('Invalid URDF');
  const loader = new URDFLoader();
  loader.packages = { dh_robotics_ag95_description: '', orcahand_description: '' };
  const geometries = new Map();
  loader.loadMeshCb = (path, manager, material, done) => {
    const name = path.split('/').pop();
    const bytes = meshes[name];
    if (!bytes) throw new Error(`Missing model mesh: ${name}`);
    if (!geometries.has(name)) {
      geometries.set(name, new STLLoader().parse(new Uint8Array(bytes).buffer));
    }
    done(new THREE.Mesh(geometries.get(name), material));
  };
  const robot = loader.parse(xml);
  const isHand = model === 'orca-left';
  const root = isHand ? robot : robot.links.gripper_base_link;
  const joints = Object.values(robot.joints).filter(joint => joint.jointType === 'revolute' && !joint.isURDFMimicJoint);
  const joint = isHand ? joints[0] : robot.joints.gripper_finger1_joint;
  if (!root || !joint || (isHand && robot.robotName !== 'orcahand_left')) throw new Error('Unexpected model links or joints');
  root.removeFromParent();
  root.position.set(0, 0, 0);
  root.quaternion.identity();
  if (isHand) root.rotation.x = Math.PI / 2;
  const body = new THREE.MeshStandardMaterial({ color: 0x424a55, metalness: 0.45, roughness: 0.4 });
  const finger = new THREE.MeshStandardMaterial({ color: 0xaeb8c3, metalness: 0.65, roughness: 0.35 });
  const linkage = new THREE.MeshStandardMaterial({ color: 0x667b8e, metalness: 0.5, roughness: 0.4 });
  const linkMeshes = new Map();
  root.traverse(link => {
    if (!link.isURDFLink) return;
    const material = (link.name === 'gripper_base_link' || /ForeArm|Tower/.test(link.name) ? body
      : /finger_tip_link$|FingerTip|T-DP/.test(link.name) ? finger : linkage).clone();
    const meshes = [];
    link.children.filter(child => child.isURDFVisual).forEach(visual => {
      visual.traverse(object => {
        if (object.isMesh) {
          object.material = material;
          meshes.push(object);
        }
      });
    });
    if (meshes.length) linkMeshes.set(link.name, meshes);
  });
  function selectLink(name) {
    if (name !== '' && !linkMeshes.has(name)) throw new Error('Unknown visible URDF link');
    for (const [linkName, meshes] of linkMeshes) {
      const muted = name !== '' && linkName !== name;
      for (const mesh of meshes) {
        mesh.material.transparent = muted;
        mesh.material.opacity = muted ? 0.2 : 1;
        mesh.material.depthWrite = !muted;
        mesh.material.needsUpdate = true;
      }
    }
  }
  function getFaceView(name, hit) {
    const meshes = linkMeshes.get(name);
    if (!meshes?.includes(hit?.object) || !hit.face) return null;
    root.updateMatrixWorld(true);
    const link = robot.links[name];
    const relative = new THREE.Matrix4().copy(link.matrixWorld).invert().multiply(hit.object.matrixWorld);
    const normal = hit.face.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(relative));
    const components = normal.toArray();
    const axis = components.reduce((best, value, index) => Math.abs(value) > Math.abs(components[best]) ? index : best, 0);
    const sign = components[axis] < 0 ? -1 : 1;
    const direction = new THREE.Vector3().setComponent(axis, sign).transformDirection(link.matrixWorld);
    const bounds = new THREE.Box3();
    for (const mesh of meshes) bounds.expandByObject(mesh);
    return { direction, target: bounds.getCenter(new THREE.Vector3()), face: `${sign > 0 ? '+' : '-'}${'XYZ'[axis]}` };
  }
  const jointGroups = isHand ? [
    ['손목', 'L-Carpals_719fff8c', 1], ['엄지', 'T-TP-L_92b8100b', 4],
    ['검지', 'I-AP-L_57ce92f7', 3], ['중지', 'M-AP_e04a96f2', 3],
    ['약지', 'M-AP_6ec59111', 3], ['소지', 'P-AP_f5e42b61', 3]
  ].map(([name, childName, count]) => {
    const first = joints.find(candidate => candidate.children.some(child => child.name === childName));
    const members = [];
    first?.traverse(candidate => {
      if (joints.includes(candidate) && (count !== 1 || candidate === first)) members.push(candidate);
    });
    if (members.length !== count) throw new Error(`Unexpected ORCA joint chain: ${name}`);
    return { name, joints: members };
  }) : [];
  if (isHand && new Set(jointGroups.flatMap(group => group.joints)).size !== joints.length) throw new Error('Incomplete ORCA joint groups');
  return { robot, root, joint, joints, jointGroups, visualLinks: [...linkMeshes.keys()], selectLink, getFaceView, linkMeshes };
}

async function mountViewer(isHand = false) {
  const prefix = isHand ? 'hand' : 'gripper';
  const capital = isHand ? 'Hand' : 'Gripper';
  const canvas = document.getElementById(`canvas${capital}Model`);
  const cutaway = document.getElementById(isHand ? 'svgOrcaHand' : 'canvasCenter3D');
  const status = document.getElementById(`${prefix}ModelStatus`);
  const slider = document.getElementById(`slider${capital}Joint`);
  const output = document.getElementById(`${prefix}JointValue`);
  const mode = document.getElementById(`${prefix}ViewMode`);
  const linkSelect = document.getElementById(`${prefix}LinkSelect`);
  const jointSelect = isHand ? document.getElementById('handJointSelect') : null;
  const jointPanel = isHand ? document.getElementById('handJointControls') : null;
  const setControlsDisabled = disabled => {
    linkSelect.disabled = disabled;
    if (isHand) { jointSelect.disabled = disabled; jointPanel.disabled = disabled; }
    else slider.disabled = disabled;
  };
  const viewNav = document.createElement('div');
  viewNav.className = 'model-view-nav';
  viewNav.setAttribute('role', 'group');
  viewNav.setAttribute('aria-label', '뷰 큐브 · 면 또는 모서리를 선택하세요');
  viewNav.hidden = true;
  canvas.parentElement.append(viewNav);
  const description = isHand ? '공식 ORCA v2 왼손 · 17관절 · 참고 자세' : '공식 AG95 · URDF + STL 5종 · 참고 자세';
  let render = () => {};
  let animationFrame = 0;
  const cancelFaceMove = () => {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    canvas.setAttribute('aria-busy', 'false');
  };
  let resetFaceView = () => {};
  mode.addEventListener('change', () => {
    resetFaceView();
    canvas.hidden = mode.value !== 'model';
    cutaway.hidden = !canvas.hidden;
    status.hidden = canvas.hidden;
    viewNav.hidden = canvas.hidden || canvas.dataset.loaded !== 'true';
    setControlsDisabled(canvas.hidden || canvas.dataset.loaded !== 'true');
    render();
    globalThis.dispatchEvent(new Event('resize'));
  });
  try {
    const assets = await globalThis.desktopAPI[isHand ? 'readHandModel' : 'readGripperModel']();
    const { robot, root, joint, jointGroups, visualLinks, selectLink, getFaceView, linkMeshes } = createGripperModel(assets);
    if (isHand) jointGroups.find(group => group.name === '엄지').joints.forEach((candidate, index) => {
      robot.setJointValue(candidate.name, THREE.MathUtils.clamp([-0.7854, 0.9598, 0.3087, 0.1268][index], candidate.limit.lower, candidate.limit.upper));
    });
    resetFaceView = () => {
      cancelFaceMove();
      delete canvas.dataset.faceView;
      delete canvas.dataset.presetView;
      viewNav.querySelectorAll('[role="button"]').forEach(button => button.setAttribute('aria-pressed', 'false'));
      status.textContent = linkSelect.value ? `선택 링크: ${linkSelect.value}` : description;
    };
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x090b0e);
    scene.add(root, new THREE.HemisphereLight(0xdfeaff, 0x404550, 2.8));
    const key = new THREE.DirectionalLight(0xffffff, 3.5);
    key.position.set(-0.3, -0.4, 0.5);
    const fill = new THREE.DirectionalLight(0xb8d3ff, 2);
    fill.position.set(0.3, 0.2, 0.3);
    scene.add(key, fill);
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio, 2));
    const camera = new THREE.PerspectiveCamera(36, 1, 0.001, 10);
    camera.up.set(0, 0, 1);
    camera.position.set(0.18, -0.34, 0.23);
    const controls = new OrbitControls(camera, canvas);
    const bounds = new THREE.Box3().setFromObject(root);
    const viewDistance = isHand ? bounds.getSize(new THREE.Vector3()).length() * 1.6 : 0.4;
    if (isHand) controls.target.copy(bounds.getCenter(new THREE.Vector3()));
    else controls.target.set(0, 0, 0.1);
    controls.minDistance = isHand ? viewDistance * 0.25 : 0.2;
    controls.maxDistance = isHand ? viewDistance * 3 : 0.9;
    controls.enablePan = false;
    controls.update();
    let renderWidth = 0, renderHeight = 0;
    let renderViewCube = () => {};
    render = () => {
      if (canvas.hidden) return;
      const { width, height } = canvas.getBoundingClientRect();
      if (!width || !height) return;
      if (width !== renderWidth || height !== renderHeight) {
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        renderWidth = width;
        renderHeight = height;
      }
      renderer.render(scene, camera);
      renderViewCube();
    };
    controls.addEventListener('change', render);
    controls.addEventListener('start', resetFaceView);
    const moveView = (view, label, presetButton) => {
      resetFaceView();
      const distance = camera.position.distanceTo(controls.target);
      const fromTarget = controls.target.clone();
      const fromDirection = camera.position.clone().sub(fromTarget).normalize();
      const rotation = new THREE.Quaternion().setFromUnitVectors(fromDirection, view.direction);
      const turn = new THREE.Quaternion();
      const direction = new THREE.Vector3();
      const startedAt = performance.now();
      const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 700;
      canvas.setAttribute('aria-busy', 'true');
      status.textContent = `${label} 이동 중…`;
      const animate = now => {
        const t = duration === 0 ? 1 : Math.min(1, (now - startedAt) / duration);
        const eased = t * t * (3 - 2 * t);
        turn.identity().slerp(rotation, eased);
        direction.copy(fromDirection).applyQuaternion(turn);
        controls.target.lerpVectors(fromTarget, view.target, eased);
        camera.position.copy(controls.target).addScaledVector(direction, distance);
        if (!controls.update()) render();
        if (t < 1) animationFrame = requestAnimationFrame(animate);
        else {
          animationFrame = 0;
          canvas.setAttribute('aria-busy', 'false');
          if (presetButton) {
            canvas.dataset.presetView = label;
            presetButton.setAttribute('aria-pressed', 'true');
          } else canvas.dataset.faceView = view.face;
          status.textContent = label;
        }
      };
      animationFrame = requestAnimationFrame(animate);
    };
    const front = isHand ? 1 : -1;
    const faces = [
      ['정면', [0, front, 0]], ['후면', [0, -front, 0]],
      ['좌측', [front, 0, 0]], ['우측', [-front, 0, 0]],
      ['상단', [0, 0, 1]], ['하단', [0, 0, -1]]
    ];
    const svgElement = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
    const cube = svgElement('svg');
    cube.setAttribute('viewBox', '0 0 128 128');
    cube.setAttribute('aria-label', '카메라 방향과 함께 회전하는 뷰 큐브');
    viewNav.append(cube);
    const cubeParts = [];
    const addCubePart = (kind, vector, vertices, name) => {
      const group = svgElement('g');
      group.setAttribute('class', `cube-${kind}`);
      const polygon = svgElement('polygon');
      group.append(polygon);
      let text;
      if (name) {
        group.setAttribute('role', 'button');
        group.setAttribute('aria-label', `${name} 뷰`);
        group.setAttribute('aria-pressed', 'false');
        const title = svgElement('title');
        title.textContent = `${name} 뷰`;
        group.append(title);
        const activate = () => moveView({
          direction: new THREE.Vector3(...vector).normalize(),
          target: new THREE.Box3().setFromObject(root).getCenter(new THREE.Vector3())
        }, `${name} 뷰`, group);
        group.addEventListener('click', activate);
        group.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
        });
        if (kind === 'face') {
          text = svgElement('text');
          text.textContent = name;
          group.append(text);
        }
      }
      cube.append(group);
      cubeParts.push({ group, polygon, text, normal: new THREE.Vector3(...vector).normalize(), vertices });
    };
    for (const [name, vector] of faces) {
      const axis = vector.findIndex(value => value !== 0);
      const other = [0, 1, 2].filter(index => index !== axis);
      addCubePart('face', vector, [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(signs => {
        const point = [...vector];
        other.forEach((index, i) => { point[index] = signs[i] * 0.7; });
        return new THREE.Vector3(...point);
      }), name);
    }
    for (let a = 0; a < faces.length; a++) for (let b = a + 1; b < faces.length; b++) {
      if (Math.floor(a / 2) === Math.floor(b / 2)) continue;
      const vector = faces[a][1].map((value, axis) => value + faces[b][1][axis]);
      const axisA = faces[a][1].findIndex(value => value !== 0);
      const axisB = faces[b][1].findIndex(value => value !== 0);
      const axisC = [0, 1, 2].find(axis => axis !== axisA && axis !== axisB);
      addCubePart('edge', vector, [[1, 0.7, -0.7], [1, 0.7, 0.7], [0.7, 1, 0.7], [0.7, 1, -0.7]].map(([scaleA, scaleB, end]) =>
        new THREE.Vector3().setComponent(axisA, vector[axisA] * scaleA).setComponent(axisB, vector[axisB] * scaleB).setComponent(axisC, end)
      ), `${faces[a][0]}·${faces[b][0]}`);
    }
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
      const name = faces.filter(([, vector]) => vector.some((value, axis) => value !== 0 && value === [x, y, z][axis])).map(([label]) => label).join('·');
      addCubePart('corner', [x, y, z], [
        new THREE.Vector3(x, y * 0.7, z * 0.7), new THREE.Vector3(x * 0.7, y, z * 0.7), new THREE.Vector3(x * 0.7, y * 0.7, z)
      ], name);
    }
    renderViewCube = () => {
      const inverse = camera.quaternion.clone().invert();
      for (const part of cubeParts) {
        const normal = part.normal.clone().applyQuaternion(inverse);
        const visible = normal.z > 0.001;
        part.group.style.display = visible ? '' : 'none';
        if (part.group.hasAttribute('role')) part.group.setAttribute('tabindex', visible ? '0' : '-1');
        if (!visible) continue;
        const points = part.vertices.map(vertex => vertex.clone().applyQuaternion(inverse)).map(point => [64 + point.x * 34, 64 - point.y * 34]);
        part.polygon.setAttribute('points', points.map(point => point.join(',')).join(' '));
        part.group.style.setProperty('--cube-shade', `hsl(215 18% ${25 + normal.z * 22}%)`);
        if (part.text) {
          part.text.setAttribute('x', points.reduce((sum, point) => sum + point[0], 0) / points.length);
          part.text.setAttribute('y', points.reduce((sum, point) => sum + point[1], 0) / points.length);
        }
      }
    };
    const raycaster = new THREE.Raycaster();
    let press = null;
    canvas.addEventListener('pointerdown', event => {
      press = event.isPrimary && event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
    });
    canvas.addEventListener('pointermove', event => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) press = null;
    });
    canvas.addEventListener('pointercancel', () => { press = null; });
    canvas.addEventListener('pointerup', event => {
      const start = press;
      press = null;
      if (!start || start.id !== event.pointerId || canvas.hidden || !linkSelect.value ||
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      camera.updateMatrixWorld();
      root.updateMatrixWorld(true);
      raycaster.setFromCamera(new THREE.Vector2(
        (event.clientX - rect.left) / rect.width * 2 - 1,
        -(event.clientY - rect.top) / rect.height * 2 + 1
      ), camera);
      const hit = raycaster.intersectObjects(linkMeshes.get(linkSelect.value), false)[0];
      const view = getFaceView(linkSelect.value, hit);
      if (!view) return;
      moveView(view, `${linkSelect.value} · ${view.face} 면 정면`);
    });
    const pitchSlider = document.getElementById(isHand ? 'sliderHandCamPitch' : 'sliderCamPitch');
    const updateCamera = () => {
      const pitch = THREE.MathUtils.degToRad(Math.min(89.9, Number(pitchSlider.value)));
      const horizontal = viewDistance * Math.cos(pitch);
      const azimuth = isHand ? Math.PI * 3 / 4 : 0.45;
      camera.position.copy(controls.target).add(new THREE.Vector3(horizontal * Math.sin(azimuth), -horizontal * Math.cos(azimuth), viewDistance * Math.sin(pitch)));
      resetFaceView();
      controls.update();
      render();
    };
    pitchSlider.addEventListener('input', updateCamera);
    updateCamera();
    new ResizeObserver(render).observe(canvas.parentElement);
    globalThis.addEventListener('resize', render);
    const bindJointSlider = (input, readout, candidate) => {
      input.min = candidate.limit.lower;
      input.max = candidate.limit.upper;
      input.value = candidate.jointValue[0];
      readout.value = `${candidate.jointValue[0].toFixed(4)} rad`;
      input.addEventListener('input', () => {
        const value = Number(input.value);
        if (!Number.isFinite(value)) return;
        robot.setJointValue(candidate.name, THREE.MathUtils.clamp(value, candidate.limit.lower, candidate.limit.upper));
        readout.value = `${candidate.jointValue[0].toFixed(4)} rad`;
        canvas.dataset.jointValue = String(candidate.jointValue[0]);
        resetFaceView();
        render();
      });
    };
    if (isHand) {
      let index = 0;
      for (const group of jointGroups) {
        jointSelect.add(new Option(group.name, group.name));
        const rows = document.createElement('div');
        rows.className = 'hand-joint-group';
        rows.dataset.group = group.name;
        rows.hidden = group.name !== '엄지';
        group.joints.forEach((candidate, number) => {
          const input = document.createElement('input');
          input.id = index === 0 ? 'sliderHandJoint' : `sliderHandJoint${index}`;
          input.type = 'range';
          input.step = '0.0001';
          input.dataset.joint = candidate.name;
          input.setAttribute('aria-describedby', 'handModelHint');
          const label = document.createElement('label');
          label.htmlFor = input.id;
          label.textContent = `${group.name} q${number + 1}`;
          label.title = candidate.name;
          const readout = document.createElement('output');
          readout.htmlFor = input.id;
          readout.id = index === 0 ? 'handJointValue' : `handJointValue${index}`;
          bindJointSlider(input, readout, candidate);
          rows.append(label, input, readout);
          index++;
        });
        jointPanel.append(rows);
      }
      jointSelect.value = '엄지';
      jointSelect.addEventListener('change', () => {
        for (const group of jointPanel.querySelectorAll('.hand-joint-group')) group.hidden = group.dataset.group !== jointSelect.value;
        resetFaceView();
      });
      canvas.dataset.jointValue = String(joint.jointValue[0]);
    } else bindJointSlider(slider, output, joint);
    setControlsDisabled(mode.value !== 'model');
    for (const name of visualLinks) linkSelect.add(new Option(name, name));
    linkSelect.addEventListener('change', () => {
      selectLink(linkSelect.value);
      resetFaceView();
      render();
    });
    canvas.dataset.loaded = 'true';
    viewNav.hidden = canvas.hidden;
    status.textContent = description;
    if (!isHand) slider.dispatchEvent(new Event('input'));
  } catch (error) {
    console.error(`${prefix} model viewer:`, error);
    canvas.dataset.loaded = 'false';
    setControlsDisabled(true);
    status.textContent = `모델 표시 실패 · ${isHand ? '센서 도식' : '센서 단면'} 보기로 전환할 수 있습니다.`;
  }
}

function mountModels() {
  mountViewer();
  document.getElementById('tabHand').addEventListener('click', () => mountViewer(true), { once: true });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountModels);
else mountModels();
