import type { ReactElement } from 'react'
import type { ApplicationState } from '../../api/client'

interface Props {
  application: ApplicationState
  source: string
}

export function RosJointFeedback({ application, source }: Props): ReactElement | null {
  if (application.connection !== 'ready') return null
  const topic = source.startsWith('robot:') ? 'robot/state' : 'gripper/state'
  const message = application.messages.get(JSON.stringify([topic, source, null]))
  if (message?.topic !== 'robot/state' && message?.topic !== 'gripper/state') return null
  const sample = message.payload
  if (sample?.model !== 'joint_state' || sample.valid !== true || sample.transport_state !== 'receiving') return null
  const positions = sample.joint_positions
  if (!positions || typeof positions !== 'object' || Array.isArray(positions)) return null

  const joints = Object.entries(positions).filter((entry): entry is [string, number] =>
    typeof entry[1] === 'number' && Number.isFinite(entry[1]))
  if (joints.length === 0) return null

  return <details className="ros-joint-preview">
    <summary>원본 관절값 {joints.length}개 · 단위 미지정</summary>
    <dl>
      {joints.map(([name, position]) => <div key={name}>
        <dt>{name}</dt><dd>{Number(position.toPrecision(6))}</dd>
      </div>)}
    </dl>
  </details>
}
