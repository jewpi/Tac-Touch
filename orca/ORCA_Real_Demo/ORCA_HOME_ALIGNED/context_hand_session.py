"""Hold17 axes and execute explicitly queued, bounded clearance/test stages."""
from __future__ import annotations
import argparse,copy,json,math,os,sys,time
from datetime import datetime
from pathlib import Path
import control as c
import verify_manual_endpoints as teaching

def command_bounds(points,constraints):
 bounds={mid:dict(min_raw=p['low_raw'],max_raw=p['high_raw']) for mid,p in points.items()}
 wrist=constraints['wrist']
 if not wrist.get('operator_confirmed_physical_end'):raise ValueError('Wrist physical-end observation required')
 bounds[1]['min_raw']=max(bounds[1]['min_raw'],wrist['minimum_new_inward_goal_raw'])
 return bounds

def install_goal_guards(fingers,wrist,bounds):
 original_f=fingers.write;original_w=wrist.set_goal
 def checked_f(address,size,values):
  if address==116:
   if size!=4:raise ValueError('Goal Position size')
   for mid,value in values.items():
    if type(value) is not int or not bounds[mid]['min_raw']<=value<=bounds[mid]['max_raw']:raise ValueError(f'ID{mid}: command outside taught/observed interval')
  return original_f(address,size,values)
 def checked_w(value,**kwargs):
  if type(value) is not int or not bounds[1]['min_raw']<=value<=bounds[1]['max_raw']:raise ValueError('Wrist command beyond observed physical-end interval')
  return original_w(value,**kwargs)
 fingers.write=checked_f;wrist.set_goal=checked_w

def validate_command(command,current,bounds):
 if type(command.get('seq')) is not int or command['seq']<1:raise ValueError('Positive integer sequence required')
 if command.get('action')=='stop':return None
 if not isinstance(command.get('changes'),dict):raise ValueError('Explicit changes mapping required')
 target=dict(current)
 for key,value in command['changes'].items():
  if not isinstance(key,str) or key not in {str(i) for i in c.IDS}:raise ValueError('Unknown motor ID')
  mid=int(key)
  if type(value) is not int or not bounds[mid]['min_raw']<=value<=bounds[mid]['max_raw']:raise ValueError(f'ID{mid}: goal outside command interval')
  target[mid]=value
 c.validate_pose({str(k):v for k,v in target.items()},bounds)
 speed=command.get('speed_deg_s',60);hold=command.get('hold_s',.8)
 if type(speed) not in (int,float) or not math.isfinite(speed) or not 1<=speed<=120:raise ValueError('Stage speed1..120 required')
 if type(hold) not in (int,float) or not math.isfinite(hold) or not 0<=hold<=5:raise ValueError('Stage hold0..5 required')
 return target

def main():
 parser=argparse.ArgumentParser(description=__doc__)
 parser.add_argument('--file',required=True,type=Path);parser.add_argument('--wrist-kp',type=int,default=640)
 parser.add_argument('--plan',type=Path,help='Explicit finite command list ending in stop; no wait between stages')
 parser.add_argument('--execute',action='store_true');args=parser.parse_args()
 if not 640<=args.wrist_kp<=1920:parser.error('Candidate wrist P640..1920')
 settings,profile,wrist,poses,_=c.load_configuration();source=args.file.resolve();document=c.load_json(source)
 points=teaching.audit_document(document,settings);constraint_path=source.with_name('collision_context_constraints.json');constraints=c.load_json(constraint_path)
 bounds=command_bounds(points,constraints)
 if not args.execute:print(json.dumps(dict(mode='plan_only_no_ports',bounds=bounds,wrist_kp=args.wrist_kp),indent=2));return 0
 c.verify_runtime(settings)
 sys.path[:0]=[str(c.ROOT/settings['runtime_dir']),str(c.ROOT/settings['runtime_dir']/'scripts')]
 from runtime import HandSession
 class ContextSession(HandSession):
  def construct(self):
   super().construct();install_goal_guards(self.fingers,self.wrist,bounds)
   # Validate the canonical pinned baseline in make_plan first, then apply
   # this session's explicitly bounded RAM-only P candidate before prepare.
   self.wrist.plan['ram_settings']['kp']=args.wrist_kp
   saved_plan=c.load_json(self.folder/'plan.json');saved_plan['wrist_plan']=copy.deepcopy(self.wrist.plan)
   saved_plan['wrist_ram_candidate_kp']=args.wrist_kp;c.save_json(self.folder/'plan.json',saved_plan)
 # Feedback may fluctuate/overshoot by <=3shaft degrees; every outgoing
 # Goal Position is separately restricted to the exact taught command range.
 feedback={mid:dict(min_raw=b['min_raw']-math.ceil(3*c.TPD),max_raw=b['max_raw']+math.ceil(3*c.TPD)) for mid,b in bounds.items()}
 wrist=copy.deepcopy(wrist)
 with c.session_lock():
  before,_=c.inspect_bus(settings);c.validate_pose({str(r['motor_id']):r['position_raw'] for r in before},bounds)
  planned=c.load_json(args.plan) if args.plan else None
  if planned is not None:
   if not isinstance(planned,list) or not planned or planned[-1].get('action')!='stop':raise ValueError('Finite plan must end in stop')
   current={r['motor_id']:r['position_raw'] for r in before};previous_sequence=0
   for command in planned:
    target=validate_command(command,current,bounds)
    if command['seq']<=previous_sequence:raise ValueError('Plan sequence order')
    previous_sequence=command['seq']
    if target is None:
     if command is not planned[-1]:raise ValueError('Stop must be last')
    else:current=target
  folder=c.ROOT/'logs'/datetime.now().strftime('%Y%m%d_context_retest_%H%M%S_%f');folder.mkdir();inbox=folder/'inbox';inbox.mkdir();(folder/'processed').mkdir()
  ctl=ContextSession(settings,profile,wrist,feedback,folder,60);ctl.poses=poses
  c.save_json(folder/'context_plan.json',dict(command_bounds=bounds,feedback_bounds=feedback,manual_source=str(source),
   collision_constraints=constraints,candidate_wrist_pid=dict(kp=args.wrist_kp,ki=wrist['desired']['ki'],kd=wrist['desired']['kd']),
   other_axes_held_during_selected_axis_test=True,previous_named_pose_execution_not_used=True))
  if planned is not None:
   c.save_json(folder/'finite_commands.json',planned)
   for command in planned:c.save_json(inbox/f'{command["seq"]:04d}.json',command)
  c.save_json(c.ROOT/'active_session.json',dict(pid=os.getpid(),stop_file=str(ctl.stop),folder=str(folder),kind='collision_context_hand_session',inbox=str(inbox)))
  status='completed';error=None;last_seq=0;start=time.monotonic();last_command=start;commands=[]
  try:
   ctl.prepare();c.save_json(folder/'ready.json',dict(status='holding_fresh_current_pose',timestamp_utc=teaching.teach.utc(),command_bounds=bounds))
   print('HOLD READY: '+str(folder),flush=True)
   while not ctl.stop.exists():
    ctl.health();now=time.monotonic()
    if now-start>900 or now-last_command>180:raise RuntimeError('Context session idle/lifetime timeout')
    files=sorted(inbox.glob('*.json'))
    if not files:time.sleep(.001);continue
    path=files[0];command=c.load_json(path);path.replace(folder/'processed'/path.name)
    if command.get('seq',0)<=last_seq:raise ValueError('Duplicate/out-of-order command')
    current={**ctl.fingers.goals,1:ctl.wrist.goal};target=validate_command(command,current,bounds);last_seq=command['seq'];last_command=now
    if target is None:ctl.stop.touch();break
    label=str(command.get('label',f'context_stage_{last_seq}'))
    ctl.speed=command.get('speed_deg_s',60)
    print(f'STAGE {last_seq}: {label}',flush=True)
    if target!=current:ctl.move_stage(label,target)
    hold_start=time.monotonic()
    while time.monotonic()-hold_start<command.get('hold_s',.8):ctl.health();time.sleep(.001)
    actual=ctl.health()
    report=dict(seq=last_seq,label=label,goals_raw=target,actual_raw=actual,
     shaft_errors_deg={i:abs(target[i]-actual[i])/c.TPD for i in c.IDS},timestamp_utc=teaching.teach.utc(),all17_holding=True)
    commands.append(report);c.save_json(folder/f'stage_{last_seq:03d}_ready.json',report);last_command=time.monotonic()
    print(f'STAGE READY {last_seq}',flush=True)
  except BaseException as exc:status='failed';error=f'{type(exc).__name__}: {exc}';print(error,flush=True)
  finally:
   result=ctl.cleanup(status,error)
   if not result['all17_off_confirmed']:
    rows,off_errors=c.inspect_bus(settings,release=True)
    result['fallback_release_errors']=off_errors;result['all17_off_confirmed']=len(rows)==17 and not off_errors
   result['context_commands']=commands;result['last_command_seq']=last_seq
   result['all_endpoints_verified']=False
   c.save_json(folder/'result.json',result);(c.ROOT/'active_session.json').unlink(missing_ok=True)
  return 0 if result['status']=='completed' and result['all17_off_confirmed'] else 1

if __name__=='__main__':raise SystemExit(main())
