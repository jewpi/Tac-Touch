const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
setTimeout(() => { console.error('FAIL: Electron model test timed out'); app.exit(1); }, 60000);

// Start the actual app with its real preload and file:// entry; never open a port.
require('../main.js');
app.whenReady().then(async () => {
  const window = BrowserWindow.getAllWindows()[0];
  window.webContents.setBackgroundThrottling(false);
  console.log('MODEL TEST: window created');
  const errors = [];
  window.webContents.on('console-message', (event, ...legacy) => {
    const level = event.level ?? legacy[0];
    const message = event.message ?? legacy[1];
    if (level === 'error' || level >= 3) { errors.push(message); console.error('RENDERER:', message); }
  });
  try {
    if (window.webContents.isLoading()) {
      await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    }
    console.log('MODEL TEST: page loaded');
    window.show();
    const result = await window.webContents.executeJavaScript(`(async () => {
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      const { createGripperModel } = AG95Model;
      const canvas = document.getElementById('canvasGripperModel');
      for (let attempt = 0; attempt < 100 && !canvas.dataset.loaded; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      check(canvas.dataset.loaded === 'true', 'Model did not load: ' + document.getElementById('gripperModelStatus').textContent);
      const assets = await desktopAPI.readGripperModel();
      const { robot, root, joint, visualLinks, selectLink, getFaceView, linkMeshes } = createGripperModel(assets);
      const tipName = 'gripper_finger1_finger_tip_link';
      const tipMesh = linkMeshes.get(tipName)[0];
      for (const q of [0, 0.6524]) {
        robot.setJointValue(joint.name, q);
        root.updateMatrixWorld(true);
        for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
          const normal = root.position.clone().set(0, 0, 0).setComponent(axis, sign);
          const view = getFaceView(tipName, { object: tipMesh, face: { normal } });
          const expected = normal.clone().transformDirection(robot.links[tipName].matrixWorld);
          check(view.face === (sign > 0 ? '+' : '-') + 'XYZ'[axis], 'Expected six local cardinal faces');
          check(view.direction.dot(expected) > 1 - 1e-9, 'Face direction must follow articulated link');
          check(view.target.toArray().every(Number.isFinite), 'Invalid face target');
          check(joint.jointValue[0] === q && root.quaternion.w === 1, 'Face view must not change model pose');
        }
      }
      check(getFaceView(tipName, { object: tipMesh, face: { normal: root.position.clone().set(0.2, -0.8, 0.3) } }).face === '-Y', 'Sloped triangle should snap to dominant axis');
      check(getFaceView(tipName, undefined) === null, 'Blank click should not snap');
      check(getFaceView('gripper_base_link', { object: tipMesh, face: { normal: root.position.clone().set(1, 0, 0) } }) === null, 'Other links should not be picked');
      robot.setJointValue(joint.name, 0);
      check(visualLinks.length === 9 && !visualLinks.includes('gripper_root_link'), 'Only visible links should be selectable');
      const modelMeshes = [];
      root.traverse(object => { if (object.isMesh) modelMeshes.push(object); });
      const materials = modelMeshes.map(mesh => mesh.material);
      const originalGeometryCount = new Set(modelMeshes.map(mesh => mesh.geometry)).size;
      check(originalGeometryCount === 5, 'STL geometry should remain shared');
      for (const selected of visualLinks) {
        selectLink(selected);
        for (const name of visualLinks) {
          robot.links[name].children.filter(child => child.isURDFVisual).forEach(visual => visual.traverse(mesh => {
            if (!mesh.isMesh) return;
            const muted = name !== selected;
            check(mesh.material.opacity === (muted ? 0.2 : 1), 'Only exact selected link should stay opaque: ' + name);
            check(mesh.material.transparent === muted && mesh.material.depthWrite === !muted, 'Transparency/depth mismatch');
          }));
        }
      }
      selectLink('');
      check(modelMeshes.every((mesh, i) => mesh.material === materials[i] && mesh.material.opacity === 1 && !mesh.material.transparent && mesh.material.depthWrite), 'Restore should reuse materials');
      let invalidLinkRejected = false;
      try { selectLink('gripper_root_link'); } catch { invalidLinkRejected = true; }
      check(invalidLinkRejected, 'Excluded link should be rejected');
      let meshes = 0;
      root.traverse(object => { if (object.isMesh) meshes++; });
      check(meshes === 9, 'Expected nine visual mesh instances');
      check(root.parent === null && root.name === 'gripper_base_link', 'Support should be detached');
      root.updateMatrixWorld(true);
      const tip = robot.links.gripper_finger1_finger_tip_link;
      const start = tip.matrixWorld.elements.slice(12, 15);
      robot.setJointValue(joint.name, 0.6524);
      root.updateMatrixWorld(true);
      const end = tip.matrixWorld.elements.slice(12, 15);
      check(Math.hypot(...start.map((value, i) => end[i] - value)) > 0.01, 'Tip did not move');
      for (const candidate of Object.values(robot.joints)) {
        if (!candidate.isURDFMimicJoint) continue;
        const expected = robot.joints[candidate.mimicJoint].jointValue[0] * candidate.multiplier + candidate.offset;
        check(Math.abs(candidate.jointValue[0] - expected) < 1e-8, 'Mimic mismatch: ' + candidate.name);
      }
      robot.setJointValue(joint.name, 99);
      check(joint.jointValue[0] === joint.limit.upper, 'Upper limit not applied');
      robot.setJointValue(joint.name, -99);
      check(joint.jointValue[0] === joint.limit.lower, 'Lower limit not applied');
      for (const bad of [{ ...assets, meshes: {} }, { ...assets, urdf: '<robot>' }]) {
        let rejected = false;
        try { createGripperModel(bad); } catch { rejected = true; }
        check(rejected, 'Invalid/missing assets should fail');
      }
      const slider = document.getElementById('sliderGripperJoint');
      const linkSelect = document.getElementById('gripperLinkSelect');
      check(linkSelect.options.length === 10 && !linkSelect.disabled, 'Link dropdown should contain all nine visible links');
      linkSelect.value = 'gripper_finger1_finger_tip_link';
      linkSelect.dispatchEvent(new Event('change'));
      slider.value = '0.6524';
      slider.dispatchEvent(new Event('input'));
      check(document.getElementById('gripperJointValue').value === '0.6524 rad', 'Slider readout');
      check(canvas.dataset.jointValue === '0.6524', 'Slider did not update model');
      const mode = document.getElementById('gripperViewMode');
      mode.value = 'cutaway'; mode.dispatchEvent(new Event('change'));
      check(canvas.hidden && !document.getElementById('canvasCenter3D').hidden, 'Cutaway switch');
      check(linkSelect.disabled, 'Link selection should disable in cutaway');
      mode.value = 'model'; mode.dispatchEvent(new Event('change'));
      check(!canvas.hidden && !slider.disabled, 'Model switch');
      check(!linkSelect.disabled && linkSelect.value === 'gripper_finger1_finger_tip_link', 'Selected link should survive view changes');
      document.getElementById('tabHand').click();
      document.getElementById('tabGripper').click();
      check(!document.getElementById('workspaceGripper').classList.contains('hidden'), 'Tab return');
      let writes = 0;
      const originalRequest = navigator.serial.requestPort;
      navigator.serial.requestPort = async () => { writes++; throw new Error('Unexpected port request'); };
      slider.value = '0'; slider.dispatchEvent(new Event('input'));
      navigator.serial.requestPort = originalRequest;
      check(writes === 0, 'Joint slider requested hardware');
      linkSelect.value = ''; linkSelect.dispatchEvent(new Event('change'));
      return { meshes, joint: joint.name, range: [joint.limit.lower, joint.limit.upper], start, end };
    })()`);
    assert.equal(errors.length, 0, errors.join('\n'));
    const output = path.resolve(__dirname, '../../../../docs/validation/results/assets/ag95');
    await fs.mkdir(output, { recursive: true });
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const open = (await window.webContents.capturePage()).toPNG();
    await fs.writeFile(path.join(output, 'gui-model-open.png'), open);
    await window.webContents.executeJavaScript(`document.getElementById('sliderGripperJoint').value = '0.6524'; document.getElementById('sliderGripperJoint').dispatchEvent(new Event('input'));`);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const closed = (await window.webContents.capturePage()).toPNG();
    assert.equal(open.equals(closed), false, 'Open and closed frames should differ');
    await fs.writeFile(path.join(output, 'gui-model-closed.png'), closed);
    await window.webContents.executeJavaScript(`const select = document.getElementById('gripperLinkSelect'); select.value = 'gripper_finger1_finger_tip_link'; select.dispatchEvent(new Event('change'));`);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await fs.writeFile(path.join(output, 'gui-model-link-focus.png'), (await window.webContents.capturePage()).toPNG());
    const rect = await window.webContents.executeJavaScript(`(() => {
      const select = document.getElementById('gripperLinkSelect');
      select.value = 'gripper_base_link'; select.dispatchEvent(new Event('change'));
      const rect = document.getElementById('canvasGripperModel').getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    })()`);
    const mouse = (type, x, y) => window.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    const waitForCubeClick = name => window.webContents.executeJavaScript(`new Promise(resolve => {
      const deadline = performance.now() + 1500;
      function poll() { const value = window[${JSON.stringify(name)}]; if (value !== null || performance.now() > deadline) resolve(value); else requestAnimationFrame(poll); }
      poll();
    })`);
    const waitForViewIdle = () => window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = performance.now() + 3000;
      function poll() { if (document.getElementById('canvasHandModel').getAttribute('aria-busy') === 'false') resolve(); else if (performance.now() > deadline) reject(new Error('Camera did not settle')); else requestAnimationFrame(poll); }
      poll();
    })`);
    const x = rect.x + rect.width * 0.5;
    const y = rect.y + rect.height * 0.65;
    mouse('mouseDown', x, y); mouse('mouseMove', x + 12, y);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))');
    mouse('mouseMove', x, y); mouse('mouseUp', x, y);
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').dataset.faceView || ''`), '', 'Drag must not snap');
    mouse('mouseDown', rect.x + 5, rect.y + 5); mouse('mouseUp', rect.x + 5, rect.y + 5);
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').dataset.faceView || ''`), '', 'Empty background must not snap');
    let moving = false;
    for (const row of [0.65, 0.55, 0.75]) {
      mouse('mouseDown', x, rect.y + rect.height * row); mouse('mouseUp', x, rect.y + rect.height * row);
      moving = await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').getAttribute('aria-busy') === 'true'`);
      if (moving) break;
    }
    assert.equal(moving, true, 'Face click should start a transition');
    const reducedMotion = await window.webContents.executeJavaScript(`matchMedia('(prefers-reduced-motion: reduce)').matches`);
    if (!reducedMotion) {
      assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').dataset.faceView || ''`), '', 'View must not snap immediately');
      const clip = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height) };
      const first = (await window.webContents.capturePage(clip)).toPNG();
      await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 180))');
      assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').getAttribute('aria-busy')`), 'true', 'Transition should have intermediate frames');
      const middle = (await window.webContents.capturePage(clip)).toPNG();
      assert.equal(first.equals(middle), false, 'Camera should move during the transition');
    }
    const snapped = await window.webContents.executeJavaScript(`new Promise(resolve => {
      const canvas = document.getElementById('canvasGripperModel');
      function wait() { if (canvas.getAttribute('aria-busy') === 'false') resolve(canvas.dataset.faceView || ''); else requestAnimationFrame(wait); }
      wait();
    })`);
    assert.match(snapped, /^[+-][XYZ]$/, 'Clicking the selected mesh must snap to a cardinal face');
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await fs.writeFile(path.join(output, 'gui-model-face-view.png'), (await window.webContents.capturePage()).toPNG());
    let repeated = false;
    for (const row of [0.5, 0.45, 0.55, 0.4, 0.6]) {
      mouse('mouseDown', x, rect.y + rect.height * row); mouse('mouseUp', x, rect.y + rect.height * row);
      repeated = await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').getAttribute('aria-busy') === 'true'`);
      if (repeated) break;
    }
    assert.equal(repeated, true, 'Repeated click on visible mesh should start from current view');
    mouse('mouseDown', x, rect.y + rect.height * 0.5); mouse('mouseMove', x + 12, rect.y + rect.height * 0.5);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))');
    mouse('mouseUp', x + 12, rect.y + rect.height * 0.5);
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 750))');
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').getAttribute('aria-busy')`), 'false', 'Drag must cancel the transition');
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasGripperModel').dataset.faceView || ''`), '', 'Canceled transition must not complete later');
    console.log('MODEL TEST: AG95 interactions complete');
    const handResult = await window.webContents.executeJavaScript(`(async () => {
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      document.getElementById('tabHand').click();
      const canvas = document.getElementById('canvasHandModel');
      for (let attempt = 0; attempt < 100 && !canvas.dataset.loaded; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      check(canvas.dataset.loaded === 'true', 'Left hand did not load: ' + document.getElementById('handModelStatus').textContent);
      const { robot, root, joints, jointGroups, visualLinks, linkMeshes, selectLink, getFaceView } = AG95Model.createGripperModel(await desktopAPI.readHandModel());
      check(robot.robotName === 'orcahand_left' && joints.length === 17 && visualLinks.length === 19, 'Expected official left hand, 17 joints and 19 visual links');
      const meshes = [...linkMeshes.values()].flat();
      check(new Set(meshes.map(mesh => mesh.geometry)).size === 16, 'Hand geometry should share repeated STLs');
      for (const joint of joints) {
        const mesh = linkMeshes.get(joint.children.find(child => child.isURDFLink).name)[0];
        robot.setJointValue(joint.name, joint.limit.lower); root.updateMatrixWorld(true);
        const before = mesh.matrixWorld.toArray();
        robot.setJointValue(joint.name, joint.limit.upper); root.updateMatrixWorld(true);
        check(mesh.matrixWorld.toArray().some((v, i) => Math.abs(v - before[i]) > 1e-6), 'Hand joint did not transform its mesh: ' + joint.name);
        robot.setJointValue(joint.name, 99); check(joint.jointValue[0] === joint.limit.upper, 'Hand upper limit');
        robot.setJointValue(joint.name, -99); check(joint.jointValue[0] === joint.limit.lower, 'Hand lower limit');
        robot.setJointValue(joint.name, 0);
      }
      for (const name of visualLinks) {
        selectLink(name);
        for (const [other, linked] of linkMeshes) check(linked.every(mesh => mesh.material.opacity === (other === name ? 1 : 0.2)), 'Hand link opacity');
        for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
          const mesh = linkMeshes.get(name)[0];
          const normal = root.position.clone().set(0, 0, 0).setComponent(axis, sign);
          const view = getFaceView(name, { object: mesh, face: { normal } });
          check(view.direction.toArray().every(Number.isFinite) && view.target.toArray().every(Number.isFinite), 'Hand six-face view');
        }
      }
      const selector = document.getElementById('handJointSelect');
      const panel = document.getElementById('handJointControls');
      const groupNames = ['손목', '엄지', '검지', '중지', '약지', '소지'];
      const counts = [1, 4, 3, 3, 3, 3];
      check(JSON.stringify(jointGroups.map(group => group.name)) === JSON.stringify(groupNames), 'Anatomical group names/order');
      check(JSON.stringify(jointGroups.map(group => group.joints.length)) === JSON.stringify(counts), 'Group joint counts');
      check(new Set(jointGroups.flatMap(group => group.joints)).size === 17, 'Groups must cover every joint once');
      check(jointGroups[3].joints[0].name.startsWith('M-AP_e04a96f2_to_') && jointGroups[4].joints[0].name.startsWith('M-AP_6ec59111_to_'), 'Middle and ring must remain distinct chains');
      check(selector.options.length === 6 && document.getElementById('handLinkSelect').options.length === 20, 'Hand dropdowns');
      const allSliders = [...panel.querySelectorAll('input')];
      check(allSliders.length === 17 && new Set(allSliders.map(input => input.dataset.joint)).size === 17, 'All grouped sliders should exist once');
      const initialValues = new Map(allSliders.map(input => [input.dataset.joint, input.value]));
      const thumb = [...panel.querySelectorAll('[data-group="엄지"] input')];
      check(selector.value === '엄지' && document.getElementById('sliderHandCamPitch').value === '35', 'Default should select posed thumb and upper oblique camera');
      thumb.forEach((input, i) => check(Math.abs(Number(input.value) - [-0.7854, 0.9598, 0.3087, 0.1268][i]) < 0.0001, 'Initial thumb pose must follow supplied reference'));
      check([...canvas.parentElement.querySelectorAll('.cube-face')].filter(face => face.style.display !== 'none').map(face => face.getAttribute('aria-label')).sort().join(',') === ['상단 뷰', '좌측 뷰', '정면 뷰'].sort().join(','), 'Default camera must expose top, left and front faces');
      let writes = 0;
      const request = navigator.serial.requestPort;
      navigator.serial.requestPort = async () => { writes++; throw new Error('Unexpected hardware request'); };
      const retained = new Map();
      for (let group = 0; group < groupNames.length; group++) {
        selector.value = groupNames[group]; selector.dispatchEvent(new Event('change'));
        const visible = [...panel.querySelectorAll('.hand-joint-group:not([hidden]) input')];
        check(panel.querySelectorAll('.hand-joint-group:not([hidden])').length === 1 && visible.length === counts[group], 'Show every related joint only');
        check(visible.every((input, i) => input.dataset.joint === jointGroups[group].joints[i].name), 'Slider should bind its anatomical chain in root-to-tip order');
        for (const input of visible) {
          const others = allSliders.filter(other => other !== input).map(other => other.value);
          input.value = input.max; input.dispatchEvent(new Event('input'));
          check(Math.abs(Number(canvas.dataset.jointValue) - Number(input.max)) < 0.0001, 'Hand slider upper limit');
          input.value = input.min; input.dispatchEvent(new Event('input'));
          check(Math.abs(Number(canvas.dataset.jointValue) - Number(input.min)) < 0.0001, 'Hand slider lower limit');
          check(allSliders.filter(other => other !== input).every((other, i) => other.value === others[i]), 'One joint slider must not change other joint values');
          input.value = Number(input.min) + (Number(input.max) - Number(input.min)) * 0.3;
          input.dispatchEvent(new Event('input'));
          const readout = panel.querySelector('output[for="' + input.id + '"]');
          check(Math.abs(parseFloat(readout.value) - Number(canvas.dataset.jointValue)) < 0.0001, 'Each slider should have its own rad readout');
          retained.set(input.dataset.joint, input.value);
        }
      }
      for (const name of groupNames) {
        selector.value = name; selector.dispatchEvent(new Event('change'));
        check([...panel.querySelectorAll('.hand-joint-group:not([hidden]) input')].every(input => input.value === retained.get(input.dataset.joint)), 'Group switching must retain all joint values');
      }
      for (const input of allSliders) { input.value = initialValues.get(input.dataset.joint); input.dispatchEvent(new Event('input')); }
      navigator.serial.requestPort = request;
      check(writes === 0, 'Hand slider requested hardware');
      selector.value = '엄지'; selector.dispatchEvent(new Event('change'));
      const mode = document.getElementById('handViewMode');
      mode.value = 'cutaway'; mode.dispatchEvent(new Event('change'));
      check(!document.getElementById('svgOrcaHand').hidden && allSliders.every(input => input.matches(':disabled')) && selector.disabled, 'Hand sensor diagram fallback');
      mode.value = 'model'; mode.dispatchEvent(new Event('change'));
      check(!canvas.hidden && allSliders.every(input => !input.matches(':disabled')) && !selector.disabled, 'Hand model restore');
      return { joints: joints.length, groups: jointGroups.map(group => [group.name, group.joints.length]), links: visualLinks.length, geometry: 16 };
    })()`);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const handOutput = path.resolve(output, '../orca');
    await fs.mkdir(handOutput, { recursive: true });
    window.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const handOpen = (await window.webContents.capturePage()).toPNG();
    await fs.writeFile(path.join(handOutput, 'gui-orca-left-open.png'), handOpen);
    await window.webContents.executeJavaScript(`const groupSelect = document.getElementById('handJointSelect'); groupSelect.value = '엄지'; groupSelect.dispatchEvent(new Event('change')); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));`);
    await fs.writeFile(path.join(handOutput, 'gui-orca-joint-groups.png'), (await window.webContents.capturePage()).toPNG());
    await window.webContents.executeJavaScript(`document.getElementById('handJointSelect').value = '엄지'; document.getElementById('handJointSelect').dispatchEvent(new Event('change')); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));`);
    const handRect = await window.webContents.executeJavaScript(`(() => {
      const slider = document.getElementById('sliderHandJoint');
      slider.value = slider.max; slider.dispatchEvent(new Event('input'));
      const select = document.getElementById('handLinkSelect');
      select.selectedIndex = 1; select.dispatchEvent(new Event('change'));
      const r = document.getElementById('canvasHandModel').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const handMoved = (await window.webContents.capturePage()).toPNG();
    assert.equal(handOpen.equals(handMoved), false, 'Hand joint/focus should change rendered frame');
    await fs.writeFile(path.join(handOutput, 'gui-orca-left-focus.png'), handMoved);
    let handMoving = false;
    for (const row of [0.7, 0.6, 0.8, 0.5, 0.9]) {
      mouse('mouseDown', handRect.x + handRect.width / 2, handRect.y + handRect.height * row);
      mouse('mouseUp', handRect.x + handRect.width / 2, handRect.y + handRect.height * row);
      handMoving = await window.webContents.executeJavaScript(`document.getElementById('canvasHandModel').getAttribute('aria-busy') === 'true'`);
      if (handMoving) break;
    }
    assert.equal(handMoving, true, 'Hand face click must start smooth movement');
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 800))');
    assert.match(await window.webContents.executeJavaScript(`document.getElementById('canvasHandModel').dataset.faceView || ''`), /^[+-][XYZ]$/, 'Hand face movement must complete');
    await fs.writeFile(path.join(handOutput, 'gui-orca-left-face.png'), (await window.webContents.capturePage()).toPNG());
    await window.webContents.executeJavaScript(`(async () => {
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = query => query === '(prefers-reduced-motion: reduce)' ? { matches: true } : originalMatchMedia.call(window, query);
      try {
        for (const prefix of ['hand', 'gripper']) {
          document.getElementById(prefix === 'hand' ? 'tabHand' : 'tabGripper').click();
          const canvas = document.getElementById(prefix === 'hand' ? 'canvasHandModel' : 'canvasGripperModel');
          const nav = canvas.parentElement.querySelector('.model-view-nav');
          const buttons = [...nav.querySelectorAll('[role="button"]')];
          check(!nav.hidden && nav.querySelector('svg') && !nav.querySelector('button') && buttons.length === 26 && nav.querySelectorAll('.cube-face').length === 6 && nav.querySelectorAll('.cube-edge').length === 12 && nav.querySelectorAll('.cube-corner[role="button"]').length === 8, 'Expected cube with six faces, twelve edges and eight corners');
          check(new Set(buttons.map(button => button.getAttribute('aria-label'))).size === 26, 'Duplicate preset');
          const joint = canvas.dataset.jointValue;
          const link = document.getElementById(prefix + 'LinkSelect').value;
          for (const button of buttons) {
            button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            check(canvas.getAttribute('aria-busy') === 'false' && canvas.dataset.presetView === button.getAttribute('aria-label'), 'Preset should complete, including reduced-motion');
            check(nav.querySelectorAll('[aria-pressed="true"]').length === 1 && button.getAttribute('aria-pressed') === 'true', 'Only current preset should be marked');
            check(canvas.dataset.jointValue === joint && document.getElementById(prefix + 'LinkSelect').value === link, 'Preset must preserve joint and selected link');
            check([...nav.querySelectorAll('.cube-face')].filter(face => face.style.display !== 'none').length <= 3, 'Cube must hide rear faces');
            check(button.querySelector('polygon').getAttribute('points').split(' ').every(point => point.split(',').every(value => Number.isFinite(Number(value)))), 'Invalid cube projection');
          }
          const keyboardFace = buttons.find(button => button.style.display !== 'none');
          keyboardFace.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          check(canvas.dataset.presetView === keyboardFace.getAttribute('aria-label'), 'Cube keyboard activation');
          const mode = document.getElementById(prefix + 'ViewMode');
          mode.value = 'cutaway'; mode.dispatchEvent(new Event('change'));
          check(nav.hidden, 'Presets must hide in sensor view');
          mode.value = 'model'; mode.dispatchEvent(new Event('change'));
          check(!nav.hidden, 'Presets must return with model view');
        }
      } finally { window.matchMedia = originalMatchMedia; }
      document.getElementById('tabHand').click();
    })()`);
    console.log('MODEL TEST: cube direction and keyboard checks complete');
    const presetRect = await window.webContents.executeJavaScript(`(() => {
      const button = [...document.getElementById('canvasHandModel').parentElement.querySelectorAll('.cube-edge')].find(edge => edge.style.display !== 'none');
      const polygon = button.querySelector('polygon');
      const vertices = [...polygon.points];
      const point = new DOMPoint(vertices.reduce((sum, vertex) => sum + vertex.x, 0) / vertices.length, vertices.reduce((sum, vertex) => sum + vertex.y, 0) / vertices.length).matrixTransform(polygon.getScreenCTM());
      window.cubeEdgeStarted = null;
      button.addEventListener('click', () => { window.cubeEdgeStarted = document.getElementById('canvasHandModel').getAttribute('aria-busy'); }, { once: true });
      return { x: point.x, y: point.y, label: button.getAttribute('aria-label'), hit: document.elementFromPoint(point.x, point.y)?.closest('[role="button"]')?.getAttribute('aria-label') };
    })()`);
    assert.equal(presetRect.hit, presetRect.label, 'Edge center must hit its cube edge');
    mouse('mouseMove', presetRect.x, presetRect.y);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))');
    mouse('mouseDown', presetRect.x, presetRect.y); mouse('mouseUp', presetRect.x, presetRect.y);
    assert.equal(await waitForCubeClick('cubeEdgeStarted'), 'true', 'Native edge button click must start movement');
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 800))');
    await waitForViewIdle();
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasHandModel').dataset.presetView`), presetRect.label, 'Native edge preset must complete');
    await fs.writeFile(path.join(handOutput, 'gui-orca-view-buttons.png'), (await window.webContents.capturePage()).toPNG());
    const cubeFace = await window.webContents.executeJavaScript(`(() => {
      const nav = document.getElementById('canvasHandModel').parentElement.querySelector('.model-view-nav');
      const face = [...nav.querySelectorAll('.cube-face')].find(part => part.style.display !== 'none');
      const polygon = face.querySelector('polygon');
      const vertices = [...polygon.points];
      const point = new DOMPoint(vertices.reduce((sum, vertex) => sum + vertex.x, 0) / vertices.length, vertices.reduce((sum, vertex) => sum + vertex.y, 0) / vertices.length).matrixTransform(polygon.getScreenCTM());
      window.cubeFaceStarted = null;
      face.addEventListener('click', () => { window.cubeFaceStarted = document.getElementById('canvasHandModel').getAttribute('aria-busy'); }, { once: true });
      return { x: point.x, y: point.y, label: face.getAttribute('aria-label'), points: polygon.getAttribute('points'), hit: document.elementFromPoint(point.x, point.y)?.closest('[role="button"]')?.getAttribute('aria-label') };
    })()`);
    assert.equal(cubeFace.hit, cubeFace.label, 'Face center must hit the visible cube face');
    mouse('mouseMove', cubeFace.x, cubeFace.y);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))');
    mouse('mouseDown', cubeFace.x, cubeFace.y); mouse('mouseUp', cubeFace.x, cubeFace.y);
    assert.equal(await waitForCubeClick('cubeFaceStarted'), 'true', 'Native cube face click must start movement');
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 180))');
    const rotatedPoints = await window.webContents.executeJavaScript(`[...document.getElementById('canvasHandModel').parentElement.querySelectorAll('.cube-face')].find(face => face.getAttribute('aria-label') === ${JSON.stringify(cubeFace.label)}).querySelector('polygon').getAttribute('points')`);
    assert.notEqual(rotatedPoints, cubeFace.points, 'Cube projection must follow camera during movement');
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 650))');
    await waitForViewIdle();
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasHandModel').dataset.presetView`), cubeFace.label, 'Native cube face must complete');
    const cubeCorner = await window.webContents.executeJavaScript(`(() => {
      const corner = [...document.getElementById('canvasHandModel').parentElement.querySelectorAll('.cube-corner')].find(part => part.style.display !== 'none');
      const polygon = corner.querySelector('polygon');
      const vertices = [...polygon.points];
      const point = new DOMPoint(vertices.reduce((sum, vertex) => sum + vertex.x, 0) / 3, vertices.reduce((sum, vertex) => sum + vertex.y, 0) / 3).matrixTransform(polygon.getScreenCTM());
      window.cubeCornerStarted = null;
      corner.addEventListener('click', () => { window.cubeCornerStarted = document.getElementById('canvasHandModel').getAttribute('aria-busy'); }, { once: true });
      return { x: point.x, y: point.y, label: corner.getAttribute('aria-label'), hit: document.elementFromPoint(point.x, point.y)?.closest('[role="button"]')?.getAttribute('aria-label') };
    })()`);
    assert.equal(cubeCorner.hit, cubeCorner.label, 'Triangle center must hit its corner');
    mouse('mouseMove', cubeCorner.x, cubeCorner.y);
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))');
    mouse('mouseDown', cubeCorner.x, cubeCorner.y); mouse('mouseUp', cubeCorner.x, cubeCorner.y);
    assert.equal(await waitForCubeClick('cubeCornerStarted'), 'true', 'Triangle click must start smooth movement');
    await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 800))');
    await waitForViewIdle();
    assert.equal(await window.webContents.executeJavaScript(`document.getElementById('canvasHandModel').dataset.presetView`), cubeCorner.label, 'Triangle corner view must complete');
    await window.webContents.executeJavaScript(`document.getElementById('tabGripper').click(); document.getElementById('tabHand').click(); if(document.getElementById('handJointSelect').options.length !== 6 || document.getElementById('handJointControls').querySelectorAll('input').length !== 17) throw new Error('Hand must mount only once');`);
    console.log('PASS ORCA left Electron UI:', JSON.stringify(handResult));
    ipcMain.removeHandler('read-gripper-model');
    ipcMain.handle('read-gripper-model', () => { throw new Error('MODEL_ASSET_TEST_FAILURE'); });
    ipcMain.removeHandler('read-hand-model');
    ipcMain.handle('read-hand-model', () => { throw new Error('HAND_ASSET_TEST_FAILURE'); });
    await window.loadFile(path.resolve(__dirname, '../src/index.html'));
    await window.webContents.executeJavaScript(`(async () => {
      const canvas = document.getElementById('canvasGripperModel');
      for (let attempt = 0; attempt < 100 && !canvas.dataset.loaded; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (canvas.dataset.loaded !== 'false' || !document.getElementById('sliderGripperJoint').disabled || !document.getElementById('gripperLinkSelect').disabled) {
        throw new Error('Asset failure must disable the slider');
      }
      if (!document.getElementById('gripperModelStatus').textContent.includes('모델 표시 실패')) {
        throw new Error('Asset failure must be visible');
      }
      const mode = document.getElementById('gripperViewMode');
      mode.value = 'cutaway'; mode.dispatchEvent(new Event('change'));
      if (document.getElementById('canvasCenter3D').hidden) throw new Error('Cutaway fallback unavailable');
      document.getElementById('tabHand').click();
      const hand = document.getElementById('canvasHandModel');
      for (let attempt = 0; attempt < 100 && !hand.dataset.loaded; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      if (hand.dataset.loaded !== 'false' || !document.getElementById('handJointSelect').disabled || !document.getElementById('handJointControls').disabled || !document.getElementById('handLinkSelect').disabled) throw new Error('Hand failure must disable controls');
      if (!document.getElementById('handModelStatus').textContent.includes('모델 표시 실패')) throw new Error('Hand failure must be visible');
      const handMode = document.getElementById('handViewMode');
      handMode.value = 'cutaway'; handMode.dispatchEvent(new Event('change'));
      if (document.getElementById('svgOrcaHand').hidden) throw new Error('Hand fallback unavailable');
    })()`);
    console.log('PASS AG95 Electron UI:', JSON.stringify(result));
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
