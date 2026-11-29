export type CorrectionPolicy = 'bounded_step' | 'hold_motion'

export function slipThresholdSettings(value: number): { slip_trigger_score: number; slip_release_score: number; position_relax_score_threshold: number } {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) throw new Error('슬립 점수 임계값은 0보다 크고 1보다 작아야 합니다')
  return { slip_trigger_score: value, slip_release_score: value, position_relax_score_threshold: value }
}

/** Keep the GUI's upper bound identical to the policy limit checked by the backend. */
export function correctionStartBody(input: {
  deviceKey: string; generation: number; source: string; inputFormat: string | undefined
  policy: CorrectionPolicy; position: number; force: number; maximum: number; slipThreshold?: number
}): Record<string, unknown> {
  const { deviceKey, generation, source, inputFormat, policy, position, force, maximum } = input
  if (!deviceKey || !source || !['csv', 'csv_v2', 'motion'].includes(inputFormat ?? '')) throw new Error('연결된 센서의 입력 형식을 먼저 확인하세요')
  if (![generation, position, force, maximum].every(Number.isSafeInteger) || generation < 0 || position < 0 || position > 1000 || force < 0 || force > 100 || maximum < 0)
    throw new Error('위치·힘·최대 보정량의 허용 범위를 확인하세요')
  if ((inputFormat === 'motion') !== (policy === 'hold_motion')) throw new Error('Motion 입력은 hold_motion, 일반 CSV는 bounded_step 정책을 선택하세요')
  if (policy === 'hold_motion' && (maximum < 1 || maximum > position - 50)) throw new Error('Motion 보정은 1 ≤ 최대 보정량 ≤ 시작 위치 − 50이어야 합니다')
  return { action: 'start', device_key: deviceKey, generation, source, policy, anchor_position: position, force, max_close_delta: maximum,
    ...(policy === 'hold_motion' ? { settings: { min_grip_position: 50, position_feedback_max_close_delta: maximum,
      ...(input.slipThreshold === undefined ? {} : slipThresholdSettings(input.slipThreshold)) } } : {}) }
}
