"""One enabled motor at a time: taught reference -> min -> max -> reference."""
from __future__ import annotations
import argparse, copy, hashlib, json, math, os, statistics, time
from datetime import datetime
from pathlib import Path
import control as c
import manual_endpoint_ui as teach

COMMON_RAM={80:2,82:2,84:2,88:2,90:2,100:2,108:4,112:4}
FULL_PHASES=('reference_start','minimum','maximum','reference_return')
ABDUCTION_IDS={5,6,12,13,14}

def audit_document(doc,settings):
 if doc.get('schema')!=1 or doc.get('kind')!='operator_taught_torque_off_endpoint_poses':raise ValueError('Wrong teaching format')
 if doc.get('bus_routing')!=settings['bus_routing'] or doc.get('coordinate_frame')!=settings.get('coordinate_frame'):
  raise ValueError('Teaching adapter/coordinate frame differs from current settings')
 order=[i for i,_,_ in teach.JOINTS]
 if doc.get('joint_order')!=order or set(doc.get('joints',{}))!=set(map(str,c.IDS)):raise ValueError('Need exact17 joint records')
 result={}
 for mid in order:
  joint=doc['joints'][str(mid)];points=joint['points']
  for key in ('min','max','neutral'):
   point=points.get(key)
   if point is None and key=='neutral':continue
   if not point or point.get('motor_id')!=mid or point.get('kind')!=key or not point.get('all17_off_confirmed'):raise ValueError(f'ID{mid}/{key}: capture missing')
   samples=point.get('samples',[]);context=point.get('all_motors_last_snapshot',{})
   if len(samples)<5 or set(context)!=set(map(str,c.IDS)):raise ValueError(f'ID{mid}/{key}: incomplete samples/context')
   if any(r['torque_enable'] or r['hardware_error'] for r in list(context.values())+samples):raise ValueError(f'ID{mid}/{key}: not all OFF/error0')
   values=[r['position_raw'] for r in samples]
   if any(type(x) is not int or not -1048575<=x<=1048575 for x in values) or max(values)-min(values)>6 or round(statistics.median(values))!=point['raw']:
    raise ValueError(f'ID{mid}/{key}: unstable/invalid raw capture')
  a,z=points['min']['raw'],points['max']['raw'];low,high=sorted((a,z))
  if not 2<=high-low<=180*c.TPD:raise ValueError(f'ID{mid}: unsupported captured span')
  neutral=points.get('neutral',{}).get('raw',round((a+z)/2))
  if not low<=neutral<=high:raise ValueError(f'ID{mid}: reference outside captured endpoints')
  result[mid]=dict(motor_id=mid,joint=joint['joint'],label=joint['label'],min_pose_raw=a,max_pose_raw=z,
   low_raw=low,high_raw=high,reference_raw=neutral,min_note=points['min'].get('note',''),max_note=points['max'].get('note',''))
 return result

class Axis:
 def __init__(self,mid,point,profile,wrist_profile,bus,folder,stop,speed,*,clock=time,phase_names=None):
  self.mid,self.point,self.profile,self.wrist_profile=mid,point,profile,wrist_profile
  self.bus,self.folder,self.stop,self.speed,self.clock=bus,Path(folder),Path(stop),speed,clock
  self.folder.mkdir();self.output=(self.folder/'motor_samples.jsonl').open('x',encoding='utf-8')
  self.port=bus.ports[next(name for name,binding in bus.settings['bus_routing'].items() if mid in binding['ids'])]
  self.packet=bus.packet;self.ram=dict(COMMON_RAM)
  if mid!=1:self.ram[102]=2
  self.saved={};self.expected={};self.owned=False;self.off=False;self.restore=[];self.rows=[];self.phases=[]
  self.last=None;self.current_bad=None;self.tracking_bad=None;self.pwm_bad=None;self.goal=None;self.seed=None;self.phase='prepare';self.seed_confirmation=None
  self.phase_names=tuple(FULL_PHASES if phase_names is None else phase_names)
  if not self.phase_names or len(set(self.phase_names))!=len(self.phase_names) or any(name not in FULL_PHASES for name in self.phase_names):raise ValueError('Invalid verification phases')
 def read(self,a,n=1,signed=False):
  value,comm,err=getattr(self.packet,f'read{n}ByteTxRx')(self.port,self.mid,a)
  if comm or err:raise RuntimeError(f'ID{self.mid} read{a}: {comm}/{err}')
  return value-(1<<(8*n)) if signed and value&(1<<(8*n-1)) else value
 def write(self,a,n,value):
  if a not in {*self.ram,64,116} or (self.mid==1 and a==102):raise RuntimeError('RAM-only selected-axis allowlist')
  comm,err=getattr(self.packet,f'write{n}ByteTxRx')(self.port,self.mid,a,value&((1<<(n*8))-1))
  if comm or err:raise RuntimeError(f'ID{self.mid} write{a}: {comm}/{err}')
 def health(self):
  if self.stop.exists():raise RuntimeError('Operator STOP')
  data,comm,err=self.packet.readTxRx(self.port,self.mid,64,83)
  if comm or err or len(data)!=83:raise RuntimeError(f'ID{self.mid}: feedback read error {comm}/{err}')
  now=self.clock.monotonic()
  if self.last is not None and now-self.last>.2:raise RuntimeError('Health gap >0.2s')
  self.last=now
  def g(a,n=1,signed=False):return int.from_bytes(bytes(data[a-64:a-64+n]),'little',signed=signed)
  pos=g(132,4,True);row=dict(monotonic_s=now,motor_id=self.mid,phase=self.phase,
   goal_raw=g(116,4,True),position_raw=pos,position_trajectory_raw=g(140,4,True),velocity_raw=g(128,4,True),
   pwm_raw=g(124,2,True),voltage_v=g(144,2)/10,temperature_c=g(146),torque_enable=g(64),hardware_error=g(70),
   kp=g(84,2),ki=g(82,2),kd=g(80,2))
  if self.mid==1:row['estimated_load_percent']=g(126,2,True)/10
  else:row['input_current_ma']=g(126,2,True)
  self.rows.append(row);self.output.write(json.dumps(row)+'\n');self.output.flush()
  if g(64)!=1 or g(70) or g(98):raise RuntimeError('Torque/hardware/watchdog fault')
  if any(g(a,n)!=self.expected[a] for a,n in self.ram.items()):raise RuntimeError('Control RAM readback mismatch')
  if abs(row['goal_raw']-self.goal)>2:raise RuntimeError('Goal Position readback mismatch')
  vmin,vmax=(6.5,13.) if self.mid==1 else (3.7,6.)
  if not vmin<=row['voltage_v']<=vmax or row['temperature_c']>=45:raise RuntimeError('Voltage/temperature stop')
  if not self.point['low_raw']-3*c.TPD<=pos<=self.point['high_raw']+3*c.TPD:raise RuntimeError('Actual outside taught bounds +3deg')
  if abs(self.goal-pos)>10*c.TPD:
   if self.tracking_bad is None:self.tracking_bad=now
   if now-self.tracking_bad>=1:raise RuntimeError('Following error >10deg for1s')
  else:self.tracking_bad=None
  if self.mid==1:
   if abs(row['estimated_load_percent'])>=80:raise RuntimeError('Wrist estimated load >=80%')
   if abs(row['pwm_raw'])>=.95*self.expected[100]:
    if self.pwm_bad is None:self.pwm_bad=now
    if now-self.pwm_bad>=.25:raise RuntimeError('Wrist PWM near cap for0.25s')
   else:self.pwm_bad=None
  elif abs(row['input_current_ma'])>=.9*self.expected[102]:
   if self.current_bad is None:self.current_bad=now
   if now-self.current_bad>=2:raise RuntimeError('Finger current near cap for2s')
  else:self.current_bad=None
  return row
 def motion(self,target,label):
  self.phase=label;first=self.health();origin=first['position_raw'];start=self.clock.monotonic();previous=start
  duration=max(.35,1.875*abs(target-origin)/c.TPD/self.speed);near=0;arrived=None;rows=[]
  while True:
   now=self.clock.monotonic();dt=now-previous
   if dt>.2:raise RuntimeError('Command gap >0.2s')
   u=min(1.,max(0.,(now-start)/duration));h=6*u**5-15*u**4+10*u**3;desired=round(origin+(target-origin)*h)
   step=max(1,min(int(12*c.TPD),math.ceil(self.speed*c.TPD*max(.001,dt))));lead=int(8*c.TPD)
   if target>=origin:value=max(self.goal,min(target,desired,first['position_raw']+lead,self.goal+step))
   else:value=min(self.goal,max(target,desired,first['position_raw']-lead,self.goal-step))
   if not self.point['low_raw']<=value<=self.point['high_raw']:raise RuntimeError('Command outside taught bounds')
   if value!=self.goal:self.write(116,4,value);self.goal=value
   previous=now;first=self.health();rows.append(first)
   okay=self.goal==target and abs(target-first['position_raw'])<=3*c.TPD
   near=near+1 if okay else 0
   if not okay:arrived=None
   if near>=3 and arrived is None:arrived=first['monotonic_s']
   if arrived is not None and okay and first['monotonic_s']-arrived>=.35:break
   if first['monotonic_s']-start>=duration+3:
    raise RuntimeError(f'{label}: arrival incomplete; target={target}, actual={first["position_raw"]}, shaft_error={abs(target-first["position_raw"])/c.TPD:.2f}deg')
   self.clock.sleep(.001)
  end=rows[-1]['monotonic_s'];tail=[r for r in rows if r['monotonic_s']>=end-.25]
  report=dict(phase=label,target_raw=target,actual_raw=rows[-1]['position_raw'],
   final_error_deg=abs(target-rows[-1]['position_raw'])/c.TPD,arrival_s=arrived-start,
   hold_span_deg=(max(r['position_raw'] for r in tail)-min(r['position_raw'] for r in tail))/c.TPD,
   min_voltage_v=min(r['voltage_v'] for r in rows),max_temperature_c=max(r['temperature_c'] for r in rows))
  if self.mid==1:report['peak_estimated_load_percent']=max(abs(r['estimated_load_percent']) for r in rows)
  else:report['peak_input_current_ma']=max(abs(r['input_current_ma']) for r in rows)
  self.phases.append(report);print(f'  ID{self.mid} {label}: error={report["final_error_deg"]:.2f}deg, Vmin={report["min_voltage_v"]:.1f}',flush=True)
 def close(self):
  if self.owned:
   try:
    self.write(64,1,0);self.off=self.read(64)==0
    if not self.off or (self.read(10),self.read(11),self.read(20,4,True))!=(0,4 if self.mid==1 else 5,0):raise RuntimeError('Unsafe RAM restore')
    for a,v in self.saved.items():
     try:
      self.write(a,self.ram[a],v)
      if self.read(a,self.ram[a])!=v:raise RuntimeError('Readback differs')
     except BaseException as exc:self.restore.append(f'RAM{a}: {exc}')
   except BaseException as exc:self.restore.append(str(exc))
   try:self.write(64,1,0);self.off=self.read(64)==0
   except BaseException as exc:self.off=False;self.restore.append(f'Final OFF: {exc}')
  self.output.close()
 def run(self):
  error=None
  try:
   before=self.bus.frame();c.save_json(self.folder/'before_all17_off.json',{str(k):v for k,v in before.items()})
   mode=4 if self.mid==1 else 5;model=1060 if self.mid==1 else 1200
   if (self.read(0,2),self.read(10),self.read(11),self.read(20,4,True),self.read(64),self.read(70),self.read(98))!=(model,0,mode,0,0,0,0):raise RuntimeError('Initial model/mode/OFF/error mismatch')
   self.seed=self.read(132,4,True);self.goal=self.seed
   if not self.point['low_raw']<=self.seed<=self.point['high_raw']:raise RuntimeError('Current pose outside newly taught range; no startup motion')
   self.saved={a:self.read(a,n) for a,n in self.ram.items()};self.owned=True
   pid=self.wrist_profile['desired'] if self.mid==1 else self.profile['motor_pid'][str(self.mid)]
   self.expected={80:pid['kd'],82:pid['ki'],84:pid['kp'],88:0,90:0,100:min(708 if self.mid==1 else 885,self.read(36,2)),108:120,112:175}
   if self.mid!=1:self.expected[102]=min(1470,self.read(38,2))
   if self.expected[100]<1 or (self.mid!=1 and self.expected[102]<1):raise RuntimeError('Invalid EEPROM caps')
   for a,v in self.expected.items():self.write(a,self.ram[a],v)
   self.write(116,4,self.seed)
   actual_goal=self.read(116,4,True);actual_position=self.read(132,4,True)
   self.seed_confirmation=dict(expected_raw=self.seed,goal_readback_raw=actual_goal,position_readback_raw=actual_position,tolerance_raw=2)
   # Same2-tick Goal readback threshold used during motion. In the real
   # torque-OFF wrist capture, Goal and Present both alternate by1tick.
   if abs(actual_goal-self.seed)>2 or abs(actual_position-self.seed)>2:
    raise RuntimeError(f'Fresh seed not confirmed: expected={self.seed}, goal={actual_goal}, position={actual_position}')
   self.write(64,1,1);self.health()
   targets=dict(reference_start=self.point['reference_raw'],minimum=self.point['min_pose_raw'],maximum=self.point['max_pose_raw'],reference_return=self.point['reference_raw'])
   for label in self.phase_names:self.motion(targets[label],label)
  except BaseException as exc:error=f'{type(exc).__name__}: {exc}';print(f'  STOP ID{self.mid}: {error}',flush=True)
  finally:self.close()
  after=None
  try:after=self.bus.frame();c.save_json(self.folder/'after_all17_off.json',{str(k):v for k,v in after.items()})
  except BaseException as exc:self.restore.append(f'After17 read: {exc}')
  passed=error is None and self.off and not self.restore and after is not None and len(self.phases)==len(self.phase_names)
  result=dict(status='passed' if passed else 'failed',motor_id=self.mid,joint=self.point['joint'],
   error=error,phases=self.phases,all17_off_confirmed=after is not None,selected_off_confirmed=self.off,
   restore_errors=self.restore,original_control_ram=self.saved,seed_raw=self.seed,
   startup_seed_confirmation=self.seed_confirmation,
   expected_hardware=self.expected,other16_never_enabled=True,physical_joint_angle_measured=False,
   visual_collision_clearance_verified=False,
   verification_phases=self.phase_names,full_endpoint_roundtrip_verified=passed and self.phase_names==FULL_PHASES,
   actual_sample_hz=(len(self.rows)-1)/(self.rows[-1]['monotonic_s']-self.rows[0]['monotonic_s']) if len(self.rows)>1 else None)
  c.save_json(self.folder/'result.json',result);return result

def run(args,sdk,*,clock=time):
 settings,profile,wrist,poses,bounds=c.load_configuration();source=Path(args.file).resolve();doc=c.load_json(source)
 plan=audit_document(doc,settings);ids=args.ids or doc['joint_order']
 if len(set(ids))!=len(ids) or any(mid not in c.IDS for mid in ids):raise ValueError('Unique IDs1..17 required')
 if set(ids)&ABDUCTION_IDS and any(name in args.phases for name in ('minimum','maximum')):
  raise ValueError('Unheld abduction sweeps disabled after collision report. Prepare and hold neighboring joints with the collision-context controller first.')
 folder=c.ROOT/'logs'/datetime.now().strftime('%Y%m%d_manual_endpoints_replay_%H%M%S_%f');folder.mkdir()
 stop=folder/'STOP';bus=teach.ReadOnlyBus(settings,sdk);results=[];error=None;final=None
 inputs={}
 for name in ('verify_manual_endpoints.py','manual_endpoint_ui.py','control.py','settings.json',settings['finger_profile'],settings['wrist_profile']):
  data=(c.ROOT/name).read_bytes();dest=folder/'source_snapshots'/name;dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(data);inputs[name]=hashlib.sha256(data).hexdigest()
 c.save_json(folder/'endpoints_snapshot.json',doc)
 c.save_json(folder/'plan.json',dict(ids=ids,points=plan,speed_deg_s=args.speed,source_file=str(source),
  source_sha256=hashlib.sha256(source.read_bytes()).hexdigest(),input_sha256=inputs,one_motor_enabled_at_a_time=True,verification_phases=args.phases,
  new_bounds_automatically_applied_to_normal_control=False))
 c.save_json(c.ROOT/'active_session.json',dict(pid=os.getpid(),stop_file=str(stop),folder=str(folder),kind='manual_endpoint_single_axis_verification'))
 try:
  before=bus.open();c.save_json(folder/'before.json',before)
  for index,mid in enumerate(ids,1):
   if stop.exists():raise RuntimeError('Operator STOP')
   print(f'[{index}/{len(ids)}] {plan[mid]["joint"]} / ID{mid}: '+ ' -> '.join(args.phases),flush=True)
   c.save_json(folder/'progress.json',dict(status='running',index=index,total=len(ids),motor_id=mid,completed=results))
   axis=Axis(mid,plan[mid],profile,wrist,bus,folder/f'{index:02d}_ID{mid}',stop,args.speed,clock=clock,phase_names=args.phases)
   result=axis.run();results.append(result)
   c.save_json(folder/'progress.json',dict(status='between_axes' if result['status']=='passed' else 'failed',index=index,total=len(ids),motor_id=mid,completed=results))
   if result['status']!='passed':error=result['error'] or 'Axis OFF/restore/validation failure';break
 except BaseException as exc:error=f'{type(exc).__name__}: {exc}';print(error,flush=True)
 finally:
  try:final=bus.frame();c.save_json(folder/'final_all17_off.json',{str(k):v for k,v in final.items()})
  except BaseException as exc:error=error or f'Final17 read: {exc}'
  bus.close();(c.ROOT/'active_session.json').unlink(missing_ok=True)
 passed=error is None and len(results)==len(ids) and all(r['status']=='passed' for r in results) and final is not None
 report=dict(status='passed' if passed else 'failed',error=error,requested_motor_ids=ids,axes=results,
  passed_motor_ids=[r['motor_id'] for r in results if r['status']=='passed'],
  endpoint_roundtrip_passed_motor_ids=[r['motor_id'] for r in results if r['full_endpoint_roundtrip_verified']],verification_phases=args.phases,
  not_tested_motor_ids=[mid for mid in ids if mid not in {r['motor_id'] for r in results}],
  all17_off_confirmed=final is not None,source_file=str(source),new_limits_applied_to_normal_control=False)
 c.save_json(folder/'result.json',report);print('Result: '+str(folder),flush=True);print(f'Passed IDs={report["passed_motor_ids"]}; All17 OFF={report["all17_off_confirmed"]}',flush=True)
 return 0 if passed else 1

def main():
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--file',required=True,type=Path)
 parser.add_argument('--ids',nargs='+',type=int);parser.add_argument('--speed',type=float,default=120)
 parser.add_argument('--phases',nargs='+',choices=FULL_PHASES,default=list(FULL_PHASES))
 parser.add_argument('--execute',action='store_true');args=parser.parse_args()
 if len(set(args.phases))!=len(args.phases):parser.error('phases must be unique')
 if not math.isfinite(args.speed) or not 1<=args.speed<=120:parser.error('speed1..120deg/s')
 settings,*_=c.load_configuration();points=audit_document(c.load_json(args.file),settings)
 if not args.execute:print(json.dumps(dict(mode='plan_only_no_ports',points=points),ensure_ascii=False,indent=2));return 0
 import dynamixel_sdk
 with c.session_lock():return run(args,dynamixel_sdk)

if __name__=='__main__':raise SystemExit(main())
