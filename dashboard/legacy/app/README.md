# Tactile Monitor (PC 앱 시제품)

- 기존 시제품 보관본. 현행 앱은 [tactile-gui](../../tactile-gui/README.md), 다음 세대의 탐색 시제품은 [Tactile-Touch-GUI 보관본](../../legacy2/Tactile-Touch-GUI/README.md)에서 확인한다. 아래 실행·구조·동작 설명은 이 보관 시제품을 기준으로 한다.
- 상태: **제안**. Electron + React + TypeScript 시제품. 프레임워크 최종 결정은 팀 협의 필요.
- 목적: 촉각 센서 2×2 칸 상태, 미끄러짐 이동량, 그리퍼 상태를 한 화면에서 확인하고 감지·보정 값을 조정.
- 현재 동작: 더미 장비로 40초 시연 자동 반복. 실제 장비는 센서 CSV 표시만 연동 가능.
- 수치·기준값: 합성 예시. 실제 판정 기준·통신 규격은 미정.

- 개발 진입점: [공통 절차](../../../docs/workflows/개발-작업-절차.md) · [개발 검사 환경·범위](../../../docs/workflows/개발-검사.md) · [장비 가드레일](../../../docs/workflows/장비-작업-가드레일.md).
- 실제 포트 연결 시 `device:send`가 명령을 전송한다. 화면 일시정지·연결 해제·ACK를 실물 안전 정지 증거로 취급하지 않는다.

## 실행

```bash
npm install        # 처음 한 번
npm run dev        # 개발 모드 (코드 저장 시 바로 반영)
npm run build      # 앱 번들 빌드 (장비 연결 없음)
npm start          # 이미 빌드한 앱 실행
npm run check      # 타입 검사 + lint + 테스트 (커밋 전에 실행)
npm run dist       # Windows 설치 파일·실행 파일 → dist/
```

| 명령 | 내용 |
| --- | --- |
| `npm test` | 파서·더미 장비·판정 테스트 (Vitest) |
| `npm run typecheck` | 타입 검사 |
| `npm run lint` | ESLint |
| `npm run format` | Prettier로 코드 모양 정리 |

- 반복 비교용 정상 센서 입력: [CSV 생성 도구·고정 예제·기대 결과](../../../tools/test-input/README.md). `npm test -- tests/normalCsv.test.mjs`로 기존 파서와 대조한다. GUI 시연용 더미와 별도의 합성 시험 자료다.

- 필요 환경: Windows 10/11 64비트, Node.js LTS(24 이상).
- `npm install` 뒤 경고 `install scripts not yet covered by allowScripts`가 나오면: `npm rebuild electron esbuild @serialport/bindings-cpp`.
- `npm run dist`에서 `Cannot create symbolic link` 오류: Windows 권한 문제. `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign`의 `.7z`를 같은 폴더의 `winCodeSign-2.6.0`에 7-Zip으로 풀고 다시 실행(맥용 파일 2개 오류는 무시).

## 화면

| 영역 | 내용 |
| --- | --- |
| 상단 바 | 연결 상태, 수신율, 정상 센서 칸 수, 시연 재시작·화면 멈춤·연결 해제 |
| 상태 줄 | 안정 / 전조 / 미끄러짐 / 센서 확인 / 대기 + 이유 + 간격·보정 횟수·지연 |
| 그리퍼 | 집게 그림 + 손가락별 2×2 칸 (색 = 상태, 화살표 = 방향, 숫자 = 이동량) |
| 그래프 | 미끄러짐 이동량, 전조·미끄러짐 기준선, 보정 시점 |
| 사이드바 | 파지 시작/놓기, 자동/수동, 보정 비율, 기준값, 샘플링, 이벤트 목록 |
| 설정 | 감지·보정 세부값, 센서 배치 (장비 연동 미구현) |

## 구조

```
src/
  shared/                 main과 화면이 함께 씀 (Electron·React 의존 없음)
    sensorLayout.ts       센서 배치 단일 정의: 손가락, 칸 수, 칸 위치 이름
    types.ts              장비 ↔ 앱 데이터 형식
    protocol.ts           펌웨어 CSV 파서, 명령 만들기
    detect.ts             칸 이동량, 손가락 미끄러짐 형태 계산
  main/
    index.ts              창, 시리얼 연결, 16 ms 단위로 화면에 전송
    mockDevice.ts         더미 장비 (펌웨어와 같은 CSV + 40초 시나리오)
  preload/                main ↔ 화면 연결 (window.tac)
  renderer/src/
    config.ts             화면 동작 상수 (버퍼 길이, 색 유지 시간 등)
    state/buffers.ts      고속 데이터 링 버퍼 (React 밖)
    state/judge.ts        표시용 판정 (순수 함수, 테스트 있음)
    state/events.ts       이벤트 기록 규칙
    state/engine.ts       수신 → 버퍼 → 판정 → store 연결
    state/store.ts        화면 상태 (Zustand)
    canvas/               그리퍼·센서 칸 그리기
    hooks/useConnection   장비 연결 동작
    components/           화면 부품, components/ui는 shadcn/ui
resources/icon.png        앱 아이콘
```

### 자주 하는 변경

| 하고 싶은 것 | 고칠 곳 |
| --- | --- |
| 손가락·센서 추가, 칸 배치 변경 | `src/shared/sensorLayout.ts` |
| 색 유지 시간, 그래프 범위 등 | `src/renderer/src/config.ts` |
| 전조·미끄러짐 판정 방식 | `src/renderer/src/state/judge.ts` (+ `judge.test.ts`) |
| 펌웨어 출력·명령 형식 | `src/shared/protocol.ts` (+ `protocol.test.ts`) |
| 시연 시나리오 | `src/main/mockDevice.ts` |
| 색·글꼴 | `src/renderer/src/styles.css` |

- 그리퍼 그림(`canvas/gripper.ts`)과 더미 시나리오: 2지 그리퍼 기준. 손가락 3개 이상이면 별도 수정 필요.

## 기술 스택

| 기술 | 역할 |
| --- | --- |
| Electron | PC 프로그램 실행, 시리얼 포트 접근 |
| React + TypeScript | 화면 부품, 데이터 형식 검사 |
| Tailwind CSS + shadcn/ui (Radix UI) | 스타일, 버튼·선택창·슬라이더·툴팁 |
| Canvas | 그리퍼·2×2 칸 그리기 (초당 약 60번) |
| uPlot | 실시간 그래프 |
| serialport | USB 시리얼 통신 |
| Zustand | 화면 상태 |
| Vitest, ESLint, Prettier | 테스트, 코드 검사, 코드 모양 |
| IBM Plex Sans KR | 글꼴 (OFL, 앱에 포함) |

- 라이선스: 모두 허용형(MIT, Apache-2.0, ISC, OFL). Arduino Core는 LGPL로 수정 없이 사용.

## 데이터 형식

- 펌웨어 출력: 제공 `dxdy_value_iqa_GIGA_4MOT.ino` 형식(21열 CSV)을 그대로 읽음. 읽기 실패 칸 `0,0,0,0,255`.
- `$`로 시작하는 줄: **통신 규격 가안**. 펌웨어 담당과 합의 전 (`src/shared/protocol.ts`).
  - MCU → PC: `$GRIP,<파지 0|1>,<간격 mm>,<보정 횟수>,<지연 ms|->`, `$ACK,<명령>`
  - PC → MCU: `$SET,ratio=..,warn=..,slip=..,rate=..,auto=..`, `$GRIP_START,init=..`, `$RELEASE`
  - 현재 제공 펌웨어는 이 줄을 주고받지 않음 → 실제 장비에서는 센서 표시만 동작, "장비에 적용"은 2초 뒤 응답 없음.

## 미정

- 미끄러짐·전조 판정 기준 (화면의 12 / 25 counts는 예시)
- 2×2 칸 실제 배치, dx·dy 축 방향
- 양쪽 손가락 센서의 PC 연결 방식 (보드 2개 또는 MUX 2개)
- 그리퍼 상태·설정 명령 통신 규격
- 프레임워크 최종 결정 (Electron 시제품 / PySide6 제안)
