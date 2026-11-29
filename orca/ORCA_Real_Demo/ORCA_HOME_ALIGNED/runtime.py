"""Three-bus coordinator using the existing tested finger/wrist transports."""
from __future__ import annotations
import contextlib, copy, hashlib, io, json, math, queue, threading, time
from pathlib import Path
import hold_finger_torque as hold
import probe_wrist_endpoint as wrist_base
from control import ROOT, IDS, TPD, route, save_json, validate_pose
from dual_finger_bus import TransientReadError

FINGER_IDS = tuple(range(2, 18))
HEALTH_TIMEOUT_S = .2
MAX_CONSECUTIVE_RX_ERRORS = 3

def motion_progress(mid, u, coordination=None):
    """C2 curves sharing one finish time; opening reverses the closing path."""
    u=max(0.,min(1.,u))
    h=6*u**5-15*u**4+10*u**3
    if coordination == 'closing':
        if mid == 6: return 1-(1-h)**2
        if mid in (7,8,9): return h*h
    if coordination == 'opening':
        if mid == 6: return h*h
        if mid in (7,8,9): return 1-(1-h)**2
    return h

class Fingers(hold.AllFingerHold):
    def __init__(self, *args, bounds, **kwargs):
        self.bounds = bounds
        super().__init__(*args, **kwargs)
    def write(self, address, size, values):
        if address not in (64,116) and not self.closed:
            save_json(self.folder/'original_ram.json', [dict(motor_id=mid,address=a,size=s,value=v)
                for (mid,a,s),v in self.originals.items()])
        if address == 116:
            for mid, value in values.items():
                if not self.bounds[mid]['min_raw'] <= value <= self.bounds[mid]['max_raw']:
                    raise RuntimeError(f'ID{mid}: target outside saved bounds')
        if address == 64 and any(values.values()):
            rows = (self.last_snapshot or {}).get('motors', [])
            if len(rows) != 16 or {r['motor_id'] for r in rows} != set(FINGER_IDS) or any(r['torque_enable'] for r in rows):
                raise RuntimeError('Need fresh complete16-motor OFF snapshot before ON')
            for r in rows:
                mid = r['motor_id']
                if not self.bounds[mid]['min_raw'] <= r['present_position_raw'] <= self.bounds[mid]['max_raw']:
                    raise RuntimeError(f'ID{mid}: current position outside saved bounds; check power-cycle coordinates')
        return super().write(address, size, values)
    def check_sampled_current(self, rows):
        if sum(abs(r['present_current_ma']) for r in rows) >= 10800:
            raise RuntimeError('Two finger supplies: sampled current sum >=10800mA')
        for name, ids in hold.base.source.ROUTES:
            if sum(abs(r['present_current_ma']) for r in rows if r['motor_id'] in ids) >= 5400:
                raise RuntimeError(f'{name}: sampled current sum >=5400mA')
    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            if self.opened:
                safe = False
                try:
                    self.write(64,1,dict.fromkeys(FINGER_IDS,0))
                    self.off_confirmed = all(self.read_one(mid,64,1) == 0 for mid in FINGER_IDS)
                    self.port.off_confirmed = self.off_confirmed
                    safe = self.off_confirmed
                    for mid in FINGER_IDS:
                        if (self.read_one(mid,10,1),self.read_one(mid,11,1),self.read_one(mid,20,4)) != (0,5,0):
                            safe = False
                            self.restore_errors.append(f'ID{mid}: unsafe configuration, RAM restoration skipped')
                except BaseException as exc:
                    safe = False
                    self.restore_errors.append(f'OFF/configuration: {exc}')
                if safe:
                    # Exact original values only; a latched fault still forbids goals and ON.
                    self.port.restore_values = dict(self.originals)
                    for (mid,address,size),value in self.originals.items():
                        try:
                            self.write(address,size,{mid:value})
                            if self.read_one(mid,address,size) != value:
                                raise RuntimeError('readback differs')
                        except BaseException as exc:
                            self.restore_errors.append(f'ID{mid} RAM{address}: {exc}')
                    self.port.restore_values = {}
                try:
                    self.write(64,1,dict.fromkeys(FINGER_IDS,0))
                    self.off_confirmed = all(self.read_one(mid,64,1) == 0 for mid in FINGER_IDS)
                except BaseException as exc:
                    self.off_confirmed = False
                    self.restore_errors.append(f'final OFF: {exc}')
        finally:
            try:
                self.port.closePort()
            finally:
                if self.events:
                    self.events.close()
                self.phase = 'OFF' if self.off_confirmed else 'OFF_UNCONFIRMED'

class Wrist(wrist_base.WristProbe):
    def __init__(self, *args, bounds, **kwargs):
        self.bounds = bounds
        self.pose_error_since = None
        self.recover_health_reads = False
        super().__init__(*args, **kwargs)
    def block(self, address, length):
        method = getattr(self.packet,'readTxRx',None)
        if not callable(method):
            return None
        data,comm,error = method(self.port,1,address,length)
        self.trace.append(dict(operation='read_block',address=address,length=length,received_length=len(data),
                               comm=comm,error=error,monotonic_s=self.clock()))
        if comm != self.sdk.COMM_SUCCESS or error or len(data) != length:
            if self.recover_health_reads and not error and (
                    comm in (self.sdk.COMM_RX_TIMEOUT,self.sdk.COMM_RX_CORRUPT) or
                    (comm == self.sdk.COMM_SUCCESS and len(data) != length)):
                raise TransientReadError(f'wrist block{address}: SDK{comm}, length{len(data)}/{length}')
            raise wrist_base.WristFault(f'block{address}: SDK{comm}, packet{error}, length{len(data)}/{length}')
        return data
    def write(self, address, size, value, *, cleanup=False):
        if address not in (64,116) and not cleanup:
            save_json(self.folder/'original_ram.json', [dict(address=a,size=s,value=v)
                for (a,s),v in self.originals.items()])
        return super().write(address,size,value,cleanup=cleanup)
    def check(self, value):
        if not self.bounds['min_raw'] <= value <= self.bounds['max_raw']:
            raise RuntimeError('Wrist outside provisional bounds; check power-cycle coordinates')
    def health(self, torque):
        row = super().health(torque)
        self.check(row['present_position_raw'])
        if torque and abs(row['goal_position_raw']-row['present_position_raw'])/TPD > 10:
            if self.pose_error_since is None:
                self.pose_error_since = self.clock()
            if self.clock()-self.pose_error_since >= 1:
                raise RuntimeError('Wrist following error >10deg for1s')
        else:
            self.pose_error_since = None
        return row
    def set_goal(self, value, **kwargs):
        self.check(value)
        return super().set_goal(value, **kwargs)

def discard_failed_receive_data(fingers, wrist):
    """Called only after the parallel readers have joined; never transmits a target."""
    with fingers.sdk._read_gate:
        fingers.reader.valid = False
        fingers.port._wide_mode_cache = None
        # Let the longest remaining status train settle before purging native RX.
        time.sleep(.035)
        for physical in (*fingers.port.ports.values(), wrist.port):
            physical.ser.reset_input_buffer()


class HandSession:
    def __init__(self, settings, profile, wrist_profile, bounds, folder, speed):
        self.settings,self.profile,self.wrist_profile,self.bounds = settings,profile,wrist_profile,bounds
        self.folder,self.speed = Path(folder),speed
        self.stop = self.folder/'STOP'
        self.fingers,self.wrist = None,None
        self.commands = queue.Queue()
        self.samples = None
        self.last_pose = None
        self.poses = None
        self.phase = 'PREPARING'
        self.moves = []
        self.last_full_health = None
        self.communication_pause_s = 0.
        self.communication = dict(total_errors=0,consecutive_errors=0,max_consecutive_errors=0,
                                  recoveries=0,timeout_s=HEALTH_TIMEOUT_S,stop_after_errors=MAX_CONSECUTIVE_RX_ERRORS)
    def construct(self):
        import dynamixel_sdk
        from serial.tools import list_ports
        fdir,wdir = self.folder/'fingers',self.folder/'wrist'
        fdir.mkdir(); wdir.mkdir()
        snapshots=self.folder/'source_snapshots';snapshots.mkdir()
        inputs={'control.py','runtime.py','replay_taught_open.py','context_hand_session.py','settings.json',self.settings['finger_profile'],self.settings['wrist_profile'],self.settings['poses_file'],'vendor/manifest.json',
                'vendor/scripts/dual_finger_bus.py','vendor/scripts/dual_finger_parallel_bus.py','vendor/scripts/dual_finger_wide_health_bus.py','vendor/scripts/hold_finger_torque.py'}
        for name in ('idle','open','fist'):
            source=self.poses[name].get('source')
            if source:
                path=Path(source)
                if not path.is_absolute():path=ROOT/path
                if path.resolve().is_relative_to(ROOT.resolve()):inputs.add(path.relative_to(ROOT).as_posix())
        hashes={}
        for name in sorted(inputs):
            data=(ROOT/name).read_bytes();dest=snapshots/name;dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(data)
            hashes[name]=hashlib.sha256(data).hexdigest()
        save_json(self.folder/'input_manifest.json',hashes)
        # These are a hash-locked copy of the complete measured profile. Runtime
        # does not depend on the old laptop's absolute evidence-file paths.
        pids = {int(k):v for k,v in self.profile['motor_pid'].items()}
        plan = dict(kind='Myorcacmd_17_motor_named_poses',wrist_used=False,
                    expected_hardware={str(mid):dict(**pid,ff1=0,ff2=0,goal_pwm=885,
                    profile_velocity=175,profile_acceleration=120) for mid,pid in pids.items()})
        sdk = hold.make_diagnostic_sdk(dynamixel_sdk,memberships=dict(hold.base.source.ROUTES))
        self.fingers = Fingers(sdk,plan,fdir,self.stop,bounds=self.bounds)
        wplan = wrist_base.make_plan(self.wrist_profile,direction='both',travel_deg=170,speed_deg_s=20,repeats=1,
                                    experimental_max_voltage=self.settings['wrist_voltage_max_v'])
        wplan['ram_settings'].update(profile_velocity=175,profile_acceleration=120)
        self.wrist = Wrist(self.wrist_profile,wplan,dynamixel_sdk,{p.device:p.serial_number for p in list_ports.comports()},
                           wdir,self.stop,bounds=self.bounds[1])
        save_json(self.folder/'plan.json',dict(finger_plan=plan,wrist_plan=wplan,settings=self.settings,poses=self.poses,
                                              communication_policy=self.communication,collision_free_combined_poses_verified=False))
    def prepare(self):
        self.construct()
        self.samples = (self.folder/'hand_samples.jsonl').open('x',encoding='utf-8')
        with (self.folder/'startup_console.log').open('w',encoding='utf-8') as output, contextlib.redirect_stdout(output):
            self.fingers.prepare()
            self.wrist.prepare()
        self.phase = 'HOLD'
        self.health()
        print('17 motors ready: holding current pose. idle / fist / open / off; Ctrl+C releases all17.',flush=True)
    def health(self):
        started = time.monotonic()
        anchor = self.last_full_health if self.last_full_health is not None else started
        while True:
            self.fingers.poll(); self.wrist.poll()
            if time.monotonic()-anchor >= HEALTH_TIMEOUT_S:
                raise RuntimeError('Complete17-axis feedback gap exceeded0.2s')
            self.fingers.port.recover_health_reads = self.wrist.recover_health_reads = True
            try:
                positions,event = self._sample_health()
            except TransientReadError as exc:
                now = time.monotonic()
                self.communication['total_errors'] += 1
                self.communication['consecutive_errors'] += 1
                count = self.communication['consecutive_errors']
                self.communication['max_consecutive_errors'] = max(count,self.communication['max_consecutive_errors'])
                record = dict(monotonic_s=now,error=str(exc),consecutive_errors=count,feedback_age_s=now-anchor,
                              action='hold_last_targets_no_path_advance')
                with (self.folder/'communication_events.jsonl').open('a',encoding='utf-8') as output:
                    output.write(json.dumps(record)+'\n')
                if count >= MAX_CONSECUTIVE_RX_ERRORS:
                    raise RuntimeError('3 consecutive17-axis RX failures') from exc
                if now-anchor >= HEALTH_TIMEOUT_S:
                    raise RuntimeError('Complete17-axis feedback gap exceeded0.2s') from exc
                discard_failed_receive_data(self.fingers,self.wrist)
                time.sleep(.001)
                continue
            finally:
                self.fingers.port.recover_health_reads = self.wrist.recover_health_reads = False
            now = time.monotonic()
            if now-anchor >= HEALTH_TIMEOUT_S:
                raise RuntimeError('Complete17-axis feedback gap exceeded0.2s; late cohort rejected')
            if self.communication['consecutive_errors']:
                self.communication_pause_s += now-started
                self.communication['recoveries'] += 1
            self.communication['consecutive_errors'] = 0
            self.last_full_health = now
            self.samples.write(json.dumps(event)+'\n'); self.samples.flush()
            return positions
    def _sample_health(self):
        positions = self.fingers.health(1)
        for row in self.fingers.last_snapshot['motors']:
            mid=row['motor_id']
            for name,address,size,bits in (('present_velocity_raw',128,4,32),('present_pwm_raw',124,2,16),
                                           ('velocity_trajectory_raw',136,4,32),('position_trajectory_raw',140,4,32)):
                row[name]=hold.base.signed(self.fingers.reader.getData(mid,address,size),bits)
        wrist = self.wrist.health(1)
        positions[1] = wrist['present_position_raw']
        validate_pose({str(k):v for k,v in positions.items()},self.bounds)
        event = dict(monotonic_s=time.monotonic(),phase=self.phase,pose=self.last_pose,
                     fingers=self.fingers.last_snapshot,wrist=wrist)
        return positions,event
    def move_stage(self, label, target, coordination=None):
        self.phase = label
        self.fingers.phase = 'POSE_MOVE'
        self.wrist.phase = 'POSE_MOVE'
        initial = {**self.fingers.goals,1:self.wrist.goal}
        delta = max(abs(target[i]-initial[i]) for i in IDS)/TPD
        #2.5 bounds the peak derivative of the shaped thumb curves. Keeping
        # a common duration respects the same120deg/s request for every axis.
        duration = max(.25,max((2.5 if coordination and i in (6,7,8,9) else 1.875)*abs(target[i]-initial[i])/TPD/self.speed for i in IDS))
        start = last = time.monotonic()
        near = 0
        while True:
            paused = self.communication_pause_s
            positions = self.health()
            pause_delta = self.communication_pause_s-paused
            start += pause_delta; last += pause_delta
            if pause_delta:
                near = 0
            now = time.monotonic()
            if now-last > .2:
                raise RuntimeError('Three-bus control gap exceeded0.2s')
            if now-start > duration+8:
                errors = {i:round(abs(target[i]-positions[i])/TPD,2) for i in IDS if abs(target[i]-positions[i])/TPD > 3}
                raise RuntimeError(f'{label}: arrival incomplete; shaft errors(deg)={errors}')
            u = min(1.,(now-start)/duration)
            desired = {i:round(initial[i]+(target[i]-initial[i])*motion_progress(i,u,coordination)) for i in IDS}
            previous = {**self.fingers.goals,1:self.wrist.goal}
            step = min(12*TPD,self.speed*TPD*max(0,now-last))
            goals = {}
            for mid in IDS:
                low = max(math.ceil(previous[mid]-step),math.ceil(positions[mid]-8*TPD),self.bounds[mid]['min_raw'])
                high = min(math.floor(previous[mid]+step),math.floor(positions[mid]+8*TPD),self.bounds[mid]['max_raw'])
                if low > high:
                    raise RuntimeError(f'ID{mid}: lost bounded goal/actual tracking')
                goals[mid] = max(low,min(high,desired[mid]))
            fgoal = {i:goals[i] for i in FINGER_IDS}
            if fgoal != self.fingers.goals:
                self.fingers.write(116,4,fgoal); self.fingers.goals = fgoal
            if goals[1] != self.wrist.goal:
                self.wrist.set_goal(goals[1])
            complete = goals == target and all(abs(target[i]-positions[i])/TPD <= 3 for i in IDS)
            near = near+1 if complete else 0
            last = now
            if near >= 3:
                return
            time.sleep(.001)
    def move(self, name):
        if self.poses[name].get('execution_blocked_reason'):
            raise RuntimeError(self.poses[name]['execution_blocked_reason'])
        target = validate_pose(self.poses[name]['goals_raw'],self.bounds)
        current = {**self.fingers.goals,1:self.wrist.goal}
        idle = validate_pose(self.poses['idle']['goals_raw'],self.bounds)
        # A physically taught pose has its own coupled motor values. Do not
        # substitute isolated-axis endpoints as unmeasured waypoints.
        stages = [(name,target)] if self.poses[name].get('user_taught') else route(current,target,name,self.profile,idle=idle)
        fist = validate_pose(self.poses['fist']['goals_raw'],self.bounds)
        from_fist = self.last_pose == 'fist' or max(abs(current[i]-fist[i])/TPD for i in FINGER_IDS) <= 3
        coordination = 'closing' if name == 'fist' else 'opening' if from_fist else None
        for label, pose in stages:
            validate_pose({str(k):v for k,v in pose.items()},self.bounds)
            print(f'{name}: {label}',flush=True)
            self.move_stage(label,pose,coordination=coordination if len(stages)==1 else None)
        self.last_pose = name
        self.phase = 'HOLD'
        self.fingers.phase = 'POSE_HOLD'
        self.wrist.phase = 'POSE_HOLD'
        self.moves.append(dict(name=name,monotonic_s=time.monotonic(),goals_raw=target,coordination=coordination or 'standard_quintic'))
        print(f'POSE READY: {name}; torque stays ON until off/Ctrl+C.',flush=True)
    def input_loop(self):
        while True:
            try:
                value = input('orca> ').strip().lower()
            except (EOFError,KeyboardInterrupt):
                self.stop.touch(); return
            if value in ('off','q','quit','exit'):
                self.stop.touch(); return
            if value in ('idle','fist','open'):
                self.commands.put(value)
            elif value:
                print('Commands: idle / fist / open / off',flush=True)
    def cleanup(self, status, error, *, publish_result=True):
        faults = []
        for name, control in (('wrist',self.wrist),('fingers',self.fingers)):
            if control is None:
                continue
            try:
                control.close()
            except BaseException as exc:
                faults.append(f'{name}: {exc}')
            try:
                trace = control.sdk.trace if name == 'fingers' else control.trace
                save_json(self.folder/name/'bus_trace.json',trace)
            except BaseException as exc:
                faults.append(f'{name} trace persistence: {exc}')
        if self.samples:
            self.samples.close()
        off = bool(self.fingers and self.wrist and self.fingers.off_confirmed and self.wrist.off_confirmed)
        restore = {name:list(c.restore_errors) for name,c in (('fingers',self.fingers),('wrist',self.wrist)) if c}
        if not off or any(restore.values()) or faults:
            status = 'failed'
        result = dict(status=status,error=error,all17_off_confirmed=off,restore_errors=restore,cleanup_errors=faults,moves=self.moves,
                      communication=self.communication,communication_pause_s=self.communication_pause_s)
        if publish_result:
            save_json(self.folder/'result.json',result)
        print(f'Stopped. All17 torque OFF confirmed={off}; logs={self.folder}',flush=True)
        return result
    def run(self, poses, initial, hold_seconds):
        self.poses = poses
        status,error = 'completed',None
        result = None
        try:
            self.prepare()
            if initial:
                self.move(initial)
            if hold_seconds is None:
                threading.Thread(target=self.input_loop,daemon=True).start()
            start = time.monotonic()
            while hold_seconds is None or time.monotonic()-start < hold_seconds:
                self.health()
                try:
                    command = self.commands.get_nowait()
                except queue.Empty:
                    command = None
                if command:
                    self.move(command)
                time.sleep(.001)
        except (hold.base.source.tf.ReleaseRequested,wrist_base.OperatorStop,KeyboardInterrupt):
            status = 'operator_release'
        except BaseException as exc:
            status,error = 'failed',f'{type(exc).__name__}: {exc}'
            print(f'Stopped: {error}',flush=True)
        finally:
            result = self.cleanup(status,error)
        return 1 if result['status'] == 'failed' else 0
