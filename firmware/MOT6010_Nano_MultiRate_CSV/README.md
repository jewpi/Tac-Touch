# MOT6010 Nano 33 IoT — 8채널 CSV

Nano에서 사용한 49필드 센서 수집·자동 복구 스케치다. 멘토 전달용 GIGA 시험본은 별도 [MOT6010_GIGA_MultiRate_CSV](../MOT6010_GIGA_MultiRate_CSV/README.md)에 있다.

Nano 33 IoT와 MUX 1개, 2×2 센서 배열 두 장의 전체 구성

사용자 제공 Nano 시험 구성. 사진은 배치 참고이며 GIGA 실물 검증 자료가 아니다.

## Motion 전체 재검사 기본 빌드

이 스케치의 기본 USB 출력은 Motion v1이다. `START`와 `HEADER`를 받은 뒤 식별행·헤더·원시 측정행을 보내고, `FULL <id>`는 설정된 채널을 기본 5초씩 전체 검사한다. S15P31C105-373 기본 빌드는 부팅 때 채널별 초기화와 단일 모션·품질 읽기 및 격리를 확인한다. [Motion v1 인계 문서](../../docs/architecture/Motion-v1-펌웨어-인계.md)에서 구조·필드·앱 영향을 확인한다. 응답은 같은 32자리 소문자 hex ID의 ACK·채널 결과·END다. 검사 중 `STOP`은 스트림만 끄고, 정상 종료 뒤에도 다시 `START`하기 전까지 측정행을 보내지 않는다. 기본 알고리즘은 `algo=none`이며, 기존 213/221열 Motion과 구분한다. `MOT_SLIP_COLUMNS=1` 빌드는 팁별 슬립 속도·점수·채널 수 6열을 붙인다(`algo=slip_score algo_rev=1`, [슬립 선택 열](../../docs/architecture/Motion-v1-펌웨어-인계.md#슬립-선택-열-s15p31c105-331)).

Motion v1에서 수락한 FULL이 시간 초과·최종 버스 격리 실패·커밋 전 단절로 끝나면 `incomplete`를 설정한다. ACK의 마지막 LF 송신을 기다리던 중 보드가 단절을 감지하면 센서 I²C를 시작하지 않은 경우에도 같은 보류 규칙을 적용한다. 단절 뒤 이전 결과는 재전송하지 않는다. `incomplete` 동안 새 ID의 FULL도 거절하며, 정상 측정 복귀는 운영자가 전원을 다시 인가하고 새 부팅과 수신을 확인한 뒤에 진행한다.

Nano 33 IoT의 고정 코어로 기본 Motion 프로필과 기존 49열 프로필을 각각 컴파일할 수 있다.

```bash
arduino-cli compile --fqbn arduino:samd:nano_33_iot --warnings all firmware/MOT6010_Nano_MultiRate_CSV
arduino-cli compile --fqbn arduino:samd:nano_33_iot --warnings all --build-property 'compiler.cpp.extra_flags=-DMOT_MOTION_FULL=0' firmware/MOT6010_Nano_MultiRate_CSV
arduino-cli compile --fqbn arduino:samd:nano_33_iot --warnings all --build-property 'compiler.cpp.extra_flags=-DMOT_SLIP_COLUMNS=1' firmware/MOT6010_Nano_MultiRate_CSV
```

아래 49열 CSV 설명은 두 번째 호환 프로필에 적용한다. 호스트 검사에서 모의 USB와 I²C로 경계를 확인하며 실물 USB·센서와 운영 처리량은 별도 확인이 필요하다.

## 49열 CSV 호환 프로필의 CHECK/1 점검 · 340/341

QUICK·FULL과 공통 명령/응답의 **MR 검토용 구현·미병합**이다. FULL은 부팅의 단계별 초기화/선별을 재사용해 제외 채널도 검사하고 전체 완료 때만 새 명단을 반영한다. `MOT_MOTION_FULL=0`의 CHECK/1 FULL은 중단 시 `incomplete`로 수집을 보류한다. 같은 부팅에서 바인딩과 실행 조건을 확인한 뒤 더 큰 job 번호의 명시적 FULL로 재시도할 수 있다. 기존 49필드 CSV와 Nano 전용 I²C·USB는 유지한다. [센서 점검 통신 정본](../../docs/firmware/센서-점검-통신.md)에서 상관 session·명령·결과·수집 복귀를 확인한다.

앱 342/343/344·GUI 346은 미연결, 실물은 미검증이다. 보정·기록·예약 등의 앱 실행 제한은 MCU가 검사하지 못하며 실제 앱 명령은 344 연결 뒤에만 허용한다. GIGA와 같은 `CheckProtocol.h`·`QuickCheck.h`·`QualificationTask.h`를 로컬 미러로 포함해 독립 배포하고, parity 검사를 유지한다. 추가 외부 라이브러리·전체 HAL 공통화는 도입하지 않는다.

## 설명 문서

| 문서 | 내용 |
| --- | --- |
| 전체 전달 안내 | Nano/GIGA 선택·현재 단계·실행 순서·후속 인수 |
| 하드웨어 구성 | 사진 두 장, 부품 역할, 전원/GND·I²C·D6 RST 연결 |
| MCU 코드 구성 | 기능과 파일별 역할, 보드별 I²C·USB 차이 |
| [시리얼·49필드 CSV](../../docs/firmware/MOT6010-8채널-CSV.md) | 전체 헤더·측정값·상태 비트·초기 선별·성능/오류 로그 |

## 빠른 실행

1. Arduino SAMD core **1.8.14**의 **Nano 33 IoT**를 선택하고 [MOT6010_Nano_MultiRate_CSV.ino](MOT6010_Nano_MultiRate_CSV.ino)를 연다. 같은 폴더의 헤더 전체가 필요하며 추가 외부 라이브러리는 없다.
2. A4/SDA·A5/SCL, 공통 GND, **D6 → MUX /RST**, **/RST → 10kΩ → 3.3V**를 연결한다. Nano RESET 핀과 구분한다. 전체 전원·센서 채널 배선은 하드웨어 문서를 따른다.
3. 대상 보드·포트를 확인해 업로드하고 시리얼 모니터를 921600·DTR 활성으로 연다. 포트는 수신기 한 곳에서만 연다.
4. 기본 Motion은 단일 확인 뒤 `START`·`HEADER`로 원시 프레임을 받는다. 49열 호환 빌드는 채널별 기본 5초와 초기화·재시도 시간이 지나면 데이터를 보낸다. 두 빌드의 수집 목표는 모션 100Hz·품질 10Hz다.

[Config.h](Config.h)의 DEFINE으로 주기·시도 횟수를 조절한다. Nano용 SERCOM4·SAMD USB CDC 구현이므로 GIGA에는 이 폴더를 업로드하지 않는다. Wire·다른 I²C 드라이버·일반 Serial 송신·HID/MIDI를 함께 사용하지 않는다.

현재 v3 형식은 **time_ms + CH0~CH7 × (dx,dy,frame_avg,shutter,iqa,status)**다. 무효 그룹은 0으로 채우므로 **`status & 1`일 때만 dX/dY, `status & 2`일 때만 품질을 사용**한다. signed12 전체 원시값과 유효한 정상 0·IQA255는 보존한다. 슬립 감지는 포함하지 않으며 실사용 코드 분석 후 슬립·CSV를 수정할 예정이다. 최종 헤더로 확정하지 않는다.

## 빌드·CSV 예제 확인

압축 해제 폴더 최상위에서 실행한다. 고정 코어 준비는 [빌드 안내](../../docs/firmware/센서-빌드-안내.md)를 따른다.

```bash
arduino-cli compile --fqbn arduino:samd:nano_33_iot --warnings all --build-path build/firmware/nano33iot/MOT6010_Nano_MultiRate_CSV firmware/MOT6010_Nano_MultiRate_CSV
python3 firmware/MOT6010_Nano_MultiRate_CSV/examples/parse_csv.py < firmware/MOT6010_Nano_MultiRate_CSV/examples/example_stream.csv
```

[csv_schema.json](csv_schema.json) · [v2/v3 호환 Python 파서](examples/parse_csv.py) · [합성 CSV](examples/example_stream.csv) · v3 변경 검증 · 과거 보드별 검증.

호스트 모의 검사·컴파일은 실제 USB 수신·장기100/10Hz·무손실 저장을 입증하지 않는다. 제품 PC/GUI 연결은 사용 중인 수신기 버전을 대조한다. 동봉 예제 파서는 이 시험 계약의 문자열 검사이며 실제 포트 수신·저장기는 포함하지 않는다.

설정 변경은 Config.h DEFINE 안내를 따른다. 기본값·단위·효과·제약과 주기 변경 예시를 확인한 뒤 재컴파일·업로드한다.

<!-- mot6010:internal:start -->
## 저장소 호스트 검사

이 절은 저장소의 개발·모의 검사를 위한 안내다. 검사 자료와 실행 명령은 기존 방식으로 보존한다.

```bash
bash firmware/MOT6010_Nano_MultiRate_CSV/tests/run.sh
```

[검사 설명](tests/README.md) · 기존 Nano 반입 검증.
<!-- mot6010:internal:end -->
