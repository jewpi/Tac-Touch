import { useId, useState, type ReactElement } from 'react'
import type { Theme } from '../../app/useTheme'
import { MAX_DISPLAY_DEADBAND } from '../monitoring/deadband'
import { Dialog, Hint } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'

type Section = 'general' | 'recording'

/** Long paths keep their first two and last two parts (drive and the folder itself): C:\Users\…\core-data\recordings. */
export const shortPath = (path: string): string => {
  const separator = path.includes('\\') ? '\\' : '/'
  const parts = path.split(/[\\/]/)
  return parts.length > 5 ? [...parts.slice(0, 2), '…', ...parts.slice(-2)].join(separator) : path
}

const THEMES: { value: Theme; label: string }[] = [
  { value: 'light', label: '라이트' },
  { value: 'dark', label: '다크' }
]

/**
 * 앱 설정 (설정 › 앱 설정): rarely needed values, one level below the ribbon, in two tabs. 일반 picks the screen theme
 * (kept across launches by useTheme). 기록 저장 shows the backend's recording folder, fixed when the backend starts
 * (--data-dir) and therefore read-only here.
 */
export function AppSettingsDialog(props: {
  theme: Theme
  onTheme: (theme: Theme) => void
  /** 데드밴드 (counts): sensor movement at or below it shows as 0 on every chart; received data is unchanged. */
  deadband: number
  onDeadband: (value: number) => void
  /** The backend's recording folder; null shows `recordingDirProblem` instead. */
  recordingDir: string | null
  /** Why the folder cannot be shown or opened, or null when 폴더 열기 is available. */
  recordingDirProblem: string | null
  /** Opens the folder; resolves to '' when opened, otherwise the reason. */
  onOpenFolder: () => Promise<string>
  onClose: () => void
}): ReactElement {
  const [section, setSection] = useState<Section>('general')
  const [folderNote, setFolderNote] = useState('')
  const themeId = useId()
  const deadbandId = useId()
  const openFolder = (): void => void props.onOpenFolder().then(setFolderNote)

  return (
    <Dialog panelId="app_settings" title="앱 설정" wide className="app-settings" onClose={props.onClose}>
      <div className="segmented" role="tablist" aria-label="설정 종류">
        <button type="button" role="tab" aria-selected={section === 'general'} onClick={() => setSection('general')}>
          일반
        </button>
        <button type="button" role="tab" aria-selected={section === 'recording'} onClick={() => setSection('recording')}>
          기록 저장
        </button>
      </div>

      {section === 'general' && (
        <div role="tabpanel" aria-label="일반" className="settings-section">
          <div className="settings-field">
            <span className="inline">
              <label htmlFor={themeId}>
                <strong>화면 테마</strong>
              </label>
              <Hint text="앱 화면의 밝기를 고릅니다. 다음 실행 때도 유지됩니다." />
            </span>
            <select id={themeId} value={props.theme} onChange={(event) => props.onTheme(event.target.value as Theme)}>
              {THEMES.map((theme) => (
                <option key={theme.value} value={theme.value}>{theme.label}</option>
              ))}
            </select>
          </div>
          <div className="settings-field">
            <span className="inline">
              <label htmlFor={deadbandId}>
                <strong>작은 움직임 숨기기</strong>
                <small>데드밴드</small>
              </label>
              <Hint text="센서 값이 이 크기 이하이면 모든 차트에 0으로 표시합니다. 받은 데이터와 기록은 바뀌지 않습니다." />
            </span>
            <span className="settings-range">
              <input
                id={deadbandId}
                type="range"
                min={0}
                max={MAX_DISPLAY_DEADBAND}
                step={1}
                value={props.deadband}
                aria-valuetext={props.deadband ? `${props.deadband} counts 이하 숨김` : '끔'}
                onChange={(event) => props.onDeadband(event.currentTarget.valueAsNumber)}
              />
              <output htmlFor={deadbandId}>{props.deadband ? `${props.deadband} counts` : '끔'}</output>
            </span>
          </div>
        </div>
      )}

      {section === 'recording' && (
        <div role="tabpanel" aria-label="기록 저장" className="settings-section">
          <p className="settings-intro inline">
            녹화한 기록이 저장되는 폴더입니다.
            <Hint text="차트 › 기록 › 「기록 목록」이 이 폴더의 기록을 보여 줍니다. 위치는 앱을 시작할 때 정해지며 앱에서는 바꿀 수 없습니다." />
          </p>
          <div className="settings-path">
            {props.recordingDir ? <code title={props.recordingDir}>{shortPath(props.recordingDir)}</code> : <span>{props.recordingDirProblem}</span>}
            <button type="button" className="btn" disabled={Boolean(props.recordingDirProblem)} title={props.recordingDirProblem ?? undefined} onClick={openFolder}>
              폴더 열기
            </button>
          </div>
          {folderNote && <ErrorText>{folderNote}</ErrorText>}
        </div>
      )}
    </Dialog>
  )
}
