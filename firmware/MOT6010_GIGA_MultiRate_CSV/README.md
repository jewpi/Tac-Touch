# MOT6010 GIGA R1 WiFi — 8채널 수집 시험본

Nano의 수집·선별·자동 복구·49필드 CSV 동작을 GIGA용 I²C·USB 구현으로 옮기는 **중간 단계 시험본**이다. [Nano 코드](../MOT6010_Nano_MultiRate_CSV/README.md)는 별도 폴더로 보존한다. 슬립 점수는 `MOT_SLIP_COLUMNS=1` 빌드의 Motion v1 선택 열로 Nano와 같은 코드를 쓴다. GIGA 실물에서는 확인하지 않았다.

현재 CSV v3는 무효 그룹을 0으로 채운다. 정상 정지의 0과 구별하려면 **`status & 1`일 때만 dX/dY, `status & 2`일 때만 품질을 사용**한다. 49필드 헤더·상태 비트와 100Hz/10Hz·5초 검증·D6 RST·자동 복구는 유지한다. 동봉 파서는 기존 v2 표시값도 수용한다.

## Motion 전체 재검사 기본 빌드

이 스케치의 기본 USB 출력은 Motion v1이다. `START`와 `HEADER`를 받은 뒤 식별행·헤더·원시 측정행을 보내고, `FULL <id>`는 설정된 채널을 기본 5초씩 전체 검사한다. S15P31C105-373 기본 빌드는 부팅 때 채널별 초기화와 단일 모션·품질 읽기 및 격리를 확인한다. [Motion v1 인계 문서](../../docs/architecture/Motion-v1-펌웨어-인계.md)에서 구조·필드·앱 영향을 확인한다. 응답은 같은 32자리 소문자 hex ID의 ACK·채널 결과·END다. 검사 중 `STOP`은 스트림만 끄고, 정상 종료 뒤에도 다시 `START`하기 전까지 측정행을 보내지 않는다. 기본 알고리즘은 `algo=none`이며, 기존 213/221열 Motion과 구분한다. `MOT_SLIP_COLUMNS=1` 빌드는 팁별 슬립 속도·점수·채널 수 6열을 붙인다(`algo=slip_score algo_rev=1`, [슬립 선택 열](../../docs/architecture/Motion-v1-펌웨어-인계.md#슬립-선택-열-s15p31c105-331)).

Motion v1에서 수락한 FULL이 시간 초과·최종 버스 격리 실패·커밋 전 단절로 끝나면 `incomplete`를 설정한다. ACK의 마지막 LF 송신을 기다리던 중 보드가 단절을 감지하면 센서 I²C를 시작하지 않은 경우에도 같은 보류 규칙을 적용한다. 단절 뒤 이전 결과는 재전송하지 않는다. `incomplete` 동안 새 ID의 FULL도 거절하며, 정상 측정 복귀는 운영자가 전원을 다시 인가하고 새 부팅과 수신을 확인한 뒤에 진행한다.

GIGA R1 WiFi CM7의 고정 코어로 기본 Motion 프로필과 기존 49열 프로필을 각각 컴파일할 수 있다.

```bash
arduino-cli compile --fqbn arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none --warnings all firmware/MOT6010_GIGA_MultiRate_CSV
arduino-cli compile --fqbn arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none --warnings all --build-property 'compiler.cpp.extra_flags=-DMOT_MOTION_FULL=0' firmware/MOT6010_GIGA_MultiRate_CSV
arduino-cli compile --fqbn arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none --warnings all --build-property 'compiler.cpp.extra_flags=-DMOT_SLIP_COLUMNS=1' firmware/MOT6010_GIGA_MultiRate_CSV
```

아래 49열 CSV 설명은 두 번째 호환 프로필에 적용한다. 호스트 검사에서 모의 USB와 I²C로 경계를 확인하며 실물 USB·센서와 운영 처리량은 별도 확인이 필요하다.

## 49열 CSV 호환 프로필의 CHECK/1 점검 · 340/341

QUICK·FULL과 공통 명령/응답의 **MR 검토용 구현·미병합**이다. FULL은 부팅의 단계별 초기화/선별을 재사용해 제외 채널도 검사하고 전체 완료 때만 새 명단을 반영한다. `MOT_MOTION_FULL=0`의 CHECK/1 FULL은 중단 시 `incomplete`로 수집을 보류한다. 같은 부팅에서 바인딩과 실행 조건을 확인한 뒤 더 큰 job 번호의 명시적 FULL로 재시도할 수 있다. 기존 49필드 CSV와 GIGA 전용 GPIO I²C·USB는 유지한다. [센서 점검 통신 정본](../../docs/firmware/센서-점검-통신.md)에서 상관 session·명령·결과·수집 복귀를 확인한다.

앱 342/343/344·GUI 346은 미연결, 실물은 미검증이다. 보정·기록·예약 등의 앱 실행 제한은 MCU가 검사하지 못하며 실제 앱 명령은 344 연결 뒤에만 허용한다. Nano와 같은 `CheckProtocol.h`·`QuickCheck.h`·`QualificationTask.h`를 로컬 미러로 포함해 독립 배포하고, parity 검사를 유지한다. 추가 외부 라이브러리·전체 HAL 공통화나 기업 Motion 진단 확장은 도입하지 않는다.

## 설명 문서

- 전체 전달 안내: 두 보드 선택·실행 순서·후속 적용.
- 하드웨어 구성·사진: **사진은 Nano 구성**이다. GIGA용 핀 표와 D6 RST 연결을 확인한다.
- MCU 코드 구성: 공통 기능·파일 역할·보드별 구현 차이.
- [시리얼·49필드 CSV](../../docs/firmware/MOT6010-8채널-CSV.md): 전체 헤더·상태·진단·실제 Hz 해석.

## 열기와 연결

1. Arduino Mbed OS GIGA Boards **4.6.0**의 **GIGA R1 WiFi / CM7**를 선택한다. [MOT6010_GIGA_MultiRate_CSV.ino](MOT6010_GIGA_MultiRate_CSV.ino)를 같은 폴더의 헤더 전체와 함께 연다. 추가 외부 라이브러리는 없다.
2. **D20/SDA → MUX SDA, D21/SCL → MUX SCL**, 공통 GND와 확인한 3.3V 전원을 사용한다. **D6 → MUX /RST, /RST → 10kΩ → 3.3V**를 연결한다. GIGA 자체 RESET 핀과 구분한다.
3. 대상 보드·포트를 확인해 업로드한다. native USB 시리얼 모니터를 921600 설정·DTR 활성으로 한 곳에서만 연다.
4. 기본 Motion은 단일 확인 뒤 `START`·`HEADER`로 원시 프레임을 받는다. 49열 호환 빌드는 채널별 기본 5초와 초기화·재시도 시간이 지나면 데이터를 보낸다. 두 빌드의 수집 목표는 모션 100Hz·품질 10Hz이며 실제 Hz는 `# PERF`·`# RATES`로 확인한다.

GIGA 시험본은 동기 블로킹 Wire 호출 대신 **GPIO 오픈드레인 I²C**를 사용한다. D20/D21에 외부 3.3V 풀업이 필요하며 내부 풀업을 켜지 않는다. 같은 핀을 Wire/Wire1 등 다른 드라이버로 함께 구동하지 않는다. 설정400kHz는 상한 목표로 실제 SCL과 수집 Hz는 GPIO/인터럽트 오버헤드에 따라 낮아질 수 있다.

기본 **`MOT_CSV_ENABLED=1`**에서 USB는 GIGA 코어의 연결/DTR 확인과 비차단 `send_nb`의 일부 수락을 사용한다. `MOT_CSV_ENABLED=0`은 `Serial` 직접 송신 진단 모드로 블로킹될 수 있다. 일반 `Serial.print/write/flush`를 별도 경로로 동시에 사용하지 않는다. PC가 느리면 유한 큐에서 행이 누락될 수 있으며 `# TX`로 계수한다.

## 빌드와 확인 수준

압축 해제 폴더 최상위에서 실행한다. 이 명령은 컴파일만 하며 업로드하지 않는다.

```bash
arduino-cli compile --fqbn arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none --warnings all --build-path build/firmware/giga/MOT6010_GIGA_MultiRate_CSV firmware/MOT6010_GIGA_MultiRate_CSV
python3 firmware/MOT6010_GIGA_MultiRate_CSV/examples/parse_csv.py < firmware/MOT6010_GIGA_MultiRate_CSV/examples/example_stream.csv
```

고정 환경은 [빌드 안내](../../docs/firmware/센서-빌드-안내.md), 현재 변경은 v3 검증 기록, 과거 빌드·백엔드 검사는 전달본 검증 기록을 따른다. 자체 [스키마](csv_schema.json)·[Python 예제](examples/parse_csv.py)를 포함하며 Nano와 같은 49필드 시험 계약을 사용한다.

컴파일·실패 주입 모의 검사로 실제 전압·버스 클럭·USB 역압·장기100/10Hz·물리 복구가 검증된 것으로 보지 않는다. GIGA 실물 측정은 별도 수행 대상이며, Nano 사진·사용자 동작 로그와 구분한다. 현재49필드 출력은 수집 시험용으로 최종 슬립 포함 프로토콜이 아니다.

설정 변경은 Config.h DEFINE 안내를 따른다. 기본값·단위·효과·제약과 주기 변경 예시를 확인한 뒤 재컴파일·업로드한다.

<!-- mot6010:internal:start -->
## 저장소 호스트 검사

이 절은 저장소의 개발·모의 검사를 위한 안내다. 검사 자료와 실행 명령은 기존 방식으로 보존한다.

```bash
bash firmware/MOT6010_GIGA_MultiRate_CSV/tests/run.sh
```

[검사 설명](tests/README.md) · 기존 Nano 반입 검증.
<!-- mot6010:internal:end -->

초기 검증 생략 옵션은 후속 개발 계획에만 기록한 미구현 항목이다. 현재 스케치는 기존 채널별 5초 검증을 수행한다.
