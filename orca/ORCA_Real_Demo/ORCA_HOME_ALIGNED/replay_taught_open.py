"""Bounded replay using the same17-axis controller and error stops."""
from pathlib import Path
import os,sys,time,argparse
from datetime import datetime
import control as c

def main():
 parser=argparse.ArgumentParser(description='Bounded taught-pose replay with existing17-axis error stops')
 parser.add_argument('--poses',nargs='+',choices=('idle','open','fist'),default=['idle','open','idle'])
 parser.add_argument('--idle-hold-seconds',type=float,default=.5)
 args=parser.parse_args()
 if not 0<=args.idle_hold_seconds<=5:parser.error('idle-hold-seconds must be0..5')
 s,p,w,poses,bounds=c.load_configuration()
 with c.session_lock():
  c.verify_runtime(s);rows,_=c.inspect_bus(s);c.validate_pose({str(r['motor_id']):r['position_raw'] for r in rows},bounds)
  sys.path[:0]=[str(c.ROOT/s['runtime_dir']),str(c.ROOT/s['runtime_dir']/'scripts')]
  from runtime import HandSession
  folder=c.ROOT/'logs'/('20261104_pose_replay_'+datetime.now().strftime('%H%M%S_%f'));folder.mkdir()
  ctl=HandSession(s,p,w,bounds,folder,120);ctl.poses=poses
  c.save_json(c.ROOT/'active_session.json',dict(pid=os.getpid(),stop_file=str(ctl.stop),folder=str(folder)))
  status,error='completed',None
  try:
   ctl.prepare()
   for name in args.poses:
    seconds=args.idle_hold_seconds if name=='idle' else 2
    ctl.move(name);start=time.monotonic()
    while time.monotonic()-start<seconds:ctl.health();time.sleep(.001)
  except BaseException as exc:
   status,error='failed',f'{type(exc).__name__}: {exc}';print(error,flush=True)
  finally:
   result=ctl.cleanup(status,error);(c.ROOT/'active_session.json').unlink(missing_ok=True)
  return 1 if result['status']=='failed' else 0

if __name__=='__main__':raise SystemExit(main())
