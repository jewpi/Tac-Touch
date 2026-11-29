# AG-160-95 Python 제어 모듈

상태: **보류.** ROS 없는 환경이 필요할 때까지 보류한 직접 Modbus 시제품이다. 현재 그리퍼 경로는 앱 그리퍼 명령 모듈 → ROS `gripper_cmd` → 기업 `gripper_node`(Modbus RTU, USB-RS485) → 그리퍼다(D-32). 사용자 요청에 따른 로컬 시제품으로, DH Robotics **AG-160-95**용 Modbus RTU 제어·모의 시험·GUI 내부 연동 인터페이스를 제공한다. 현행 Electron 화면, 센서 수신기, URDF와는 아직 연결하지 않았다. 팀의 최종 통신 계약·보정 알고리즘 채택·실물 검증과 구분한다.

## 실행과 파일

Python 3.10 이상을 사용한다. 아래 명령은 이 디렉터리에서 실행한다. 기본 실행·데모·테스트는 실제 포트를 열지 않으며 추가 패키지가 필요 없다.

```bash
python3 demo_mock.py
python3 -m unittest discover -s tests -v
python3 -m ag16095
```

마지막 명령은 JSON 한 줄씩 입력받는 모의 장비 프로세스다. 입력 종료 시 포트를 닫고 종료한다. 데모는 가상 시계를 사용하므로 실행 시간이나 출력된 지연값을 실측 성능으로 해석하지 않는다.

| 파일 | 책임 |
| --- | --- |
| [controller.py](ag16095/controller.py) | 파라미터 스냅샷, 수동 명령, 미끄러짐 보정 정책과 제한, 목표·회신 분리 |
| [driver.py](ag16095/driver.py) | AG 전용 레지스터·상태 해석, 모의 장비 |
| [transport.py](ag16095/transport.py) | Modbus RTU FC03/06, CRC·회신·timeout 검사, 명령 직렬화 |
| [model.py](ag16095/model.py) | 파라미터 유효성, 선택적 실측 위치 보정표 |
| [bridge.py](ag16095/bridge.py) | GUI 자식 프로세스용 NDJSON 요청·응답, 설정창용 schema |
| [demo_mock.py](demo_mock.py) | 초기화 → 설정 → 모의 미끄러짐 → ACK → 모의 위치 회신 예제 |
| [제어 검사](tests/test_controller.py) · [통신 검사](tests/test_transport.py) · [IPC 검사](tests/test_bridge.py) | 모의 입력·메모리 기반 시리얼 검사 |

실물용 의존성은 [requirements.txt](requirements.txt)의 `pyserial==3.5`다. 설치와 실제 실행은 별도다. 실물 실행 전 [장비 가드레일](../../docs/workflows/장비-작업-가드레일.md)에 따라 모델·포트·펌웨어·허용 위치/힘·정지 수단을 확인한다. 실제 포트는 `--backend serial --port <식별한 포트>`를 명시해야 열리며, 시작만으로 초기화·이동·자동 보정을 수행하지 않는다. 자동 포트 선택도 없다.

## 모델에 맞춘 구현 범위

근거는 제조사 [AG 시리즈 Modbus RTU 매뉴얼 V2.6](https://www.dh-robotics.com/wp-content/uploads/2022/12/AG%E7%B3%BB%E5%88%97-%E6%93%8D%E4%BD%9C%E8%AF%B4%E6%98%8E%E4%B9%A6MODBUS-%E7%89%88V2.6-%E5%A4%A7%E5%AF%B0%E6%9C%BA%E5%99%A8%E4%BA%BA.pdf)의 11–17쪽이다. 실제 보유 제품의 펌웨어·설정과 대조해야 한다. 타 DH 모델의 레지스터를 혼용하지 않는다.

| 주소 | 사용 의미 | 값·구분 |
| --- | --- | --- |
| 0x0100 | 초기화 요청 | 1만 노출. 저장된 스트로크 사용. ACK 이후 완료 회신 확인 필요 |
| 0x0101 | 파지력 명령 | 20–100%. 측정 힘(N)이 아님 |
| 0x0103 | 목표 위치 | 0–1000 raw, 제조사 per-mille 단위 |
| 0x0200 | 초기화 회신 | 0 미초기화 / 1 준비 / 2 초기화 중 |
| 0x0201 | 파지 회신 | 0 이동 / 1 위치 도달·물체 없음 / 2 물체 파지 정지 / 3 물체 낙하 |
| 0x0202 | 현재 위치 회신 | 0–1000 raw |

- 기본 통신은 ID 1, 115200 baud, 8N1이다. ID·baudrate·timeout은 실행 인자로 지정할 수 있다. 장치의 통신 설정을 바꾸거나 Flash에 저장하지 않는다.
- FC06 echo는 레지스터 쓰기 응답이다. 물체가 있으면 목표 위치보다 먼저 정지할 수 있어 위치 도달과 접촉 정지를 구분한다.
- V2.6 기본 제어표에 독립적인 속도 명령·물리 정지 명령·오류 코드 레지스터가 정의되어 있지 않아 추가하지 않았다. 힘 설정에 따라 동작 속도가 달라질 수 있으므로 힘 조절과 이동 속도는 독립 파라미터로 취급하지 않는다.
- 전체 재초기화 A5, Flash 저장, IO 모드 설정은 노출하지 않았다. `stop`은 새 명령을 차단한 뒤 명시적인 오류를 반환한다. `inhibit`·프로세스 종료·연결 해제는 이미 진행 중인 동작을 물리적으로 멈추지 않는다. 검증된 외부 정지 수단이 필요하다.
- timeout·잘못된 회신·통신 오류는 명령이 실행됐을 가능성을 남긴다. 재전송하지 않고 제어기를 fault로 유지한다. 상태·장비를 확인하고 연결과 제어기를 새로 생성해야 한다.

## 보정 알고리즘과 설정창

현재 `StepCorrectionPolicy`는 **감지부가 slipping=true를 준 경우 지정한 raw만큼 더 닫는 예제**다. 촉각 counts에서 미끄러짐을 판정하거나 힘을 추정하지 않으며, 실물 보정 효과를 검증한 알고리즘이 아니다. 추후 `CorrectionPolicy.propose(sample, feedback, settings)` 구현체를 생성자에 주입해 교체한다. 제어기는 교체한 정책에도 방향·1회량·누적량·횟수·위치 제한을 적용한다.

`configure({...})`는 검증한 불변 설정을 한 번에 교체한다. 별도 서버나 장치 통신 없이 다음 판단에서 바로 읽고, 장치의 힘 설정은 다음 이동 명령 직전에 전송한다. 설정을 바꾸는 것만으로 모터에 명령을 보내지 않는다. 설정 버전은 `config_version`으로 반환한다. 이동 중 힘 변경으로 즉시 동작을 바꾸는 기능은 구현하지 않았다.

`schema`의 한국어 label·단위·범위와 `status.settings`로 설정창을 구성할 수 있다. 주요 설정은 힘 명령, 허용 raw 범위, 확인한 닫힘 방향, 1회·누적 보정량, 횟수 한도, 데이터 유효 시간과 명령 간격이다. 기본값은 코드 시연값이며 실물에 적합한 안전값·10ms 달성값을 뜻하지 않는다.

실제 장치의 raw 증가/감소와 닫힘 관계는 이 문서에서 단정하지 않는다. 실물 기본 `closing_direction=null`에서는 자동 보정을 켤 수 없다. 검증한 방향(-1 또는 +1)을 설정한다. 모의 장비만 -1을 사용한다. 자동 모드에 진입할 때 보정 예산을 초기화하고, 같은 자동 모드를 다시 지정해도 예산을 초기화하지 않는다.

초기화·상태 조회 후 READY·정지·유효한 회신을 확인해야 이동할 수 있다. 자동 보정은 새 유효 센서 판정, 신선한 장비 회신, 이전 이동의 상태 확인을 요구한다. 좌우 센서 판정은 상위 감지부에서 **그리퍼 하나당 한 sequence**로 합쳐야 한다. 중복·역순·오래된·무효 데이터로 추가 명령을 내리지 않는다. 통신 단절·물체 낙하·이동 확인 timeout은 fault를 유지한다.

센서·장비 회신의 유효시간은 정책 실행 전뿐 아니라 **각 레지스터 요청의 실제 쓰기 직전**에도 검사한다. 최초 회신·수신 시각으로 정한 기한은 힘 ACK, 통신 잠금, RTU 프레임 간격 대기 중 연장하지 않는다. 만료되면 위치 명령을 쓰지 않고 `outcome=position_not_sent`, `not_sent_reason`을 반환한다. 자동 입력 결과는 `action=not_sent`이며 목표·pending·명령 시각·보정 예산을 갱신하지 않는다. `force_applied_before_expiry=true`는 이번 시도에서 힘 쓰기 ACK만 받은 부분 적용을 뜻한다(false는 이번 시도의 힘 ACK 없음, 다른 결과에서는 null). 이미 적용된 힘 설정을 되돌렸다는 뜻이 아니다. 새 poll·새 sequence 입력은 호출자가 명시적으로 보내야 하며 자동 재전송하지 않는다. `RegisterClient`를 주입할 때도 `write_register(..., before_send=callback)`을 지원하고 실제 쓰기 직전에 callback을 실행해야 한다. `RequestExpired`는 쓰기 전 취소이며, 이미 전송됐을 수 있는 `TransportError`와 구분한다.

## GUI 내부 연동 계약 v1

권장 호출 흐름은 Electron main → 지속 실행 Python 자식 프로세스 → 제어기 → USB-RS485다. renderer는 main의 허용된 IPC API로 설정·수동 요청·상태를 교환한다. stdout은 JSON 응답 전용, stderr는 진단 전용이다. 앱과 Python 실행 파일을 함께 배포하는 패키징은 후속 작업이다.

```text
설정창 → main IPC → Python configure → 메모리 설정
센서 수신·감지 Python worker → on_slip → 보정 정책 → Modbus → 실물
장비 poll → 측정 위치·파지 상태 → main IPC → GUI/URDF
```

제어 엔진의 메서드를 Python 센서 worker에서 직접 호출하는 경로가 실제 제어 진입점이다. GUI로 센서 샘플을 왕복시켜야 보정하는 구조로 만들지 않는다. 모의 IPC `slip` 명령은 전달 시점에 timestamp를 찍기 때문에 원래 센서 수신 시각의 지연 측정에 사용할 수 없다. 실제 수신기는 PC에서 데이터를 처음 받은 시점의 `time.monotonic_ns()`로 `SlipSample.received_ns`를 생성한다. 장치 시계나 wall-clock과 섞지 않는다.

요청·응답은 UTF-8 JSON 한 줄이며 요청마다 한 응답을 보낸다. 요청 id는 문자열·정수·null이다. 응답에는 `version:1`, id, ok 및 data 또는 error/state가 있다. 65536자를 넘는 한 줄, 알 수 없는 필드·명령, bool을 숫자로 준 값, NaN·무한값은 거부한다. 응답은 렌더링 전에 즉시 읽고, 화면 갱신은 최신 상태만 사용한다.

파서의 중첩 한도를 초과한 JSON도 `id=null`, `ValueError` 오류 응답으로 거부하고 다음 요청을 처리한다. 파싱 실패로 장비에 명령을 쓰지 않으며 EOF 또는 `close`까지 연결을 유지한다. 응답 문자열은 Unicode escape로 직렬화해 고립 surrogate를 포함한 문자열 id도 UTF-8 파이프를 종료시키지 않는다. JSON을 해석한 한국어 label과 id는 원래 값과 같다.

```json
{"id":1,"op":"schema"}
{"id":2,"op":"initialize"}
{"id":3,"op":"poll"}
{"id":4,"op":"configure","settings":{"force_percent":30,"correction_step_raw":5}}
{"id":5,"op":"mode","mode":"auto"}
{"id":6,"op":"slip","sequence":1,"slipping":true,"valid":true}
{"id":7,"op":"poll"}
{"id":8,"op":"status"}
```

위 요청은 **시간 간격 없는 실행 스크립트가 아니다**. 초기화 요청 후 READY 회신까지 기다리고, 이동 후 새 회신을 확인한다. 모든 명령은 [dispatch 구현](ag16095/bridge.py)에 정의되어 있다.

| op | 추가 필드 | 의미 |
| --- | --- | --- |
| status / schema | 없음 | 캐시 상태 / 설정 UI 메타데이터. 장치 IO 없음 |
| initialize / poll | 없음 | 초기화 요청 / 실제 장비 상태 읽기 |
| configure | settings 객체 | 파라미터 교체 |
| mode | mode: manual, auto, inhibited | 모드 변경 |
| move / move_gap | position_raw / gap_mm | 수동 목표 위치. mm는 실측 표 필요 |
| slip | sequence, slipping, 선택 valid | IPC 예제용 감지 결과 입력 |
| inhibit / stop / close | 없음 | 새 명령 차단 / 물리 정지 미정의 오류 / 연결 종료 |

백그라운드 자동 poll 스케줄러는 아직 없다. 통합할 Python worker가 주기적으로 `poll()`하고 센서 판정을 `on_slip()`에 전달해야 한다. `status`는 장비를 읽지 않는다. CLI는 한 요청씩 처리하므로 GUI 갱신 요청을 무한 적재하지 않는다. 센서 worker와 UI 요청을 한 제어 소유자에게 전달하고 GUI의 지연이 제어 입력을 막지 않도록 통합해야 한다.

## URDF 표시와 10ms 검증 경계

상태에는 `simulation`, `target_position_raw`와 `measured_position_raw`가 각각 있다. 모의 상태는 simulation=true로 표시하고, 목표와 회신 위치를 구분한다. `pending`, `outcome`, `feedback_age_ms`, `feedback_fresh`, `mode`, `fault`를 함께 표시한다. 연결이 끊겨도 마지막 위치는 실측 현재값처럼 갱신되지 않는다. 목표 ghost 모델과 측정 모델을 구분할 수 있다.

AG의 링크 기구·장착 손가락을 고려하지 않고 raw/1000×95mm로 변환하지 않는다. `--calibration`에 실측 `[[raw, gap_mm], ...]` JSON을 주면 단조 구간을 선형 보간하고 측정 범위 밖은 외삽하지 않는다. 그때만 `measured_gap_mm`, `target_gap_mm`, `move_gap`을 사용할 수 있다. 감소하는 gap 표도 지원한다. 이는 raw↔개구폭 보정이며 미끄러짐 보정 알고리즘과 별개다. URDF 관절명·축·m/rad 단위·mimic·실제 링크 역기구학 연결은 URDF 확보 후 구현해야 한다.

`command_ack_latency_ms`는 센서의 PC 수신 시점부터 쓰기 ACK까지다. `completion_observed_latency_ms`는 그 시점부터 후속 poll에서 목표 위치 또는 접촉 정지가 관측될 때까지이며, poll 간격을 포함한다. 이전 정지 회신을 새 완료로 오해하지 않도록 접촉 정지는 이동/위치 변화가 관측된 뒤 인정한다. `physical_completion_ms`는 항상 null이다. 장비 레지스터에는 완료 시각이 없으므로 외부 계측 없이 실물 완료 시각을 확정할 수 없다.

요구사항인 **PC 센서 수신 → 실물 보정 완료 ≤10ms는 미검증**이다. ACK·URDF 표시·모의 데모 통과로 달성했다고 보고하지 않는다. 통신 대기, 장치 응답, 이동·접촉 정착, Python/OS 스케줄링과 측정 오차를 포함해 실제 센서·장비·손가락·하중 조건에서 별도 측정해야 한다. 기본 명령 간격 20ms와 30ms 모의 이동은 예제값이며 요구 달성을 주장하지 않는다.

전송 직전 유효시간 검사는 오래된 입력으로 새 요청을 시작하지 않는 조건이다. 검사 직후 OS 스케줄링, `write()` 내부 지연, 전송 후 장비 동작을 선점하거나 실물 완료를 10ms로 보장하지 않는다.

## MR 검토 범위와 완료 관리

[MR !53](https://example.invalid/internal)의 변경 파일 16개를 아래 목록으로 대조한다. 리뷰에는 기준 commit과 develop SHA, 파일별 전체 줄 수·SHA-256, 빈틈없이 이어지는 줄 범위별 **전체 본문과 diff**를 전달한다. 출력이 잘리면 해당 범위를 더 나누고 수신한 파일·범위를 확인하기 전 전체 검토 완료로 처리하지 않는다. 링크 제공이나 로컬 테스트 통과만으로 외부 리뷰 도구의 본문 수신을 확인했다고 보고하지 않는다.

| 변경 파일 | 검토할 내용 |
| --- | --- |
| `dashboard/gripper-control/README.md` | 실행 계약·제약·검증 경계와 이 목록 |
| `dashboard/gripper-control/ag16095/__init__.py` | 공개 API |
| `dashboard/gripper-control/ag16095/__main__.py` | 모듈 실행 진입점 |
| `dashboard/gripper-control/ag16095/bridge.py` | 요청 검증·JSON 오류 복구·응답·종료 |
| `dashboard/gripper-control/ag16095/controller.py` | 제한·유효시간·목표/회신·부분 적용 |
| `dashboard/gripper-control/ag16095/driver.py` | AG 레지스터·힘 캐시·쓰기 전 취소 전파 |
| `dashboard/gripper-control/ag16095/model.py` | 설정 검증·보정표·단위 |
| `dashboard/gripper-control/ag16095/transport.py` | CRC·응답·deadline·직렬화·쓰기 직전 검사 |
| `dashboard/gripper-control/demo_mock.py` | 모의 시간과 ACK/위치 관측 구분 |
| `dashboard/gripper-control/requirements.txt` | 선택적 실물 의존성 |
| `dashboard/gripper-control/tests/test_bridge.py` | 잘못된 입력·깊은 JSON·실제 mock 프로세스 |
| `dashboard/gripper-control/tests/test_controller.py` | 제어 제한·부분 적용·만료 후 회복 회귀 |
| `dashboard/gripper-control/tests/test_transport.py` | 프레임·오류·잠금/간격/준비 지연 후 만료 |
| `dashboard/README.md` | 새 모듈 진입 안내 |
| `docs/architecture/README.md` | 시제품과 통합 설계 연결 |
| `docs/workflows/개발-검사.md` | 장비 없는 검증 명령 |

완료 상태는 다음 항목을 각각 확인한다. 이 MR의 코드 리뷰·승인은 첫 항목에만 해당한다.

| 범위 | 완료 근거·현재 경계 |
| --- | --- |
| 초기 모의 제어 기반 (`S15P31C105-70`) | 모의 시험·데모와 16개 파일 리뷰 후 승인·병합을 별도로 확인. 기존 리뷰의 입력 누락에 따른 판단 보류는 리뷰어 확인 전 해제하지 않음 |
| GUI·센서/detection·URDF 통합 (`S15P31C105-121` 등) | 팀 계약·작업 분리·설정 적용·재접속·실제 UI/양방향 연동 시험이 필요. 이 MR에서 미완료 |
| 실물 보정·성능 검증 | 검증된 보정 알고리즘, 장비 조건·보정표·외부 정지·센서 수신부터 실물 완료까지 계측 결과가 필요. 10ms 미검증 |
