"""Queue a reviewed, explicit context plan into the active test controller."""
import argparse
from pathlib import Path
import control as c
import context_hand_session as context

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--file',type=Path,required=True)
 p.add_argument('--skip-reference',action='store_true');p.add_argument('--omit-stop',action='store_true');a=p.parse_args()
 active=c.load_json(c.ROOT/'active_session.json')
 if active.get('kind')!='collision_context_hand_session':raise ValueError('No active context controller')
 folder=Path(active['folder']);inbox=Path(active['inbox']);bounds={int(k):v for k,v in c.load_json(folder/'context_plan.json')['command_bounds'].items()}
 existing=[c.load_json(path) for directory in (inbox,folder/'processed') for path in directory.glob('*.json')]
 seq=max((cmd['seq'] for cmd in existing),default=0)
 # Current full goals only supply unchanged axes during schema validation;
 # the controller always merges changes into its own fresh command state.
 ready=sorted(folder.glob('stage_*_ready.json'))
 if ready:current={int(k):v for k,v in c.load_json(ready[-1])['goals_raw'].items()}
 else:
  before=c.load_json(folder/'before_queue_reference.json') if (folder/'before_queue_reference.json').exists() else None
  current={mid:round((b['min_raw']+b['max_raw'])/2) for mid,b in bounds.items()}
 first=seq+1;queued=0
 for original in c.load_json(a.file):
  if a.skip_reference and original.get('label')=='recorded_reference_pose':continue
  if a.omit_stop and original.get('action')=='stop':continue
  seq+=1;command=dict(original,seq=seq);target=context.validate_command(command,current,bounds)
  if target is not None:current=target
  c.save_json(inbox/f'{seq:04d}.json',command);queued+=1
 print(f'Queued {queued} commands, sequences {first}..{seq}; folder={folder}')

if __name__=='__main__':main()
