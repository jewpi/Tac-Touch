// 토큰 대비 기준선(2026-11-12, styles.css 기준). 키는 '테마 글자·점·경계 토큰/바탕 토큰', 값은 지금 명암비.
// 기준: 글자 4.5:1, 상태 점(--ok·--warn·--alert)·경계(--line·--line-2·--line-strong·--line-control) 3:1. 반투명 토큰은 바탕에 겹쳐 잰다.
// 목록 밖 미달이 생기거나 목록 안 조합이 기준을 넘으면 src/renderer/src/guiQa.test.ts가 실패한다. 고치면 여기서 뺀다.
// P2a(2026-11-12): --ink-3 남은 미달은 D10에 따라 그 바탕 위 3차 글자를 --ink-2로 바꿔 실제로 쓰이지 않는 조합이다. --line·--line-2·--line-strong은 장식 구분선이고 컨트롤 경계는 --line-control(3:1 통과)로 옮겼다.
export const KNOWN_CONTRAST_FAILURES: Record<string, number> = {
  'light --ink-3/--chrome': 4.24,
  'light --ink-3/--fill': 3.8,
  'light --ok-ink/--fill': 4.26,
  'light --warn-ink/--bg-2': 4.46,
  'light --warn-ink/--chrome': 4.19,
  'light --warn-ink/--fill': 3.76,
  'light --ok/--chrome': 2.9,
  'light --ok/--fill': 2.61,
  'light --line/--bg': 1.25,
  'light --line/--bg-2': 1.25,
  'light --line/--chrome': 1.25,
  'light --line/--fill': 1.25,
  'light --line-2/--bg': 1.25,
  'light --line-2/--bg-2': 1.25,
  'light --line-2/--chrome': 1.25,
  'light --line-2/--fill': 1.25,
  'light --line-strong/--bg': 1.41,
  'light --line-strong/--bg-2': 1.41,
  'light --line-strong/--chrome': 1.41,
  'light --line-strong/--fill': 1.4,
  'dark --ink-3/--fill': 3.76,
  'dark --line/--bg': 1.35,
  'dark --line/--bg-2': 1.36,
  'dark --line/--chrome': 1.32,
  'dark --line/--fill': 1.37,
  'dark --line-2/--bg': 1.35,
  'dark --line-2/--bg-2': 1.36,
  'dark --line-2/--chrome': 1.32,
  'dark --line-2/--fill': 1.37,
  'dark --line-strong/--bg': 1.72,
  'dark --line-strong/--bg-2': 1.73,
  'dark --line-strong/--chrome': 1.69,
  'dark --line-strong/--fill': 1.71
}
