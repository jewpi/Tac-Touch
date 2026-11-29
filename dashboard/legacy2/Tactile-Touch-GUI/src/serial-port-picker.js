/* Selecting a row never opens a port; only explicit confirmation does. */
(() => {
  const api = globalThis.desktopAPI;
  if (!api?.onSerialPortList) return;

  const dialog = document.getElementById('serialPortModal');
  const form = document.getElementById('serialPortForm');
  const list = document.getElementById('serialPortList');
  const empty = document.getElementById('serialPortEmpty');
  const confirm = document.getElementById('btnConfirmSerialPort');
  const cancel = document.getElementById('btnCancelSerialPort');
  let requestId = null;
  let selectedPortId = '';
  let ports = [];

  function finish(portId = '') {
    if (requestId === null) return;
    const id = requestId;
    requestId = null;
    selectedPortId = '';
    confirm.disabled = true;
    if (dialog.open) dialog.close();
    api.selectSerialPort(id, portId);
  }

  const unsubscribe = api.onSerialPortList((request) => {
    if (request.requestId !== requestId) selectedPortId = '';
    requestId = request.requestId;
    ports = request.ports;
    if (!ports.some(port => port.portId === selectedPortId)) selectedPortId = '';
    const focusedPort = list.contains(document.activeElement) ? document.activeElement.value : null;
    const scrollTop = list.scrollTop;
    // Device-provided names are always plain text.
    list.querySelectorAll('.port-option').forEach(row => row.remove());
    for (const port of ports) {
      const row = document.createElement('label');
      row.className = 'port-option';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'serialPort';
      radio.value = port.portId;
      radio.checked = port.portId === selectedPortId;
      const text = document.createElement('span');
      text.className = 'port-option-text';
      const name = document.createElement('strong');
      name.className = 'port-option-name';
      name.textContent = port.portName;
      const description = document.createElement('span');
      description.className = 'port-option-description';
      description.textContent = port.displayName || '시리얼 장치';
      text.append(name, description);
      row.append(radio, text);
      list.append(row);
    }
    empty.hidden = ports.length > 0;
    confirm.disabled = !selectedPortId;
    try {
      if (!dialog.open) dialog.showModal();
    } catch {
      finish();
      return;
    }
    if (focusedPort !== null) {
      const focused = Array.from(list.querySelectorAll('input')).find(input => input.value === focusedPort);
      (focused || cancel).focus();
    }
    list.scrollTop = scrollTop;
  });

  list.addEventListener('change', (event) => {
    const radio = event.target;
    if (radio.name !== 'serialPort' || !radio.checked) return;
    selectedPortId = ports.some(port => port.portId === radio.value) ? radio.value : '';
    confirm.disabled = !selectedPortId;
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (selectedPortId && ports.some(port => port.portId === selectedPortId)) finish(selectedPortId);
  });
  cancel.addEventListener('click', () => finish());
  document.getElementById('btnCloseSerialPort').addEventListener('click', () => finish());
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) finish();
  });
  globalThis.addEventListener('beforeunload', () => {
    finish();
    unsubscribe();
  }, { once: true });
})();
