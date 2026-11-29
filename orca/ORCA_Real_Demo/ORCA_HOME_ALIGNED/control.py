"""Named left-hand poses. No motor writes unless --execute or explicit off."""
from __future__ import annotations
import argparse, contextlib, errno, hashlib, json, math, os, queue, sys, threading, time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
IDS = set(range(1, 18))
FLEX = {2, 3, 4, 10, 11, 15, 16, 17}
ABDUCTION = {5, 12, 13, 14}
THUMB = {6, 7, 8, 9}
TPD = 4096 / 360

def load_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))

def save_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)

def verify_runtime(settings):
    vendor=ROOT/settings['runtime_dir']
    for name,digest in load_json(vendor/'manifest.json').items():
        if hashlib.sha256((vendor/name).read_bytes()).hexdigest()!=digest:
            raise ValueError(f'Runtime source changed: {name}')

def load_configuration():
    settings = load_json(ROOT / 'settings.json')
    for name, digest in settings.get('control_files_sha256', {}).items():
        if hashlib.sha256((ROOT/name).read_bytes()).hexdigest() != digest:
            raise ValueError(f'Control profile changed: {name}; revalidate the PID/settings before updating the hash')
    profile = load_json(ROOT / settings['finger_profile'])
    wrist = load_json(ROOT / settings['wrist_profile'])
    poses = load_json(ROOT / settings['poses_file'])
    bounds = {int(k): v for k, v in profile['operating_bounds_raw'].items()}
    bounds[1] = dict(zip(('min_raw', 'max_raw'), settings['wrist_bounds_raw']))
    if set(bounds) != IDS or set(profile['motor_pid']) != {str(i) for i in range(2, 18)}:
        raise ValueError('Need exactly17 bounds and16 finger PID values')
    for name in ('idle', 'fist', 'open'):
        validate_pose(poses[name]['goals_raw'], bounds)
    return settings, profile, wrist, poses, bounds

def validate_pose(value, bounds):
    pose = {int(k): v for k, v in value.items()}
    if len(value) != 17 or set(pose) != IDS:
        raise ValueError('Pose requires exactly motor IDs1..17')
    for mid, target in pose.items():
        if type(target) is not int or not bounds[mid]['min_raw'] <= target <= bounds[mid]['max_raw']:
            raise ValueError(f'ID{mid}: raw{target} outside saved bounds; check power-cycle coordinates')
    return pose

def route(start, destination, name, profile, *, idle=None):
    """Use the taught return pose for clearance, not unrelated loaded endpoints."""
    # A taught return pose must not require reaching unrelated joint endpoints.
    if name == 'idle' or max(abs(start[i] - destination[i]) for i in IDS) / TPD <= 3:
        return [(name, dict(destination))]
    mapping = {int(k): v for k, v in profile['joint_mapping'].items()}
    if idle is None:
        raise ValueError('A taught idle reference is required for fist/open transitions')
    stages = []
    current = dict(start)
    def stage(label, changes):
        previous = dict(current)
        current.update(changes)
        if current != previous:
            stages.append((label, dict(current)))
    # Release a folded thumb before opening the four fingers. A clearance
    # waypoint only releases flexion toward idle; it never adds flexion.
    release = lambda ids: {i: idle[i] if mapping[i]['direction']*(current[i]-idle[i]) > 0 else current[i] for i in ids}
    stage('엄지 풀기', release((7,8)))
    stage('준비자세 경유', release(FLEX))
    stage('엄지 바깥으로', {i: mapping[i]['joint_min_command_raw'] for i in (6,9)})
    stage('벌림 맞추기', {i: destination[i] for i in ABDUCTION})
    if name == 'fist':
        stage('네 손가락 굽히기', {i: destination[i] for i in FLEX})
        stage('엄지 끝마디 굽히기', {i: destination[i] for i in (7, 8)})
    stage(name, destination)
    return stages or [(name, dict(destination))]

def inspect_bus(settings, *, release=False):
    """Direct, pinned read-only capture, or explicitly requested emergency OFF."""
    import dynamixel_sdk as sdk
    from serial.tools import list_ports
    adapters = {p.device: p.serial_number for p in list_ports.comports()}
    rows, errors = [], []
    for name, binding in settings['bus_routing'].items():
        port = sdk.PortHandler(name)
        packet = sdk.PacketHandler(2.0)
        def read(mid, address, size, signed=False):
            v, comm, error = getattr(packet, f'read{size}ByteTxRx')(port, mid, address)
            if comm != sdk.COMM_SUCCESS or error:
                raise RuntimeError(f'{name}/ID{mid}/read{address}: {comm}/{error}')
            return v - (1 << (8 * size)) if signed and v & (1 << (8 * size - 1)) else v
        try:
            if adapters.get(name) != binding['adapter_serial']:
                raise RuntimeError(f'{name}: USB adapter mismatch/missing')
            if not port.openPort() or not port.setBaudRate(1000000):
                raise RuntimeError(f'{name}: port/baud failed')
            found, comm = packet.broadcastPing(port)
            expected = set(binding['ids'])
            if comm != sdk.COMM_SUCCESS or any(mid not in expected or value[0] != binding['model'] for mid, value in found.items()):
                raise RuntimeError(f'{name}: unexpected device/model')
            if set(found) != expected:
                if not release:
                    raise RuntimeError(f'{name}: missing IDs{sorted(expected-set(found))}')
                errors.append(f'{name}: missing IDs{sorted(expected-set(found))}')
            for mid in sorted(found):
                if release:
                    comm, error = packet.write1ByteTxRx(port, mid, 64, 0)
                    if comm != sdk.COMM_SUCCESS or error:
                        errors.append(f'ID{mid}: OFF write failed')
                row = dict(motor_id=mid, port=name, model_number=binding['model'], torque_enable=read(mid,64,1))
                if not release:
                    row.update(position_raw=read(mid,132,4,True), operating_mode=read(mid,11,1), drive_mode=read(mid,10,1),
                               homing_offset_raw=read(mid,20,4,True), hardware_error=read(mid,70,1))
                    if row['torque_enable'] or row['hardware_error'] or row['drive_mode'] or row['homing_offset_raw'] or row['operating_mode'] != (4 if mid == 1 else 5):
                        raise RuntimeError(f'ID{mid}: need OFF, error0, drive0, homing0 and correct mode')
                elif row['torque_enable']:
                    errors.append(f'ID{mid}: OFF not confirmed')
                rows.append(row)
        except Exception as exc:
            if not release:
                raise
            errors.append(str(exc))
        finally:
            port.closePort()
    if not release and {r['motor_id'] for r in rows} != IDS:
        raise RuntimeError('Incomplete17-motor capture')
    return rows, errors

class SessionBusy(RuntimeError):
    pass


@contextlib.contextmanager
def session_lock():
    import msvcrt

    with (ROOT/'session.lock').open('a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            if exc.errno != errno.EACCES:
                raise
            raise SessionBusy('Another Myorcacmd session is active; type commands there or run off') from exc
        try:
            # Byte 0 is locked. Readers may inspect the holder's PID after it.
            lock.truncate(1)
            lock.write(str(os.getpid()).encode('ascii'))
            lock.flush()
            yield
        finally:
            lock.truncate(1)
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def _process_alive(pid):
    import _winapi

    if type(pid) is not int or not 0 < pid <= 0xffffffff:
        return False
    try:
        handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
    except OSError as exc:
        if exc.winerror == 87:  # ERROR_INVALID_PARAMETER: PID no longer exists.
            return False
        raise
    try:
        return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
    finally:
        _winapi.CloseHandle(handle)


def _relay_stop(marker):
    try:
        with (ROOT/'session.lock').open('rb') as lock:
            lock.seek(1)
            owner = lock.read()
        active = load_json(marker)
        pid = active.get('pid') if isinstance(active, dict) else None
        if type(pid) is not int or owner != str(pid).encode('ascii') or not _process_alive(pid):
            return False
        Path(active['stop_file']).touch()
    except (FileNotFoundError, json.JSONDecodeError, KeyError, TypeError):
        return False
    return True


def stop_or_release(settings, *, ports=contextlib.nullcontext):
    marker = ROOT/'active_session.json'
    deadline = time.monotonic() + 1
    while True:
        try:
            with session_lock():
                # The lock is held across USB identification, OFF and torque readback.
                with ports():
                    rows, errors = inspect_bus(settings, release=True)
                try:
                    marker.unlink(missing_ok=True)
                except OSError as exc:
                    print(f'Could not remove stale session marker: {exc}', file=sys.stderr)
                confirmed = (len(rows) == len(IDS) and {r['motor_id'] for r in rows} == IDS
                             and all(r['torque_enable'] == 0 for r in rows) and not errors)
                print(json.dumps(dict(status='direct_off', all17_off_confirmed=confirmed, errors=errors),
                                 ensure_ascii=False))
                return int(not confirmed)
        except SessionBusy:
            if _relay_stop(marker):
                print('STOP requested; wait for controller cleanup/OFF confirmation.')
                return 0
            if time.monotonic() >= deadline:
                print('Session locked without a live STOP recipient; OFF unconfirmed.', file=sys.stderr)
                return 1
            # The lock holder may be publishing its marker or exiting.
            time.sleep(.05)

def main(argv=None):
    p = argparse.ArgumentParser(description='idle / fist / open; --execute starts motion; Ctrl+C releases all17')
    p.add_argument('command', nargs='?', choices=('idle','fist','open','list','capture','off'))
    p.add_argument('capture_name', nargs='?', choices=('idle','fist','open'))
    p.add_argument('--execute', action='store_true')
    p.add_argument('--speed', type=float, default=120, help='Motor-shaft peak speed1..120deg/s')
    p.add_argument('--hold-seconds', type=float, help='Release after this many seconds; default keeps holding')
    a = p.parse_args(argv)
    if not math.isfinite(a.speed) or not 1 <= a.speed <= 120:
        p.error('speed must be1..120deg/s')
    if a.hold_seconds is not None and (not math.isfinite(a.hold_seconds) or a.hold_seconds < 0):
        p.error('hold-seconds must be finite and nonnegative')
    if a.command == 'off':
        # Emergency release must also work when a pose/profile file is invalid.
        return stop_or_release(load_json(ROOT/'settings.json'))
    settings, profile, wrist, poses, bounds = load_configuration()
    if a.execute and a.command in ('idle','fist','open') and poses[a.command].get('execution_blocked_reason'):
        raise ValueError(poses[a.command]['execution_blocked_reason'])
    if a.command == 'capture':
        if not a.capture_name:
            p.error('use capture idle, capture fist, or capture open')
        with session_lock():
            rows, _ = inspect_bus(settings)
            goals = {str(r['motor_id']):r['position_raw'] for r in rows}
            validate_pose(goals, bounds)
            stamp = datetime.now().strftime('%Y%m%d_%H%M%S_%f')
            capture_path = Path('poses')/f'{a.capture_name}_capture_{stamp}.json'
            save_json(ROOT/capture_path,dict(timestamp_utc=datetime.now(timezone.utc).isoformat(),coordinate_frame=settings.get('coordinate_frame'),goals_raw=dict(goals),motors=rows,all17_off_confirmed=True))
            previous = {n:dict(poses[n]['goals_raw']) for n in ('idle','fist','open')}
            if a.capture_name != 'idle':
                goals['1'] = settings['wrist_common_pose_raw']
            poses[a.capture_name].update(goals_raw=goals,user_taught=True,combined_motion_verified=False,source=capture_path.as_posix())
            if a.capture_name == 'idle':
                settings['wrist_common_pose_raw'] = goals['1']
                for name in ('idle','fist','open'):
                    poses[name]['goals_raw']['1'] = goals['1']
                if not poses['fist'].get('user_taught'):
                    for mid in ('5','12','13','14','6','9'):
                        poses['fist']['goals_raw'][mid] = goals[mid]
                if not poses['open'].get('user_taught'):
                    for mid in ('13','14'):
                        poses['open']['goals_raw'][mid] = goals[mid]
                save_json(ROOT/'settings.json',settings)
            for name in ('idle','fist','open'):
                if name == a.capture_name or poses[name]['goals_raw'] != previous[name]:
                    if 'validation' in poses[name]:
                        poses[name].setdefault('validation_history',[]).append(poses[name].pop('validation'))
                    poses[name].update(combined_motion_verified=False,validation=dict(status='needs_replay_after_capture'))
                validate_pose(poses[name]['goals_raw'],bounds)
            save_json(ROOT/settings['poses_file'], poses)
        print(f'{a.capture_name}: saved17 current positions; no motion commanded.')
        return 0
    if a.command == 'list' or not a.execute:
        print(json.dumps(dict(mode='plan_only_no_ports',poses=poses,speed_deg_s=a.speed,wrist_common_raw=settings['wrist_common_pose_raw'],
                              runtime='--execute starts a live session; idle/fist/open switch, off/q exit',notes=['Check user_taught and combined_motion_verified for each pose.','User requested open: index/pinky spread, middle/ring abduction midpoint.']),ensure_ascii=False,indent=2))
        return 0
    with session_lock():
        verify_runtime(settings)
        rows, _ = inspect_bus(settings)
        validate_pose({str(r['motor_id']):r['position_raw'] for r in rows}, bounds)
        repo = ROOT/settings['runtime_dir']
        sys.path.insert(0, str(repo/'scripts'))
        sys.path.insert(0, str(repo))
        from runtime import HandSession
        folder = ROOT/'logs'/datetime.now().strftime('%Y%m%d_%H%M%S_%f')
        folder.mkdir()
        save_json(ROOT/'active_session.json',dict(pid=os.getpid(),stop_file=str(folder/'STOP'),folder=str(folder)))
        try:
            session = HandSession(settings,profile,wrist,bounds,folder,a.speed)
            return session.run(poses,a.command,a.hold_seconds)
        finally:
            (ROOT/'active_session.json').unlink(missing_ok=True)

if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
    except Exception as exc:
        print(f'Stopped: {exc}',file=sys.stderr)
        raise SystemExit(1)
