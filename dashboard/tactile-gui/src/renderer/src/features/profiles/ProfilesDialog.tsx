import { useRef, useState, type ReactElement } from 'react'
import { Dialog } from '../../shared/ui/Dialog'
import { errorText, FootNote, type Note } from '../../shared/ui/status'
import type { ApplicationCall } from '../../api/client'
import type { AppState } from '../../state/app'
import type { Installation } from '../../contracts/products'
import { draftProfile, isProfile, type ProductProfile, type ProductSensor } from './model'

export function ProfilesDialog(props: { state: AppState; profiles: ProductProfile[]; installations: Installation[]; initialBoard?: string; call: ApplicationCall; ready: boolean; onClose: () => void }): ReactElement {
  const firstBoard = props.initialBoard ?? props.state.collectors[0]?.key ?? ''
  const initial = props.installations.find((i) => i.device_key === firstBoard)
  const [board, setBoard] = useState(firstBoard)
  const [profile, setProfile] = useState<ProductProfile>(() => structuredClone(props.profiles.find((p) => p.id === initial?.profile_id && p.version === initial.version) ?? props.profiles[0] ?? draftProfile(props.state.collectors.find((c) => c.key === firstBoard)?.channels ?? [])))
  const [mechanism, setMechanism] = useState(initial?.mechanism_id ?? '')
  const [gripper, setGripper] = useState(initial?.gripper_id ?? '')
  const [link, setLink] = useState(initial?.mount.link ?? '')
  const [position, setPosition] = useState<[number, number, number]>(initial?.mount.position ?? [0, 0, 0])
  const [rotation, setRotation] = useState<[number, number, number]>(initial?.mount.rotation ?? [0, 0, 0])
  const initialProfile = useRef(profile)
  const selectBoard = (key: string): void => {
    setBoard(key)
    const installed = props.installations.find((i) => i.device_key === key)
    const product = props.profiles.find((p) => p.id === installed?.profile_id && p.version === installed.version)
    if (product) setProfile(structuredClone(product))
    setMechanism(installed?.mechanism_id ?? ''); setGripper(installed?.gripper_id ?? '')
    setLink(installed?.mount.link ?? ''); setPosition(installed?.mount.position ?? [0, 0, 0]); setRotation(installed?.mount.rotation ?? [0, 0, 0])
  }
  const [note, setNote] = useState<Note>({ text: '센서 위치는 팁 기준 mm, 회전은 XYZ 각도입니다. 실물 채널·축 방향을 확인한 뒤 적용하세요.' })
  const [busy, setBusy] = useState(false)
  const saved = props.profiles.find((p) => p.id === profile.id && p.version === profile.version)
  const dirty = JSON.stringify(saved) !== JSON.stringify(profile)
  const installed = props.installations.find((item) => item.device_key === board)
  const installationEdited = mechanism !== (installed?.mechanism_id ?? '') || gripper !== (installed?.gripper_id ?? '') ||
    link !== (installed?.mount.link ?? '') || position.join() !== (installed?.mount.position ?? [0, 0, 0]).join() ||
    rotation.join() !== (installed?.mount.rotation ?? [0, 0, 0]).join()
  const unsaved = (dirty && profile !== initialProfile.current) || installationEdited
  const request = (action: string): void => {
    setBusy(true)
    const body = action === 'apply'
      ? { action, profile_id: profile.id, version: profile.version, device_key: board, mechanism_id: mechanism || null,
        gripper_id: gripper || null, mount: { link: link || 'tip', position, rotation } }
      : action === 'unapply' ? { action, device_key: board } : { action, profile }
    props.call('profile/request', body, (res) => {
      if (res.status === 'accepted') return
      setBusy(false)
      setNote({ error: res.status !== 'applied', text: res.status === 'applied' ? action === 'unapply' ? '장치의 프로필 적용을 해제했습니다. 저장된 버전은 유지됩니다.' : action === 'apply' ? '프로필과 장착 설정을 적용했습니다.' : action === 'save' ? '새 버전을 저장했습니다.' : '프로필 형식을 확인했습니다.' : res.detail ?? '요청 결과를 확인할 수 없습니다.' })
      if (res.status === 'applied' && action === 'save' && isProfile(res.result)) setProfile(res.result)
    })
  }
  const sensor = (index: number, patch: Partial<ProductSensor>): void => setProfile((p) => ({ ...p, sensors: p.sensors.map((s, i) => i === index ? { ...s, ...patch } : s) }))
  const tuple = (value: [number, number, number], change: (next: [number, number, number]) => void, label: string): ReactElement => <span className="coordinate-inputs">
    {value.map((n, i) => <input key={i} aria-label={`${label} ${'XYZ'[i]}`} type="number" step="0.1" value={n}
      onChange={(e) => { const next = [...value] as [number, number, number]; next[i] = Number(e.target.value); change(next) }} />)}
  </span>
  return <Dialog panelId="profiles" closeReason={() => busy ? 'operation_pending' : unsaved ? 'unsaved_edits' : undefined} title="제품 프로필 · 설치" subtitle="센서 배열을 제품으로 저장하고, 연결한 장치와 기구에 적용합니다" wide className="product-dialog" onClose={props.onClose}
    footer={<>{/* 적용 해제 sits apart on the left in red; the one main action 장치에 적용 stays at the right end. */}
      <button className="btn danger-outline push-left-btn" disabled={!props.ready || busy || !props.installations.some((i) => i.device_key === board)} onClick={() => request('unapply')}>적용 해제</button>
      <FootNote note={note} /><button className="btn" disabled={!props.ready || busy} onClick={() => request('validate')}>검사</button>
      <button className="btn" disabled={!props.ready || busy || !dirty} onClick={() => request('save')}>버전 저장</button>
      <button className="btn primary" disabled={!props.ready || busy || dirty || !board || (!!mechanism && !link)} onClick={() => request('apply')}>장치에 적용</button></>}>
    <div className="product-form">
      <label>저장된 프로필<select value={saved && !dirty ? `${profile.id}@${profile.version}` : ''} onChange={(e) => {
        const selected = props.profiles.find((p) => `${p.id}@${p.version}` === e.target.value); if (selected) setProfile(structuredClone(selected))
      }}><option value="">편집 초안</option>{props.profiles.map((p) => <option key={`${p.id}@${p.version}`} value={`${p.id}@${p.version}`}>{p.name} · {p.version}</option>)}</select></label>
      <label>수집 보드<select value={board} onChange={(e) => selectBoard(e.target.value)}><option value="">선택</option>{props.state.collectors.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}</select></label>
      <button className="btn" onClick={() => { setProfile(draftProfile(props.state.collectors.find((c) => c.key === board)?.channels ?? [])); setNote({ text: '채널 목록으로 새 초안을 만들었습니다. 위치·회전·축을 확인하세요.' }) }}>보드 채널로 새로 만들기</button>
      <label>제품 ID<input value={profile.id} onChange={(e) => setProfile({ ...profile, id: e.target.value })} /></label>
      <label>이름<input value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>
      <label>버전<input value={profile.version} onChange={(e) => setProfile({ ...profile, version: e.target.value })} /></label>
      <label>입력 형식<select value={profile.input_format} onChange={(e) => setProfile({ ...profile, input_format: e.target.value as ProductProfile['input_format'] })}>
        <option value="csv">일반 CSV</option><option value="csv_v2">49열 CSV</option><option value="motion">Motion</option>
      </select></label>
      <label>파일 가져오기<input type="file" accept=".json,application/json" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return
        void file.text().then((text) => { const value: unknown = JSON.parse(text); if (!isProfile(value)) throw new Error('제품 프로필 형식이 다릅니다'); setProfile(value); setNote({ text: '가져온 프로필을 검사·저장한 뒤 적용하세요.' }) }).catch((error: unknown) => setNote({ text: errorText(error), error: true }))
      }} /></label>
      <button className="btn" onClick={() => { const url = URL.createObjectURL(new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `${profile.id}-${profile.version}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000) }}>프로필 내보내기</button>
    </div>
    <div className="profile-sensors"><table><thead><tr><th>센서 / 채널</th><th>그룹</th><th>행 · 열</th><th>X · Y 부호</th><th>위치 XYZ (mm)</th><th>회전 XYZ (°)</th></tr></thead><tbody>
      {profile.sensors.map((s, i) => <tr key={i}><td><input aria-label={`센서 ${i + 1} ID`} value={s.sensor_id} onChange={(e) => sensor(i, { sensor_id: e.target.value })} /><small>ch{s.channel_id}</small></td>
        <td><input aria-label={`ch${s.channel_id} 그룹`} value={s.group} onChange={(e) => sensor(i, { group: e.target.value })} /></td>
        <td className="coordinate-inputs">{(['row', 'col'] as const).map((key) => <input key={key} aria-label={`ch${s.channel_id} ${key}`} type="number" min="0" value={s[key]} onChange={(e) => sensor(i, { [key]: Number(e.target.value) })} />)}</td>
        <td>{(['x_sign', 'y_sign'] as const).map((key) => <select key={key} aria-label={`ch${s.channel_id} ${key}`} value={s[key]} onChange={(e) => sensor(i, { [key]: Number(e.target.value) as 1 | -1 })}><option value={1}>+1</option><option value={-1}>−1</option></select>)}</td>
        <td>{tuple(s.position, (value) => sensor(i, { position: value }), `${s.sensor_id} 위치`)}</td><td>{tuple(s.rotation, (value) => sensor(i, { rotation: value }), `${s.sensor_id} 회전`)}</td></tr>)}
    </tbody></table></div>
    <div className="product-form installation-form">
      <label>장착 기구<select value={mechanism} onChange={(e) => { setMechanism(e.target.value); setLink('') }}><option value="">기구 없이 관찰</option>{props.state.mechanisms.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      <label>장착 링크<input value={link} disabled={!mechanism} placeholder="URDF 링크 이름" onChange={(e) => setLink(e.target.value)} /></label>
      <label>대상 그리퍼<input value={gripper} placeholder="그리퍼 장치 키 (선택)" onChange={(e) => setGripper(e.target.value)} /></label>
      <label>팁 장착 위치 (mm){tuple(position, setPosition, '팁 장착 위치')}</label><label>팁 장착 회전 (°){tuple(rotation, setRotation, '팁 장착 회전')}</label>
    </div>
    {dirty && <p className="muted">편집 초안입니다. 저장 후 적용해야 장치의 설정이 바뀝니다.</p>}
    <p className="muted">제품을 적용한 보드의 수동 센서 구성은 보관하고 화면에서 숨깁니다. 적용을 해제하면 다시 표시됩니다.</p>
  </Dialog>
}
