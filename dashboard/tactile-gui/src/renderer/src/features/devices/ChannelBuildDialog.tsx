// 채널 설정 빌드: choose the board's MUX channels and serial settings and get the 4MOT sketch's
// configuration constants to paste into a copy of the sketch. No compile or upload from the app.

import { useState, type ReactElement } from 'react'
import { NumberInput } from '../../shared/ui/NumberInput'
import { BAUD_RATES, configCode, configProblem, DEFAULT_CONFIG, I2C_CLOCKS, type ChannelConfig } from '../../model/firmwareConfig'
import { Dialog } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'

const MUX_ADDRESSES = [0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77]
const MUX_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7]

export function ChannelBuildDialog(props: { board: string; onClose: () => void }): ReactElement {
  const [config, setConfig] = useState<ChannelConfig>(DEFAULT_CONFIG)
  const [copied, setCopied] = useState(false)
  const set = (patch: Partial<ChannelConfig>): void => {
    setConfig((current) => ({ ...current, ...patch }))
    setCopied(false)
  }
  const toggle = (ch: number): void =>
    set({ muxChannels: config.muxChannels.includes(ch) ? config.muxChannels.filter((c) => c !== ch) : [...config.muxChannels, ch].sort((a, b) => a - b) })

  const problem = configProblem(config)
  const code = problem ? '' : configCode(config, new Date().toLocaleString('sv-SE'))
  const fileName = `${props.board.replace(/[^\w-]+/g, '_')}_channel_config.h`

  const save = (): void => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([code], { type: 'text/plain' }))
    link.download = fileName
    link.click()
    URL.revokeObjectURL(link.href)
  }

  return (
    <Dialog
      panelId="channel_build"
      title="채널 설정 빌드"
      subtitle={`${props.board} · dxdy_value_iqa_GIGA_4MOT 설정 상수`}
      wide
      onClose={props.onClose}
      footer={
        <>
          <button
            type="button"
            className="btn push-left-btn"
            disabled={Boolean(problem)}
            onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true))}
          >
            {copied ? '복사됨' : '복사'}
          </button>
          <button type="button" className="btn primary" disabled={Boolean(problem)} onClick={save}>
            파일로 저장
          </button>
        </>
      }
    >
      <div className="field">
        <label className="field-label" htmlFor="build-mux">
          MUX 주소
        </label>
        <select id="build-mux" className="text-input mono" value={config.muxAddress} onChange={(e) => set({ muxAddress: Number(e.target.value) })}>
          {MUX_ADDRESSES.map((a) => (
            <option key={a} value={a}>
              0x{a.toString(16)}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <span className="field-label">MUX 채널 (순서대로 ch0, ch1, …)</span>
        <div className="channel-chips" role="group" aria-label="MUX 채널">
          {MUX_CHANNELS.map((ch) => (
            <label key={ch} className="chip-check mono">
              <input type="checkbox" checked={config.muxChannels.includes(ch)} onChange={() => toggle(ch)} />
              CH{ch}
            </label>
          ))}
        </div>
      </div>
      <div className="inline">
        <label className="inline">
          통신 속도
          <select className="text-input mono" value={config.serialBaud} onChange={(e) => set({ serialBaud: Number(e.target.value) })}>
            {BAUD_RATES.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </label>
        <label className="inline">
          I²C
          <select className="text-input mono" value={config.i2cClockHz} onChange={(e) => set({ i2cClockHz: Number(e.target.value) })}>
            {I2C_CLOCKS.map((c) => (
              <option key={c} value={c}>
                {c / 1000}kHz
              </option>
            ))}
          </select>
        </label>
        <label className="inline">
          샘플 주기
          <NumberInput className="num-input wide" min={1000} step={1000} value={config.samplePeriodUs} onValue={(value) => set({ samplePeriodUs: value })} />
          µs
        </label>
      </div>
      {problem ? (
        <ErrorText>
          {problem}
        </ErrorText>
      ) : (
        <pre className="code-preview" aria-label="생성된 설정 코드">
          {code}
        </pre>
      )}
    </Dialog>
  )
}
