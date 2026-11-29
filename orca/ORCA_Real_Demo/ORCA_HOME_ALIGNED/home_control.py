"""Windows handoff entry point. USB identities, read-only frame check, frozen plans."""
from __future__ import annotations
import argparse, contextlib, copy, hashlib, json, math, runpy, sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCE = Path('calibration/manual_endpoints_20261104_134435_514629')

def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))

def save(path, value):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')

def verify_package(root=ROOT):
    for name, digest in read(root/'home_package_manifest.json').items():
        path = (root/name).resolve()
        if not path.is_relative_to(root.resolve()) or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f'Exported file changed: {name}')

def resolve_ports(bindings, inventory, *, allow_missing=False):
    result = {}
    for logical, binding in bindings.items():
        found = [p for p in inventory if p.serial_number == binding['adapter_serial']]
        if not found and allow_missing:
            result[logical] = None
            continue
        if len(found) != 1:
            raise ValueError(f"{logical}: expected one USB serial {binding['adapter_serial']}; found {len(found)}")
        result[logical] = found[0].device
    physical = [value for value in result.values() if value is not None]
    if len(set(physical)) != len(physical):
        raise ValueError('Duplicate physical port binding')
    return result

class AliasedPort:
    """Native bound methods use the physical port; existing routing sees its logical name."""
    def __init__(self, native, logical):
        object.__setattr__(self, '_native', native)
        object.__setattr__(self, '_logical', logical)
    def __getattr__(self, name):
        if name in ('port_name', 'name'): return self._logical
        return getattr(self._native, name)
    def __setattr__(self, name, value):
        if name in ('port_name', 'name'): raise ValueError('Port identity is pinned for this process')
        setattr(self._native, name, value)
    def getPortName(self): return self._logical
    def setPortName(self, value): raise ValueError('Port identity is pinned for this process')
    def closePort(self):
        if self._native.ser is not None: return self._native.closePort()

@contextlib.contextmanager
def port_aliases(bindings, *, allow_missing=False):
    import dynamixel_sdk as sdk
    from serial.tools import list_ports
    original_factory, original_list = sdk.PortHandler, list_ports.comports
    mapping = resolve_ports(bindings, original_list(),allow_missing=allow_missing)
    class DisconnectedPort:
        def closePort(self): pass
        def openPort(self): raise ValueError('Pinned USB adapter disconnected')
    def factory(logical):
        if logical not in mapping: raise ValueError(f'Unbound logical port {logical}')
        if resolve_ports(bindings, original_list(),allow_missing=allow_missing) != mapping: raise ValueError('USB mapping changed')
        if mapping[logical] is None: return DisconnectedPort()
        return AliasedPort(original_factory(mapping[logical]), logical)
    def inventory(*args, **kwargs):
        physical = original_list(*args, **kwargs)
        if resolve_ports(bindings, physical,allow_missing=allow_missing) != mapping: raise ValueError('USB mapping changed')
        aliases = []
        for logical, actual in mapping.items():
            if actual is None: continue
            item = copy.copy(next(p for p in physical if p.device == actual))
            item.device, item.name = logical, logical
            aliases.append(item)
        return aliases
    sdk.PortHandler, list_ports.comports = factory, inventory
    try: yield mapping
    finally: sdk.PortHandler, list_ports.comports = original_factory, original_list

def infer_frame(rows, canonical, applied):
    offsets, problems = {}, []
    tolerance = math.ceil(3*4096/360)
    for row in rows:
        key = str(row['motor_id']); interval = canonical['motors'][key]
        raw = row['position_raw']; lo = interval['command_low_raw']; hi = interval['command_high_raw']
        first = math.ceil((lo-tolerance-raw)/4096)
        last = math.floor((hi+tolerance-raw)/4096)
        if first != last:
            problems.append(f'ID{key}: no unique 4096-tick alignment inside taught interval'); continue
        delta = -4096*first; offsets[key] = delta
        if not lo+delta <= raw <= hi+delta:
            problems.append(f'ID{key}: current pose is outside exact tested command interval')
    changed = {key: value for key, value in offsets.items() if value != applied.get(key, 0)}
    return dict(desired_native_delta_from_canonical_raw=offsets,
                needs_software_rebase=bool(changed), changed_offsets_raw=changed, problems=problems)

def check(settings, mapping, output, *, canonical=None):
    import control as c
    import dynamixel_sdk as sdk
    verify_package(); c.load_configuration(); c.verify_runtime(settings)
    if canonical is None:
        canonical = read(ROOT/'handoff/canonical_intervals.json')
    applied = read(ROOT/'home_state.json')['native_delta_from_canonical_raw']
    with c.session_lock():
        rows, _ = c.inspect_bus(settings)
        for logical, binding in settings['bus_routing'].items():
            port = sdk.PortHandler(logical); packet = sdk.PacketHandler(2.0)
            try:
                if not port.openPort() or not port.setBaudRate(1000000): raise RuntimeError('Port open failed')
                for row in rows:
                    if row['port'] != logical: continue
                    def register(address, size):
                        value, comm, error = getattr(packet, f'read{size}ByteTxRx')(port, row['motor_id'], address)
                        if comm or error: raise RuntimeError(f'ID{row["motor_id"]}: read{address} failed {comm}/{error}')
                        return value
                    row.update(voltage_v=register(144,2)/10, temperature_c=register(146,1),
                               kp=register(84,2), ki=register(82,2), kd=register(80,2))
            finally: port.closePort()
    frame = infer_frame(rows, canonical, applied)
    for row in rows:
        lo, hi = (6.5,13.0) if row['motor_id'] == 1 else (3.7,6.0)
        if not lo <= row['voltage_v'] <= hi or row['temperature_c'] >= 45:
            frame['problems'].append(f'ID{row["motor_id"]}: voltage/temperature outside existing guards')
    report = dict(kind='home_readonly_preflight', created_utc=datetime.now(timezone.utc).isoformat(),
                  settings_sha256=hashlib.sha256((ROOT/'settings.json').read_bytes()).hexdigest(),
                  adapter_mapping=mapping, all17_off_confirmed=True, motors=rows, **frame)
    report['ready'] = not frame['problems'] and not frame['needs_software_rebase']
    save(output, report)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return report

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('ports','check','run','off','plan','smooth'))
    parser.add_argument('plan_name', nargs='?', choices=('reference','wrist','thumb','flexion'))
    parser.add_argument('--output', type=Path, default=ROOT/'logs/home_preflight.json')
    args = parser.parse_args()
    settings = read(ROOT/'settings.json')
    if args.command == 'smooth':
        if len(sys.argv) != 2:
            parser.error('smooth takes no extra arguments')
        verify_package()
        if settings.get('smooth_control_hz') != 45:
            raise ValueError('The qualified finite smooth entry requires45Hz')
        module_dir = ROOT/'smooth_control'
        entry = module_dir/'run_smooth_experiment.py'
        if not entry.is_file():
            raise ValueError('Qualified smooth runner is missing')
        output = ROOT/'logs'/datetime.now().strftime('%Y%m%d_smooth_%H%M%S_%f')
        sys.path.insert(0, str(module_dir))
        import runpy
        previous_argv = sys.argv
        sys.argv = [str(entry), '--mode', 'wave', '--hz', '45', '--output', str(output), '--execute']
        try:
            runpy.run_path(str(entry), run_name='__main__')
        finally:
            sys.argv = previous_argv
        return 0
    if args.command == 'plan':
        import control as c
        verify_package(); c.load_configuration(); c.verify_runtime(settings)
        from verify_manual_endpoints import audit_document
        from context_hand_session import command_bounds, validate_command
        points = audit_document(read(ROOT/SOURCE/'endpoints.json'),settings)
        bounds = command_bounds(points,read(ROOT/SOURCE/'collision_context_constraints.json'))
        for path in sorted((ROOT/'home_plans').glob('*.json')):
            current = {mid:p['reference_raw'] for mid,p in points.items()}
            commands = read(path)
            assert commands[-1].get('action') == 'stop'
            last = 0
            for command in commands:
                if command['seq'] <= last: raise ValueError('Sequence ordering')
                last = command['seq']; target = validate_command(command,current,bounds)
                if target is not None: current = target
            print(f'OK: {path.name} ({len(commands)-1} stages), no USB opened')
        return 0
    if args.command == 'off':
        import control as c
        return c.stop_or_release(settings, ports=lambda: port_aliases(settings['bus_routing'], allow_missing=True))
    from serial.tools import list_ports
    inventory = list_ports.comports()
    if args.command == 'ports':
        print(json.dumps(dict(inventory=[dict(device=p.device,serial=p.serial_number) for p in inventory],
                              mapping=resolve_ports(settings['bus_routing'],inventory)),indent=2)); return 0
    with port_aliases(settings['bus_routing']) as mapping:
        report = check(settings,mapping,args.output)
        if args.command == 'check': return 0 if report['ready'] else 2
        if not args.plan_name: parser.error('run requires a frozen plan name')
        if not report['ready']: raise ValueError('Preflight not ready; no motor writes made')
        canonical = read(ROOT/'handoff/canonical_intervals.json')['motors']
        # The recorded preparation route starts near the manually taught reference.
        # A boxed/transported arbitrary hand pose has no validated automatic route.
        for row in report['motors']:
            key = str(row['motor_id']); reference = canonical[key]['reference_raw']
            reference += report['desired_native_delta_from_canonical_raw'][key]
            if abs(row['position_raw']-reference) > 5*4096/360:
                raise ValueError(f'ID{key}: bring torque-OFF hand near reference first; no automatic route from this pose')
        plan = ROOT/'home_plans'/f'{args.plan_name}.json'
        sys.argv = ['context_hand_session.py','--file',str(ROOT/SOURCE/'endpoints.json'),
                    '--wrist-kp','1280','--plan',str(plan),'--execute']
        runpy.run_path(str(ROOT/'context_hand_session.py'),run_name='__main__')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
