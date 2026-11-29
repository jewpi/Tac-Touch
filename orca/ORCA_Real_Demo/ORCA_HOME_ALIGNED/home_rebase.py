"""Create a new native-coordinate copy from a fresh read-only report; no SDK imports/writes."""
from __future__ import annotations
import argparse, hashlib, json, shutil
from datetime import datetime, timezone
from pathlib import Path
from home_control import ROOT, SOURCE, read, save

def shift_capture(value, delta):
    """Shift each selected sample AND every other motor's captured context by its own ID."""
    if isinstance(value, dict):
        mid = value.get('motor_id')
        if mid is not None and str(mid) in delta:
            for key in ('raw','position_raw','goal_position_raw','position_trajectory_raw'):
                if key in value and type(value[key]) is int: value[key] += delta[str(mid)]
        for child in value.values(): shift_capture(child,delta)
    elif isinstance(value,list):
        for child in value: shift_capture(child,delta)

def rebase(source, destination, report, *, mechanics_unchanged):
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if not mechanics_unchanged: raise ValueError('Mechanics must be unchanged; otherwise recapture endpoints')
    if destination.exists() or destination.is_relative_to(source):
        raise ValueError('Use a new sibling destination outside the source tree')
    if not (source/'home_package_manifest.json').is_file(): raise ValueError('Use the exported Windows package')
    from home_control import verify_package
    verify_package(source)
    if report.get('kind') != 'home_readonly_preflight' or not report.get('all17_off_confirmed') or report.get('problems'):
        raise ValueError('Need an error-free all17-OFF report')
    age = (datetime.now(timezone.utc)-datetime.fromisoformat(report['created_utc'])).total_seconds()
    if not 0 <= age <= 900: raise ValueError('Run a fresh check (report must be <15 minutes old)')
    expected = hashlib.sha256((source/'settings.json').read_bytes()).hexdigest()
    if report.get('settings_sha256') != expected: raise ValueError('Report belongs to different source settings')
    desired = report['desired_native_delta_from_canonical_raw']
    if set(desired) != set(map(str,range(1,18))) or any(type(v) is not int or v % 4096 for v in desired.values()):
        raise ValueError('Need exactly17 integer revolution offsets')
    # Recompute the report inference rather than trusting edited delta fields.
    from home_control import infer_frame
    old = read(source/'home_state.json')['native_delta_from_canonical_raw']
    recomputed = infer_frame(report['motors'],read(source/'handoff/canonical_intervals.json'),old)
    if recomputed['problems'] or recomputed['desired_native_delta_from_canonical_raw'] != desired:
        raise ValueError('Report offsets do not match captured positions')
    delta = {key:desired[key]-old.get(key,0) for key in desired}
    if not any(delta.values()): raise ValueError('No rebase required')
    def ignore(folder, names):
        # Preserve sim_real_link_20261104/logs: those are immutable replay data.
        skipped = {name for name in names if name in ('.venv','__pycache__','.pytest_cache') or name.endswith('.zip')}
        if Path(folder).resolve() == source:
            skipped.update(set(names) & {'logs','session.lock','active_session.json'})
        return skipped
    shutil.copytree(source,destination,ignore=ignore)
    settings = read(destination/'settings.json')
    frame = dict(name='home_native_'+datetime.now().strftime('%Y%m%d_%H%M%S'),
                 canonical_frame='powercycle_20261104',native_delta_from_canonical_raw=desired,
                 mechanics_unchanged_declared=True,operation='software_copy_only_no_hardware_writes')
    settings['coordinate_frame'] = frame
    settings['wrist_bounds_raw'] = [v+delta['1'] for v in settings['wrist_bounds_raw']]
    settings['wrist_common_pose_raw'] += delta['1']
    profile_path = destination/settings['finger_profile']; profile = read(profile_path)
    for key, bound in profile['operating_bounds_raw'].items():
        bound['min_raw'] += delta[key]; bound['max_raw'] += delta[key]
    for key, joint in profile['joint_mapping'].items():
        for name in ('joint_min_command_raw','joint_max_command_raw'):
            if name in joint: joint[name] += delta[key]
    profile['command_coordinate_frame'] = frame
    profile['home_rebase_note'] = 'Operational bounds/mapping shifted; historical evidence remains in its original frame.'
    save(profile_path,profile)
    settings['control_files_sha256'][settings['finger_profile']] = hashlib.sha256(profile_path.read_bytes()).hexdigest()
    save(destination/'settings.json',settings)
    poses_path = destination/settings['poses_file']; poses = read(poses_path)
    for name in ('idle','open','fist'):
        for key in poses[name]['goals_raw']: poses[name]['goals_raw'][key] += delta[key]
        poses[name]['execution_blocked_reason'] = 'Legacy named pose not revalidated against new manual endpoints; use home_control.py frozen paths'
        poses[name]['combined_motion_verified'] = False
        poses[name]['validation'] = dict(status='blocked_legacy_pose',coordinate_frame=frame)
    save(poses_path,poses)
    endpoint_path = destination/SOURCE/'endpoints.json'; document = read(endpoint_path)
    shift_capture(document,delta); document['coordinate_frame'] = frame
    document['derived_copy_note'] = 'Samples and full motor contexts shifted together; immutable original under handoff/.'
    save(endpoint_path,document)
    constraints_path = endpoint_path.with_name('collision_context_constraints.json'); constraints = read(constraints_path)
    for key in ('observed_physical_inward_endpoint_raw','old_inward_goal_raw','minimum_new_inward_goal_raw'):
        constraints['wrist'][key] += delta['1']
    constraints['record_source'] = (SOURCE/'endpoints.json').as_posix()
    constraints['historical_evidence_coordinate_frame'] = 'powercycle_20261104'
    save(constraints_path,constraints)
    # Only the frozen, fully bounded entrypoint plans are executable in the handoff.
    for path in (destination/'home_plans').glob('*.json'):
        commands = read(path)
        for command in commands:
            for key in command.get('changes',{}): command['changes'][key] += delta[key]
        save(path,commands)
    save(destination/'home_state.json',dict(native_delta_from_canonical_raw=desired,coordinate_frame=frame,
        canonical_logs_and_display_model_unchanged=True,canonical_raw_formula='canonical_raw = native_raw - native_delta_from_canonical_raw[id]'))
    save(destination/'handoff/rebase_receipt.json',dict(source=str(source),delta_applied_this_copy_raw=delta,
        input_report=report,no_hardware_writes=True,mechanical_recalibration_claimed=False))
    files = {p.relative_to(destination).as_posix():hashlib.sha256(p.read_bytes()).hexdigest()
             for p in destination.rglob('*') if p.is_file() and p.name!='home_package_manifest.json'}
    save(destination/'home_package_manifest.json',files)
    return destination

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--report',type=Path,default=ROOT/'logs/home_preflight.json')
    parser.add_argument('--destination',type=Path,required=True)
    parser.add_argument('--mechanics-unchanged',action='store_true')
    args=parser.parse_args()
    result=rebase(ROOT,args.destination,read(args.report),mechanics_unchanged=args.mechanics_unchanged)
    print(f'Created {result}. Run setup.ps1 and home_control.py check in that new folder before motion.')
if __name__=='__main__': main()
