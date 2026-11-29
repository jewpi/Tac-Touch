"""Read-only, torque-OFF manual teaching of all17 motor endpoint poses."""
from __future__ import annotations
import argparse, copy, csv, hashlib, json, os, queue, statistics, threading, time
from datetime import datetime, timezone
from pathlib import Path
import tkinter as tk
from tkinter import ttk, messagebox
import control as c
from home_control import port_aliases

JOINTS = (
 (1,'wrist','손목'),
 (9,'thumb_cmc','엄지 · 손바닥 기저부'),(6,'thumb_abd','엄지 · 벌림'),
 (7,'thumb_mcp','엄지 · MCP'),(8,'thumb_dip','엄지 · 끝마디'),
 (12,'index_abd','검지 · 벌림'),(11,'index_mcp','검지 · MCP'),(10,'index_pip','검지 · 끝마디'),
 (13,'middle_abd','중지 · 벌림'),(2,'middle_mcp','중지 · MCP'),(17,'middle_pip','중지 · 끝마디'),
 (14,'ring_abd','약지 · 벌림'),(15,'ring_mcp','약지 · MCP'),(16,'ring_pip','약지 · 끝마디'),
 (5,'pinky_abd','소지 · 벌림'),(4,'pinky_mcp','소지 · MCP'),(3,'pinky_pip','소지 · 끝마디'),
)
KINDS={'min':'최소 자세','max':'최대 자세','neutral':'기준 자세'}

def utc():return datetime.now(timezone.utc).isoformat()

def decode_feedback(mid,port,data):
 if len(data)!=83:raise RuntimeError(f'ID{mid}: incomplete feedback')
 def g(a,n=1,signed=False):return int.from_bytes(bytes(data[a-64:a-64+n]),'little',signed=signed)
 row=dict(motor_id=mid,port=port,monotonic_s=time.monotonic(),torque_enable=g(64),hardware_error=g(70),
  bus_watchdog=g(98),position_raw=g(132,4,True),velocity_raw=g(128,4,True),
  goal_position_raw=g(116,4,True),voltage_v=g(144,2)/10,temperature_c=g(146),
  kp=g(84,2),ki=g(82,2),kd=g(80,2))
 if mid==1:row['estimated_load_percent']=g(126,2,True)/10
 else:row['input_current_ma']=g(126,2,True)
 if row['torque_enable']!=0:raise RuntimeError(f'ID{mid}: 토크 ON 감지. 기록을 중지했습니다.')
 if row['hardware_error'] or row['bus_watchdog']:raise RuntimeError(f'ID{mid}: 하드웨어 오류 또는 Watchdog 설정 확인 필요')
 return row

class ReadOnlyBus:
 """Uses only syncReadTx/readRx; no register writes, including torque writes."""
 def __init__(self,settings,sdk):self.settings=settings;self.sdk=sdk;self.ports={};self.packet=sdk.PacketHandler(2.)
 def open(self):
  # Pins every adapter/model and requires all17 OFF. Outside old bounds is
  # intentional here: physical endpoint teaching must not reuse old limits.
  rows,_=c.inspect_bus(self.settings)
  try:
   for name in self.settings['bus_routing']:
    port=self.sdk.PortHandler(name);self.ports[name]=port
    if not port.openPort() or not port.setBaudRate(1000000):raise RuntimeError(f'{name}: 연결 실패')
  except BaseException:self.close();raise
  return rows
 def frame(self):
  result={}
  for name,binding in self.settings['bus_routing'].items():
   port=self.ports[name];ids=list(binding['ids'])
   comm=self.packet.syncReadTx(port,64,83,ids,len(ids),False)
   if comm!=self.sdk.COMM_SUCCESS:raise RuntimeError(f'{name}: sync read 전송 오류 {comm}')
   for mid in ids:
    data,comm,err=self.packet.readRx(port,mid,83)
    if comm!=self.sdk.COMM_SUCCESS or err:raise RuntimeError(f'{name}/ID{mid}: 통신 오류 {comm}/{err}')
    result[mid]=decode_feedback(mid,name,data)
  if set(result)!=c.IDS:raise RuntimeError('17개 모터의 완전한 OFF 피드백이 필요합니다.')
  return result
 def close(self):
  for port in self.ports.values():
   try:port.closePort()
   except Exception:pass
  self.ports.clear()

def make_capture(mid,kind,note,frames):
 if mid not in c.IDS or kind not in KINDS or len(frames)<5:raise ValueError('관절·기록 종류·표본 수 오류')
 if any(set(f)!=c.IDS or any(r['torque_enable']!=0 or r['hardware_error'] for r in f.values()) for f in frames):
  raise ValueError('전체17개 토크 OFF/오류 없음 확인 실패')
 selected=[copy.deepcopy(f[mid]) for f in frames];positions=[r['position_raw'] for r in selected]
 span=max(positions)-min(positions)
 if span>6:raise ValueError(f'위치가 움직이고 있어요({span}틱). 자세를 잠시 유지하고 다시 눌러 주세요.')
 return dict(motor_id=mid,kind=kind,timestamp_utc=utc(),raw=round(statistics.median(positions)),
  note=note.strip(),sample_span_raw=span,samples=selected,all17_off_confirmed=True,
  all_motors_last_snapshot={str(k):copy.deepcopy(v) for k,v in frames[-1].items()},
  cad_angle_rad=None,physical_joint_angle_measured=False)

class TeachingRecord:
 def __init__(self,folder,settings,profile,*,resume=False):
  self.folder=Path(folder);self.path=self.folder/'endpoints.json';self.folder.mkdir(parents=True,exist_ok=True)
  if resume:
   self.doc=c.load_json(self.path)
   if self.doc.get('schema')!=1 or self.doc.get('bus_routing')!=settings['bus_routing'] or self.doc.get('joint_order')!=[j[0] for j in JOINTS]:
    raise ValueError('기록 파일의 형식·포트·관절 순서가 현재 설정과 다릅니다.')
  else:
   if self.path.exists():raise ValueError('새 기록 경로에 기존 파일이 있습니다.')
   self.doc=dict(schema=1,kind='operator_taught_torque_off_endpoint_poses',created_utc=utc(),
    bus_routing=copy.deepcopy(settings['bus_routing']),coordinate_frame=copy.deepcopy(settings.get('coordinate_frame')),
    joint_order=[j[0] for j in JOINTS],joints={str(mid):dict(motor_id=mid,joint=joint,label=label,points={}) for mid,joint,label in JOINTS},
    source_finger_profile=settings['finger_profile'],active_pid_snapshot=copy.deepcopy(profile['motor_pid']),
    hardware_writes_permitted=False,automatically_applied_to_control=False,
    wrist_transmission_ratio=None,wrist_raw_to_cad_angle_verified=False,
    notes=['Minimum/maximum are operator-labelled physical poses, not raw numeric order.',
      'Motor-shaft encoder measurements are not independently measured joint angles.',
      'Keep power and mechanical assembly unchanged throughout a teaching session.'])
   self.persist()
 def points(self,mid):return self.doc['joints'][str(mid)]['points']
 def complete(self,mid):
  p=self.points(mid)
  return 'min' in p and 'max' in p and abs(p['max']['raw']-p['min']['raw'])>=2
 def persist(self):
  self.doc['updated_utc']=utc();self.doc['completed_motor_ids']=[mid for mid,_,_ in JOINTS if self.complete(mid)]
  self.doc['all17_pairs_recorded']=len(self.doc['completed_motor_ids'])==17
  c.save_json(self.path,self.doc)
  temporary=self.folder/'summary.csv.tmp'
  with temporary.open('w',newline='',encoding='utf-8-sig') as output:
   writer=csv.writer(output);writer.writerow(['motor_id','joint','label','minimum_pose_raw','maximum_pose_raw','reference_pose_raw','numeric_lower_raw','numeric_upper_raw','motor_span_deg','minimum_note','maximum_note'])
   for mid,joint,label in JOINTS:
    p=self.points(mid);a=p.get('min',{}).get('raw');b=p.get('max',{}).get('raw')
    both=a is not None and b is not None
    writer.writerow([mid,joint,label,a,b,p.get('neutral',{}).get('raw'),min(a,b) if both else '',max(a,b) if both else '',abs(a-b)/c.TPD if both else '',p.get('min',{}).get('note',''),p.get('max',{}).get('note','')])
  temporary.replace(self.folder/'summary.csv')
 def capture(self,payload):
  mid=payload['motor_id'];kind=payload['kind']
  if mid not in c.IDS or kind not in KINDS or not payload.get('all17_off_confirmed'):raise ValueError('기록 데이터/토크 확인 오류')
  previous=self.points(mid).get(kind)
  if previous:self.doc.setdefault('retake_history',[]).append(copy.deepcopy(previous))
  self.points(mid)[kind]=copy.deepcopy(payload)
  self.persist()
  with (self.folder/'captures.jsonl').open('a',encoding='utf-8') as output:output.write(json.dumps(payload,ensure_ascii=False)+'\n')

class Reader(threading.Thread):
 def __init__(self,settings,folder,events):
  super().__init__(daemon=True);self.settings=settings;self.folder=folder;self.events=events
  self.commands=queue.Queue();self.quit=threading.Event();self.stop=folder/('STOP_reader_'+datetime.now().strftime('%H%M%S_%f'))
 def run(self):
  try:
   import dynamixel_sdk
   with c.session_lock(), port_aliases(self.settings['bus_routing']):
    self.read_locked(dynamixel_sdk)
  except BaseException as exc:self.events.put(('error',f'{type(exc).__name__}: {exc}'))
  finally:self.events.put(('closed',None))
 def read_locked(self,sdk):
  bus=ReadOnlyBus(self.settings,sdk)
  c.save_json(c.ROOT/'active_session.json',dict(pid=os.getpid(),stop_file=str(self.stop),folder=str(self.folder),kind='read_only_manual_endpoint_ui'))
  try:
   initial=bus.open()
   c.save_json(self.folder/('reader_start_'+datetime.now().strftime('%H%M%S_%f')+'.json'),dict(timestamp_utc=utc(),motors=initial,torque_off=True,
    source_sha256=hashlib.sha256((c.ROOT/'manual_endpoint_ui.py').read_bytes()).hexdigest()))
   self.events.put(('ready',None));last=None
   while not self.quit.is_set() and not self.stop.exists():
    start=time.monotonic();frame=bus.frame();now=time.monotonic()
    hz=None if last is None else 1/max(.001,now-last);last=now
    self.events.put(('frame',(frame,hz)))
    try:mid,kind,note=self.commands.get_nowait()
    except queue.Empty:pass
    else:
     try:
      frames=[]
      for _ in range(5):
       if self.quit.is_set() or self.stop.exists():raise RuntimeError('기록 중지')
       frames.append(bus.frame())
      payload=make_capture(mid,kind,note,frames);self.events.put(('capture',payload))
     except ValueError as exc:self.events.put(('capture_error',str(exc)))
    self.quit.wait(max(0,.05-(time.monotonic()-start)))
  finally:
   bus.close()
   # Ports and the active-session marker are closed under the same lock.
   try:
    active=c.load_json(c.ROOT/'active_session.json')
    if active.get('pid')==os.getpid() and active.get('stop_file')==str(self.stop):(c.ROOT/'active_session.json').unlink(missing_ok=True)
   except (FileNotFoundError,ValueError):pass

class EndpointUI:
 def __init__(self,root,settings,record,*,auto_connect=True):
  self.root=root;self.settings=settings;self.record=record;self.worker=None;self.events=queue.Queue()
  self.connected=False;self.busy=False;self.frames={};self.closing=False;self.last_frame_s=None
  root.title('ORCA · 수동 관절 끝점 기록');root.geometry('1180x900');root.minsize(1080,870)
  root.configure(bg='#f2f5fa');root.protocol('WM_DELETE_WINDOW',self.close)
  style=ttk.Style(root)
  if 'clam' in style.theme_names():style.theme_use('clam')
  style.configure('.',font=('맑은 고딕',11));style.configure('TFrame',background='#f2f5fa')
  style.configure('TLabel',background='#f2f5fa',foreground='#1e293b')
  style.configure('Title.TLabel',font=('맑은 고딕',21,'bold'))
  style.configure('Sub.TLabel',foreground='#526176');style.configure('Treeview',rowheight=29,font=('맑은 고딕',11))
  style.configure('Capture.TButton',font=('맑은 고딕',15,'bold'),padding=(12,17))
  style.configure('TButton',padding=(10,7));style.configure('Card.TFrame',background='white')
  style.configure('Card.TLabel',background='white')
  outer=ttk.Frame(root,padding=20);outer.pack(fill='both',expand=True)
  header=ttk.Frame(outer);header.pack(fill='x')
  ttk.Label(header,text='관절 최소 · 최대 기록',style='Title.TLabel').pack(side='left')
  self.progress=tk.StringVar();ttk.Label(header,textvariable=self.progress).pack(side='right',padx=6)
  ttk.Label(outer,text='토크 OFF에서 손으로 한 관절씩 조절 → 버튼으로 저장. 모터 구동 명령은 보내지 않습니다.',style='Sub.TLabel').pack(anchor='w',pady=(7,12))
  self.state=tk.StringVar(value='연결 대기');self.state_label=ttk.Label(outer,textvariable=self.state,foreground='#1d4ed8');self.state_label.pack(fill='x',pady=(0,10))
  body=ttk.Frame(outer);body.pack(fill='both',expand=True)
  left=ttk.Frame(body);left.pack(side='left',fill='y',padx=(0,20))
  self.tree=ttk.Treeview(left,columns=('joint','saved'),show='headings',selectmode='browse',height=17)
  self.tree.heading('joint',text='손목 → 엄지 → 소지');self.tree.heading('saved',text='기록')
  self.tree.column('joint',width=240,stretch=False);self.tree.column('saved',width=70,anchor='center',stretch=False)
  self.tree.pack(fill='y',expand=True)
  for mid,joint,label in JOINTS:self.tree.insert('', 'end',iid=str(mid),values=(f'{label}  ·  ID {mid}','—'))
  self.tree.bind('<<TreeviewSelect>>',lambda _:self.select())
  right=ttk.Frame(body);right.pack(side='left',fill='both',expand=True)
  self.selected=tk.StringVar();ttk.Label(right,textvariable=self.selected,font=('맑은 고딕',19,'bold')).pack(anchor='w',pady=(0,10))
  card=ttk.Frame(right,style='Card.TFrame',padding=18);card.pack(fill='x')
  ttk.Label(card,text='현재 모터 위치',style='Card.TLabel').pack(anchor='w')
  self.raw=tk.StringVar(value='—');ttk.Label(card,textvariable=self.raw,style='Card.TLabel',font=('Consolas',36,'bold'),foreground='#1d4ed8').pack(anchor='w')
  self.telemetry=tk.StringVar(value='17개 모터의 토크 OFF 확인 후 위치를 표시합니다.')
  ttk.Label(card,textvariable=self.telemetry,style='Card.TLabel',wraplength=620).pack(anchor='w',pady=(3,0))
  ttk.Label(right,text='선택 관절을 한쪽 끝까지 손으로 맞춘 뒤 최소/최대를 각각 저장하세요.\n숫자 raw의 크기순서와 관절 최소/최대는 다를 수 있습니다.',style='Sub.TLabel',wraplength=640).pack(anchor='w',pady=13)
  ttk.Label(right,text='자세 메모 (선택: 펴짐, 굽힘, 검지 쪽 등)').pack(anchor='w')
  self.note=tk.StringVar();self.note_entry=ttk.Entry(right,textvariable=self.note,font=('맑은 고딕',12));self.note_entry.pack(fill='x',pady=(5,10))
  row=ttk.Frame(right);row.pack(fill='x')
  self.min_button=ttk.Button(row,text='최소 자세 저장',style='Capture.TButton',command=lambda:self.capture('min'))
  self.max_button=ttk.Button(row,text='최대 자세 저장',style='Capture.TButton',command=lambda:self.capture('max'))
  self.min_button.pack(side='left',fill='x',expand=True,padx=(0,6));self.max_button.pack(side='left',fill='x',expand=True,padx=(6,0))
  self.reference_button=ttk.Button(right,text='기준 / 중립 자세 저장 (선택)',command=lambda:self.capture('neutral'));self.reference_button.pack(fill='x',pady=(8,12))
  self.saved=tk.StringVar();ttk.Label(right,textvariable=self.saved,font=('맑은 고딕',12),justify='left').pack(anchor='w')
  self.feedback=tk.StringVar(value='최소와 최대를 저장하면 왼쪽 목록에 완료 표시가 생깁니다.')
  ttk.Label(right,textvariable=self.feedback,foreground='#1d4ed8',wraplength=630,justify='left').pack(anchor='w',pady=(10,10))
  nav=ttk.Frame(right);nav.pack(side='bottom',fill='x',pady=(5,0))
  ttk.Button(nav,text='← 이전 관절',command=lambda:self.navigate(-1)).pack(side='left')
  ttk.Button(nav,text='다음 관절 →',command=lambda:self.navigate(1)).pack(side='right')
  footer=ttk.Frame(outer);footer.pack(fill='x',pady=(15,0))
  self.connect_button=ttk.Button(footer,text='연결 / 다시 연결',command=self.connect);self.connect_button.pack(side='right',padx=(10,0))
  ttk.Label(footer,text='자동 저장: '+str(record.path),style='Sub.TLabel',wraplength=840).pack(anchor='w')
  ttk.Label(outer,text='기록 중 전원과 기구 상태를 유지해 주세요. 기존 제어값·끝점은 자동 변경되지 않습니다.',style='Sub.TLabel').pack(anchor='w',pady=(7,0))
  self.tree.selection_set('1');self.tree.focus('1');self.refresh();self.select();self.buttons()
  root.after(50,self.poll)
  if auto_connect:root.after(100,self.connect)
 def mid(self):return int(self.tree.selection()[0])
 def refresh(self):
  completed=0
  for mid,_,label in JOINTS:
   points=self.record.points(mid);done=self.record.complete(mid);completed+=done
   text='완료' if done else ('확인' if 'min' in points and 'max' in points else ('1 / 2' if any(k in points for k in ('min','max')) else '—'))
   self.tree.item(str(mid),values=(f'{label}  ·  ID {mid}',text))
  self.progress.set(f'{completed} / 17 관절 완료')
 def select(self):
  if not self.tree.selection():return
  mid=self.mid();joint,label=next((j,l) for i,j,l in JOINTS if i==mid)
  self.selected.set(f'{label}   ·   ID {mid}')
  p=self.record.points(mid)
  self.saved.set('   '.join(f'{KINDS[k]}: {p[k]["raw"] if k in p else "미기록"}' for k in ('min','max','neutral')))
  if 'min' in p and 'max' in p:
   delta=abs(p['max']['raw']-p['min']['raw'])/c.TPD
   self.saved.set(self.saved.get()+f'\n기록 폭: {delta:.2f}° (모터 축 기준)')
  self.show_live()
 def show_live(self):
  row=self.frames.get(self.mid())
  if not row:self.raw.set('—');return
  self.raw.set(f'{row["position_raw"]} raw')
  channel=f'추정 부하 {row["estimated_load_percent"]:.1f}%' if self.mid()==1 else f'입력전류 {row["input_current_ma"]} mA'
  self.telemetry.set(f'{row["port"]}   |   토크 OFF   |   {row["voltage_v"]:.1f} V   |   {row["temperature_c"]} °C   |   {channel}')
 def navigate(self,delta):
  ids=[j[0] for j in JOINTS];index=max(0,min(16,ids.index(self.mid())+delta));mid=str(ids[index])
  self.tree.selection_set(mid);self.tree.focus(mid);self.tree.see(mid);self.note.set('');self.select()
 def buttons(self):
  fresh=self.last_frame_s is not None and time.monotonic()-self.last_frame_s<1
  enabled=self.connected and not self.busy and fresh
  for button in (self.min_button,self.max_button,self.reference_button):button.state(['!disabled'] if enabled else ['disabled'])
 def connect(self):
  if self.worker and self.worker.is_alive():return
  self.connected=False;self.frames={};self.last_frame_s=None;self.buttons()
  self.state.set('연결 중… 전체17개 토크 OFF·모델·포트를 확인합니다.');self.state_label.configure(foreground='#1d4ed8')
  self.worker=Reader(self.settings,self.record.folder,self.events);self.worker.start()
 def capture(self,kind):
  if not self.connected or self.busy:return
  mid=self.mid()
  if kind in self.record.points(mid) and not messagebox.askyesno('다시 기록',f'ID {mid}의 {KINDS[kind]}를 현재 자세로 다시 기록할까요?',parent=self.root):return
  self.busy=True;self.buttons();self.feedback.set(f'ID {mid} · {KINDS[kind]} 기록 중… 자세를 잠시 유지해 주세요.')
  self.worker.commands.put((mid,kind,self.note.get()))
 def poll(self):
  try:
   while True:
    kind,payload=self.events.get_nowait()
    if kind=='ready':self.connected=True;self.state.set('연결 완료 · 전체17개 토크 OFF · 읽기 전용')
    elif kind=='frame':
     self.frames,hz=payload;self.last_frame_s=time.monotonic();self.show_live()
     if self.connected:self.state.set('전체17개 토크 OFF · 읽기 전용'+(f' · 실제 갱신 약 {hz:.1f} Hz' if hz else ''))
    elif kind=='capture':
     self.busy=False
     try:
      self.record.capture(payload);self.refresh();self.select()
      text=f'저장 완료: ID {payload["motor_id"]} · {KINDS[payload["kind"]]} = {payload["raw"]} raw'
      if self.record.complete(payload['motor_id']):text+='\n양끝 기록 완료. 다음 관절로 이동하세요.'
      elif all(k in self.record.points(payload['motor_id']) for k in ('min','max')):text+='\n두 끝점 값이 매우 가깝습니다. 자세를 다시 확인하세요.'
      self.feedback.set(text)
     except Exception as exc:self.feedback.set('파일 저장 실패: '+str(exc));messagebox.showerror('저장 실패',str(exc),parent=self.root)
    elif kind=='capture_error':self.busy=False;self.feedback.set(payload)
    elif kind=='error':
     self.connected=False;self.busy=False;self.state.set('기록 중지 · '+payload);self.state_label.configure(foreground='#b91c1c')
     self.feedback.set('연결·전원·전체 토크 OFF 상태를 확인하고 다시 연결하세요.')
    elif kind=='closed':self.connected=False;self.busy=False
  except queue.Empty:pass
  self.buttons()
  if self.closing:
   if not self.worker or not self.worker.is_alive():self.root.destroy();return
  self.root.after(50,self.poll)
 def close(self):
  self.closing=True;self.state.set('읽기를 종료하고 포트를 닫는 중…')
  if self.worker:self.worker.quit.set()

def main():
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--resume',type=Path);parser.add_argument('--offline',action='store_true')
 args=parser.parse_args();settings,profile,_,_,_=c.load_configuration()
 folder=args.resume.parent if args.resume else c.ROOT/'calibration'/datetime.now().strftime('manual_endpoints_%Y%m%d_%H%M%S_%f')
 record=TeachingRecord(folder,settings,profile,resume=bool(args.resume))
 for name in ('manual_endpoint_ui.py','settings.json',settings['finger_profile'],settings['wrist_profile'],settings['poses_file']):
  path=c.ROOT/name;target=record.folder/'source_snapshots'/name
  if not target.exists():target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(path.read_bytes())
 root=tk.Tk();EndpointUI(root,settings,record,auto_connect=not args.offline);root.mainloop()

if __name__=='__main__':main()
