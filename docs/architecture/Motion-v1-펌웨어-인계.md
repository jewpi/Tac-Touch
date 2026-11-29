# Motion v1 펌웨어 인계

상태는 S15P31C105-373 인계 초안이다. 대상은 Nano 33 IoT와 GIGA R1 WiFi CM7의 기본 Motion v1 스케치다. MCU가 보내는 원시 34열, 요청 기반 FULL, 수집과 선택 필드의 연결점을 설명한다. 기본 빌드는 `algo=none algo_rev=0`으로 원시 측정을 송신한다. `MOT_SLIP_COLUMNS=1` 빌드는 S15P31C105-331의 [슬립 선택 열](#슬립-선택-열-s15p31c105-331)(`algo=slip_score algo_rev=1`)을 붙인다. 명령·응답 문법과 유효성 규칙은 [Motion FULL 통신 계약](Motion-FULL-통신-계약.md)을 따른다.

## 소프트웨어 구조

두 보드는 스케치 폴더별로 빌드한다. Nano의 SERCOM4 I²C·Native USB와 GIGA의 GPIO I²C·GIGA USB는 보드별 어댑터에서 처리한다. 아래 공통 흐름은 Nano 소스 링크로 설명하며 GIGA에도 같은 수집과 인계 경계를 둔다.

```mermaid
flowchart TB
    sensors["MOT6010 × 8 · I²C MUX"]
    pc["PC Core · GUI"]

    subgraph mcu["MCU · Nano 33 IoT / GIGA CM7"]
        i2c["보드별 I²C 어댑터"]
        bus["SensorBus · SensorProtocol"]
        app["AutoSelectApp · 수집 일정 / 채널 상태 / 복구"]
        frame["검증된 원시 프레임 · 채널별 값 / 유효성 / 취득 시각"]

        slip["SlipEstimator · 장서진 담당"]
        codec["송신 인코더 · Motion v1 / 49열 호환 빌드"]
        dataQueue["측정 큐 · 고정 크기"]
        controlQueue["제어 응답 큐"]
        tx["CsvOutput · USB 송신"]
        usb["보드별 USB CDC"]

        command["Motion v1 명령 처리"]
        full["MotionFull · 검사 상태 / 보고 기한"]
        qualify["QualificationTask · 부팅 / FULL 선별"]

        i2c --> bus --> app --> frame --> codec --> dataQueue --> tx --> usb
        frame -.->|읽기 전용 입력| slip
        slip -.->|같은 프레임의 선택 결과| codec

        usb -.->|명령 수신| command
        command -.->|START · HEADER · STOP| tx
        command -.->|FULL 요청| full
        full -.-> qualify
        qualify -.->|검사 중 I²C 단독 사용| bus
        full -.->|수집 중지 / 명단 반영 / 복귀| app
        full -.->|ACK · 채널 결과 · END| controlQueue
        controlQueue --> tx
    end

    sensors --> i2c
    usb -->|측정행과 제어 응답| pc
    pc -.->|명령| usb
```

그림은 제안 구조다. 현재 초안은 송신용 `CsvFrame`을 먼저 측정 큐에 넣고, `CsvOutput`이 꺼낼 때 CSV 행으로 인코딩한다. 슬립 선택 결과와 MCU 쪽 FULL 보고 기한은 후속 구현 항목이다.

| 구간 | 현재 책임 |
| --- | --- |
| 센서 수집 | [AutoSelectApp](../../firmware/MOT6010_Nano_MultiRate_CSV/AutoSelectApp.h)이 수집 시점·활성 채널·복구를 관리한다. I²C 읽기 및 MUX 선택·격리는 SensorProtocol·[SensorBus](../../firmware/MOT6010_Nano_MultiRate_CSV/SensorBus.h)가 맡는다. |
| 프레임 확정 | 한 순회의 읽기·격리·품질 캐시 반영 결과를 [AcquisitionFrame](../../firmware/MOT6010_Nano_MultiRate_CSV/AcquisitionFrame.h)에 담는다. `finishScan()`에서 순회 시작·완료 시각, 버스 상태와 채널별 모션·품질 표본을 복사한다. 배열 인덱스는 물리 MUX 채널 ID다. |
| 부팅과 FULL | [QualificationTask](../../firmware/MOT6010_Nano_MultiRate_CSV/QualificationTask.h)를 부팅과 FULL에서 함께 사용한다. 기본 Motion 부팅의 `Probe::Single`은 초기화·안정화 후 완전한 모션·품질 읽기와 MUX 격리를 한 번 확인한다. PC의 `FULL <id>`는 채널별 기본 5초 검사다. `MOT_MOTION_FULL=0` 호환 빌드는 기존 채널별 5초 부팅 선별을 사용한다. |
| 송신 | [MotionProtocol](../../firmware/MOT6010_Nano_MultiRate_CSV/MotionProtocol.h)이 원시 열을 인코딩하고, [CsvOutput](../../firmware/MOT6010_Nano_MultiRate_CSV/CsvOutput.h)이 측정행과 제어 응답의 부분 송신을 관리한다. 프레임은 송신 의사와 독립적으로 확정한다. `frame_seq`는 송신 후보를 측정 큐에 넣기 직전에 붙는다. |
| 상태 경계 | 채널의 현재 수집 자격, 런타임 복구 상태, 해당 순회의 모션·IQA 유효성은 독립적이다. [MotionFull](../../firmware/MOT6010_Nano_MultiRate_CSV/MotionFull.h)은 ACK 송신 → 전체 검사 → MUX 최종 격리 → 새 목록 반영 → 채널 결과와 END 보고 순서를 지킨다. 완료 뒤 새 수집을 시작하고, 불완전 종료의 복구는 기존 계약을 따른다. |

## Motion v1 헤더와 호환 형식

`HEADER` 응답은 `#MOTION` 식별행과 CSV 열 이름 행이다. 기본 8채널은 `2 + 4 × 8 = 34`열이다. 채널 수가 다르면 `channels` 목록을 기준으로 필수 열을 계산한다.

| 항목 | 의미 |
| --- | --- |
| `v`, `status_v` | 명령·필수 열 계약 버전과 채널 상태 비트 버전. 현재 값은 각각 `1`. |
| `layout`, `layout_rev`, `channels` | 채널 배치·설치 위치·축 매핑의 식별자와 리비전, 설정된 채널 ID 목록. FULL 통과 명단은 상태 비트로 전달한다. |
| `algo`, `algo_rev` | 선택 결과의 알고리즘·단위·의미를 식별한다. 초안의 `none`과 `0`은 미계산을 뜻한다. |
| `time_ms`, `frame_seq` | MCU 순회 시작 시각과 송신 후보 순번. 둘 다 uint32이며 순번은 같은 부팅의 FULL 전후에 이어진다. 내부 채널별 취득 시각은 `micros()` 계열이다. |
| `chN_raw_dx`, `chN_raw_dy` | 센서 축 기준 signed 12-bit 이동량, 단위 counts. 유효 범위 -2048~2047. |
| `chN_iqa` | 원시 IQA 0~255. 모션과 별도 시점의 품질 캐시이므로 프레임 시각을 IQA 취득 시각으로 해석하지 않는다. |
| `chN_status` | bit0 모션 유효, bit1 IQA 유효, bit2 현재 수집 자격, bit3 overflow. bit0/1이 0인 대응 필드는 빈 칸이다. 유효한 정지값은 숫자 0이다. |

bit2는 기본 부팅의 단일 읽기 확인 또는 최근 FULL에 따라 수집에 포함됐음을 뜻한다. 단일 확인 통과는 내부 `Q_STARTUP_PASS`로 기록한다. 앱에서 채널별 FULL 판정과 완료를 표시할 때는 해당 요청 ID의 `#FULL event=CH`와 `#FULL event=END`를 사용한다. FULL 전후에도 헤더, 설정 채널 목록과 순번을 유지한다.

| 형식 | 사용 경로 |
| --- | --- |
| Motion v1 기본 34열 + 선택 열 | `#MOTION` 식별행과 열 이름으로 수신한다. `algo=slip_score algo_rev=1`은 아래 슬립 선택 열 6개를 붙인다. |
| 49열 CSV | `MOT_MOTION_FULL=0`의 별도 빌드·수신 경로다. [49열 계약](../firmware/MOT6010-8채널-CSV.md)의 상태·무효값과 [CHECK/1 통신](../firmware/센서-점검-통신.md)의 명령·응답 규칙을 사용한다. |
| 로보월드 213/221열 | 기업 Motion 213열과 앱 상태 8열을 붙인 변형이다. [기존 Motion 파서](../../pc/core/sensor/motion_parser.py)와 기존 Hold 입력 경로를 사용한다. |
| 71열 초안 | MCU 슬립과 진단을 함께 싣는 과거 설계 제안이다. 슬립 선택 열과 진단 필드의 설계 비교 자료로 사용한다. |

## 장서진 구현 접점

1. [Nano](../../firmware/MOT6010_Nano_MultiRate_CSV/SlipEstimator.h)·[GIGA](../../firmware/MOT6010_GIGA_MultiRate_CSV/SlipEstimator.h)의 `SlipEstimator.h`에 같은 계산을 구현한다. `update(const AcquisitionFrame&)`는 순회 확정 시 호출된다. `motionUsable(ch)`와 `qualityUsable(ch)`로 입력을 고르고, 보관할 값은 복사한다. 모션의 `Sample.atUs`는 레지스터 읽기가 끝난 시각이다. 후속 MUX 격리 결과를 반영한 프레임 유효성을 사용하며 시각 차이는 uint32 래핑을 고려한다.
2. `reset()`은 부팅, 성공한 FULL의 수집 복귀, 공유 버스의 연속성이 끊긴 시점에 호출된다. `resetChannel(channelId)`는 런타임 복구에서 해당 센서를 재초기화하기 전에 호출된다. 경계 이후의 유효 표본으로 이력을 시작한다. 부팅·FULL 검사 표본은 런타임 계산 입력과 분리한다.
3. 선택 열을 설계할 때 이름, 단위, 유효 범위, 누락 표현, 결과의 기준 시각과 필요한 채널을 정한다. 계산 결과를 해당 순회의 송신용 `CsvFrame`에 함께 넣도록 연결하고, `MotionProtocol::formatDescription()`과 `formatFrame()`에 같은 열 정의를 적용한다. 계산 결과의 의미가 바뀌면 `algo_rev`에 반영한다. 미계산 결과는 유효한 수치 0과 구별한다.

## 슬립 선택 열 (S15P31C105-331)

`MOT_SLIP_COLUMNS=1`로 빌드하면 식별행이 `algo=slip_score algo_rev=1`이 되고 필수 34열 뒤에 6열을 붙인다. 기본값 `0`은 기존 `algo=none` 34열이다. 계산은 [SlipEstimator](../../firmware/MOT6010_Nano_MultiRate_CSV/SlipEstimator.h)가 순회마다 하고, 같은 순회의 행에 싣는다. Nano와 GIGA는 같은 파일을 쓴다.

| 열 | 단위·범위 | 계산 없음 |
| --- | --- | --- |
| `left_slip_cps`, `right_slip_cps` | 팁 속도의 최근 0.3초 평균, counts/s 정수 | 빈 칸 |
| `left_slip_score`, `right_slip_score` | 0.000~1.000, 소수 셋째 자리 | 빈 칸 |
| `left_slip_channels`, `right_slip_channels` | 이번 순회에 속도를 낸 채널 수 0~4 | 항상 숫자 |

1. 채널 속도는 같은 채널의 연속 유효 읽기 두 개로 √(dx²+dy²) ÷ 읽기 간격(`Sample.atUs`)이다. 첫 읽기, 무효 순회 뒤, 간격이 `MOT_SLIP_MAX_INTERVAL_US`(기본 30 ms)를 넘는 읽기는 짝을 새로 시작하고 속도를 내지 않는다.
   - `reset()`은 모든 이력을 지우고 호출된 순회의 표본도 쓰지 않는다. 공유 버스 복구는 순회 도중에 일어나므로, 복구 전 표본이 새 짝을 시작하지 않게 하기 위해서다. 첫 속도는 경계 뒤 유효 읽기 두 번으로 낸다.
   - 부팅과 성공한 FULL의 수집 복귀도 `reset()`을 부르므로, 복귀 직후 첫 순회는 계산에서 빠진다. 그래서 FULL 직후 첫 두 행은 슬립 값이 빈 칸(채널 수 0)이고, 세 번째 행부터 다시 계산된다.
   - `resetChannel(ch)`는 그 채널의 짝을 끊고 그 채널이 속한 팁의 창을 비운다. 창에는 팁 최댓값만 남아 어느 채널에서 왔는지 모르므로, 재초기화한 채널의 이전 기여가 점수에 남지 않게 한다.
2. 팁 속도는 그 순회에서 팁 채널 속도의 최댓값이다. rev 1의 배치는 ch0~3 왼쪽, ch4~7 오른쪽으로 고정한다(`MOT_SLIP_LEFT_MASK`·`MOT_SLIP_RIGHT_MASK`를 바꾸면 빌드가 거절된다). 다른 배치는 새 `algo_rev`로 정의한다.
3. 평균은 시작 시각이 최근 `MOT_SLIP_WINDOW_MS`(300 ms) 안인 순회의 팁 속도 평균이다. 한 순회의 튐을 희석한다. 창 안에 팁 속도가 없으면 계산 없음이다.
4. 점수는 (평균 − `MOT_SLIP_FLOOR_CPS` 200) ÷ (`MOT_SLIP_CEILING_CPS` 3000 − 200)을 0~1로 자른 값이다. 보정 여부를 정하는 임계값은 PC에서 정한다.

MCU 점수와 PC 임계값의 분담은 결정 D-33을 따른다. 기본값의 근거는 2026-11-12 SSAFY 교육장의 손 문지르기 기록이다(센서 4개, 그리퍼 고정). 0.3초 평균 기준 정지 최대 101 counts/s, 글자 인쇄 종이 천천히 중앙 약 860, 빠르게 약 2,700, 투명 물통 눈금면 약 550이었다. 같은 기록을 이 코드에 재생하면 정지 점수는 모두 0, 천천히 중앙 0.205, 빠르게 0.866이다. 물통이 자기 무게로 미끄러지는 실제 파지 시험은 아직 없다. 창이나 점수 범위를 바꿔 배포하면 `algo_rev`를 올린다. 슬립 설정의 범위 검사는 `MOT_SLIP_COLUMNS=1` 빌드에만 적용한다.

PC Core는 현재 선택 열을 원문(`raw_motion`)으로만 보존한다. GUI 표시와 보정 입력에 쓰려면 위 열의 해석과 검증을 Core에 추가해야 한다.

## 헤더 변경의 앱 영향

| 연결 구간 | 현재 동작 | 헤더·배치 변경 시 |
| --- | --- | --- |
| [Motion 연결](../../pc/core/sensor/motion_connection.py) · [CSV 파서](../../pc/core/sensor/motion_v1.py) | 식별행과 헤더를 확인한다. 필수 열을 이름으로 읽고 선택 열은 원문 `raw_motion`에 보존한다. 연결 중 다른 헤더는 프로토콜 오류다. | 필수 열·문법을 유지하면 이름 기반 CSV 파서를 재사용한다. 새 `algo`의 선택 값에 대해서는 유효성·자료형·단위를 해석하는 변환을 둔다. |
| [Core 정규화·발행](../../pc/core/application/runtime.py) | Motion v1 원시 프레임은 `sensor/frame`으로 발행된다. 설치 프로필의 v1 보정 입력은 현재 호환 상태로 인정되지 않는다. | 지원하는 `layout`·`algo` 및 리비전과 필수 선택 열을 검증한 뒤, GUI와 제어가 공유할 자료형을 만든다. FULL·재연결 뒤의 새 프레임인지 확인한다. |
| [GUI 메시지 검사](../../dashboard/tactile-gui/src/renderer/src/core/sensorMessage.ts) · [GUI 타입](../../dashboard/tactile-gui/src/renderer/src/contracts/protocol.ts) | 원시 이동량과 채널 읽기 상태로 센서를 표시한다. | 슬립 결과를 표시하려면 Core가 발행하는 자료형을 GUI 계약에 추가하고 모니터링 화면·기록 재생의 적용 범위를 확인한다. |
| [Core 배치 확인](../../pc/core/application/runtime.py) · [GUI 자동 배치](../../dashboard/tactile-gui/src/renderer/src/state/boardDisplayLayout.ts) | 새 보드 연결에서 등록된 펌웨어의 기대 `layout`·`layout_rev`와 채널이 일치하고 유효 표본을 받으면, Core가 등록된 `display_layout`을 보낸다. GUI는 그 행·열과 채널 순서로 센서 그룹을 배치한다. | 센서 위치를 바꾸면 펌웨어의 배치 식별자·리비전과 앱에 등록된 기대 프로토콜·`display_layout`을 함께 맞춘다. 미등록 배치는 원시값 수신과 수동 배치가 가능하다. 기존에 저장한 배치는 유지한다. |
| [파지 보정 정책](../../pc/core/control/hold_policy.py) | 기존 Motion 입력의 슬립 점수·판정·유효성·시각 등으로 보정한다. Motion v1은 현재 Hold 입력으로 연결되지 않는다. | 입력 의미가 같으면 기존 Hold 입력으로 매핑한다. 단위·점수 의미가 달라지면 임계값과 판단을 별도 검증한다. 유효하지 않거나 오래된 값은 제어 입력에서 제외한다. |
| [펌웨어 업로드 확인](../../pc/core/application/firmware_jobs.py) | 등록 이미지의 기대 프로토콜을 새 연결의 헤더와 대조한다. | 헤더나 식별 정보가 바뀐 이미지를 등록할 때 기대 프로토콜과 검증용 입력을 함께 갱신한다. |

## 검증 경계

- Nano·GIGA 각각에서 기본 Motion과 49열 호환을 컴파일한다. 양 보드 호스트 검사에서 시작 시 단일 확인, 기존 FULL·수집 복귀, 채널 제외, 유효한 0과 무효값, 부분 송신을 대조한다.
- [펌웨어–Core 연동 검사](../../pc/core/tests/test_motion_firmware_e2e.py)와 [파서 검사](../../pc/core/tests/test_motion_v1.py)로 기존 34열과 FULL 수신을 확인한다. 선택 열을 도입할 때는 합성 행으로 필드 해석, GUI 표시, 지원하지 않는 조합의 보정 차단을 추가 대조한다.
- MCU 쪽 FULL 보고 기한은 후속이다. USB가 연결 상태로 남아 송신을 계속 0바이트씩 받아들이면 `MotionFull`은 `Reporting`에서 END 완료를 기다린다. Core는 자체 수신 기한으로 미확인 상태에 들어간다. MCU 보고 기한과 명시 복구를 연결할 때 이 상황과 END 도중 단절을 회귀 조건으로 포함한다.
- 실제 보드의 USB·센서·수집률 및 새 슬립 계산의 물리 검증은 인수 단계에 남는다.
