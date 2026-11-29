// 화면 동작에 쓰는 상수. 값을 바꿀 때는 여기만 고친다.

/** 칸별 이동량 버퍼 길이 (100 Hz에서 5초) */
export const BUFFER_LEN = 500

/** 이동량 그래프 y축 최대값이자 화살표 최대 길이 기준 (counts) */
export const SPEED_AXIS_MAX = 40

/** 전조·미끄러짐 색을 유지하는 시간. 순간 값이 내려가도 깜빡이지 않게 */
export const HOLD_WARN_MS = 500
export const HOLD_SLIP_MS = 1200

/** 보정 직후 상태 줄을 "미끄러짐"으로 유지하는 시간 */
export const SLIP_LATCH_MS = 1600

/** 같은 손가락의 전조 이벤트를 다시 기록하기까지의 간격 */
export const WARN_EVENT_COOLDOWN_MS = 3000

/** 상태 줄·이벤트 판정 주기 (초당 약 8번) */
export const EVALUATE_INTERVAL_MS = 120

/** 그래프 갱신 간격 (약 30 fps) */
export const CHART_FRAME_MS = 33

/** 화살표 평균에 쓰는 최근 샘플 수 */
export const ARROW_AVG_SAMPLES = 5

/** 한 번 파지할 때 최대 보정 횟수 (표시용, 실제 제한은 MCU) */
export const MAX_CORRECTIONS = 3

/** 이벤트 목록 최대 개수 */
export const MAX_EVENTS = 200

/** 설정 적용 응답(ACK)을 기다리는 시간 */
export const ACK_TIMEOUT_MS = 2000
