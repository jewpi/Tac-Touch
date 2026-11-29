# PC 앱 백엔드

GUI 없이 센서 수신·정규화·감지·보정 정책·시나리오·정본 기록을 실행한다. `hold.py`를 실행하거나 가져오지 않고, GUI와 MCP 도구는 공용 앱 API를 호출한다. [앱 MCP 연동](../docs/architecture/앱-MCP-연동.md)

- 상태: 2026-11-08 !148 런처·시나리오 계약을 기존 앱 구조에 통합한 로컬 작업본, 팀 검토 전. 프로필·기록·모의 제어·시나리오·Motion 수신 경계는 모의 시험으로 검사했다. 기존 수신기의 실물 확인과 이번 구조의 검증은 구분한다. 새 Motion 어댑터의 실물 수신·보정 성능은 미검증이다.
- ROS 그리퍼 상태 조회와 `gripper_cmd` 발행 어댑터를 제공한다. AG95 드라이버 연결 시 수동 제어·자동 보정이 같은 백엔드 명령 경로에 자동 연동된다. 설정 저장·연결만으로 목표 명령을 보내지 않으며 기존 위치·힘 범위 검사를 유지한다. `queued`, ROS `published`, 실제 관측 위치를 구분하며 실물 구동은 미검증이다.
- API·실행 계약은 [코어 인터페이스](../docs/architecture/코어-인터페이스.md), 필드·좌표·기록 형식은 데이터 형식, 제품 방향은 [앱 개편 설계](../docs/architecture/촉각센서-제품-앱-개편-설계.md)를 따른다.

- 기존 수신기는 10/27 실물 10분 수신과 11/5 live Gateway WebSocket 대조를 수행했다. 해당 기존 수신 검증과 이번 모듈 구조의 실물 검증은 구분한다. 감지는 실측 원본의 오프라인 대조까지이며 실물 live 감지·GUI 통합은 미검증이다.

## 등록 센서 펌웨어 업로드

[업로드 요청](../docs/architecture/코어-인터페이스.md#47-등록-센서-펌웨어-업로드-s15p31c105-316)은 인증된 로컬 데스크톱 앱의 연결 리본에서 사용한다. Linux 관리형 앱은 사용자 데이터 폴더 아래 `firmware/`와 설치본에 동봉한 업로드 도구를 기본값으로 사용한다. 외부 Core나 별도 설치 경로는 아래 환경 변수로 지정한다. 해당 도구가 준비된 보드의 이미지가 후보에 표시된다.

| 환경 변수 | 값 |
| --- | --- |
| `TACTILE_FIRMWARE_DIR` | `manifest.json`과 사전 빌드 바이너리가 있는 디렉터리의 절대 경로 |
| `TACTILE_ARDUINO_CLI` | Nano용 Arduino CLI 실행 파일의 절대 경로 |
| `TACTILE_ARDUINO_CONFIG` | Nano 보드 패키지와 업로드 도구에 접근하는 CLI 설정 파일의 절대 경로 |
| `TACTILE_DFU_UTIL` | GIGA용 Linux `dfu-util` 실행 파일의 절대 경로 |

`manifest.json`의 `images` 배열에는 지원 보드별로 이미지 한 개를 등록할 수 있다. 항목에는 `board`, `version`, `input_format`, 같은 디렉터리의 파일명 `file`, 소문자 16진수 `sha256`을 넣는다. 앱에서 업로드할 이미지는 `input_format: "motion"`과 `expected_protocol.id: "motion_v1"`을 사용한다. 배포할 바이너리는 [Motion v1 FULL 통신 계약](../docs/architecture/Motion-FULL-통신-계약.md)의 `FULL` 명령과 응답을 릴리스 검증에서 확인한다. 앱은 업로드 뒤 등록 헤더와 첫 유효 프레임을 확인한다. FULL은 센서 보기에서 별도로 요청한다.

| `board` | 이미지 | 보드 패키지와 포트 |
| --- | --- | --- |
| `nano33iot` | `.bin` | `arduino:samd:nano_33_iot`. 선택한 USB 장치의 부트로더 포트로 전환한다. |
| `giga_r1_cm7` | `.bin` | `arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none`. 선택한 GIGA R1 WiFi의 USB 위치와 일련번호를 대조해 DFU로 올린다. |

앱에 등록할 GIGA 이미지는 위 FQBN으로 빌드한 CM7 애플리케이션으로 한정한다. `split=100_0`은 M4를 SDRAM에 두며, 앱의 크기 한도는 부트로더 다음 주소 `0x08040000`부터 내부 플래시 끝 `0x08200000` 직전까지를 기준으로 한다.

기본 Nano·GIGA 8채널 이미지의 `expected_protocol`에는 `{"id":"motion_v1","layout":"mot6010_mux","layout_rev":1,"channel_ids":[0,1,2,3,4,5,6,7]}`를 사용할 수 있다. `channel_ids`는 헤더의 ID 집합을 확인하며 `layout`과 `layout_rev`는 함께 지정한다.

GIGA 이미지는 `expected_protocol`에 Motion v1 배치 ID·리비전·채널 ID를 지정하고 `display_layout`을 함께 등록한다. 바이너리가 준비되면 [GIGA 빌드 안내](../firmware/MOT6010_GIGA_MultiRate_CSV/README.md#motion-전체-재검사-기본-빌드)의 기본 Motion CM7 `.bin`을 등록 디렉터리에 넣고 파일의 SHA-256, 이미지 버전 및 배치를 `manifest.json`에 추가한 뒤 Core를 다시 시작한다. 파일을 준비하기 전에는 GIGA 항목을 생략한다.

예를 들어 GIGA 이미지가 들어 있는 `manifest.json`은 아래와 같다. `sha256`에는 `sha256sum giga-cm7-motion.bin`의 첫 값을 넣는다. 격자와 채널 순서는 실물 배선에 맞게 작성한다. Nano 이미지도 추가하려면 같은 `images` 배열에 `board: "nano33iot"` 항목을 넣는다.

```json
{
  "images": [
    {
      "board": "giga_r1_cm7",
      "version": "1.0.0",
      "input_format": "motion",
      "file": "giga-cm7-motion.bin",
      "sha256": "<실제 64자리 SHA-256>",
      "expected_protocol": {
        "id": "motion_v1",
        "layout": "mot6010_mux",
        "layout_rev": 1,
        "channel_ids": [0, 1, 2, 3, 4, 5, 6, 7]
      },
      "display_layout": { "rows": 2, "cols": 4, "channels": [0, 2, 4, 6, 1, 3, 5, 7] }
    }
  ]
}
```

Nano 이미지에도 `display_layout`을 등록할 수 있다. `rows`, `cols`, `channels`로 완전히 채운 격자를 행 우선 순서로 적고, 모든 채널은 `expected_protocol.channel_ids`와 일치해야 한다. 기본 장착은 왼쪽 4개와 오른쪽 4개이며, 실제 배선에 대응하는 순서로 채널을 적는다. 새 장치의 실제 Motion v1 배치 ID·리비전 또는 전체 이름 별칭이 등록값과 일치하면 유효 프레임에서 배치를 안내한다.

기존 CSV와 Motion 수신 경로는 일반 장치 연결에서 사용할 수 있다. 기존 CSV 등록의 채널 별칭과 배치 정보는 수신에 사용할 수 있다. 예를 들어 `{"id":"csv_v2","channel_ids":[0,4],"aliases":{"UL":0,"UR":4}}`은 `UL_dx`처럼 등록한 접두사를 지정한 숫자 채널에 연결한다. 등록 목록은 업로더 없이도 읽을 수 있다. Uno R3는 직접 올린 스케치로 일반 Motion 연결을 시험하는 [8채널 모의 시험용 보드](../firmware/tests/uno_r3_motion_v1_demo/README.md)다.

## 구성

| 위치 | 책임 |
| --- | --- |
| `core/application/` | 앱 서비스 조립, 장치 수명·제품 적용·상태 스냅샷, 센서 → 감지/보정 → 기록/GUI 전달, CLI |
| `core/sensor/` | CSV·Motion 파싱, 포트 열기/닫기, 수신 스레드·유효성·연결 상태. 일반 CSV는 수신 전용, 명시적으로 선택한 Motion은 START/HEADER/STOP 사용 |
| `core/profiles/` | 제품의 채널·축·센서 위치와 버전, 장착 위치·기구·그리퍼 매핑을 별도 저장. 검증·원자적 저장 |
| `core/detection/` | 정규화 프레임 → 출처별·손가락별 판정. [감지 규칙](../docs/firmware/미끄러짐-감지-판정-규칙.md) 사용 |
| `core/control/` | 그리퍼별 단일 명령권·세대·기한·범위 검사, bounded-step/Hold Motion 보정. 순수 정책과 장치 어댑터 경계 |
| `core/recording/` | GUI 표시 병합 전 공통 이벤트를 JSONL로 기록, 시작 구성 스냅샷·완전성·목록·페이지 조회 |
| `core/gateway/` | 기존 `req/res/msg` 봉투를 공유하는 사용자 전용 Unix 소켓과 로컬 WebSocket 전송·구독·요청 중복 방지. `devices.py`와 CLI는 기존 경로 호환용 |
| `core/launcher/` | !148 `Launcher`·`BackendBridge`·`RunManager`. 자식 수명, 실행별 등록·예약·이벤트 순서·생존·종료 관리 |
| `core/ros2/` | PC별 ROS 설정, 설치된 드라이버 기동, Nova2·AG95 상태 수신과 최신성 관리 |
| `core/application/execution.py` | `RunManager`와 `ControlService`의 인계 연결. 파지 ID·외부 인계 세대와 내부 명령권 세대 매핑, 정본 이벤트 전달 |
| `scenarios/` | 등록 Hold `hold.py`와 관리형 픽앤플레이스 `pick_place_1cycle.py`. `ScenarioRunner`로 실행 관리에 붙고 팔만 직접 구동, 그리퍼는 앱 API. 실제 로봇암 연결·장비 검증은 별도 |
| `core/tests/` | 순수 정책·주입형 장치·파일·로컬 WebSocket/프로세스 시험 |

## 실행 환경

Python 3.10 이상. 백엔드·모의 실행은 표준 라이브러리를 사용하고 실제 USB 시리얼을 열 때만 `pyserial`이 필요하다. GUI는 [dashboard 안내](../dashboard/README.md)를 따른다.

사용자 데이터는 `--data-dir`에 저장한다. 생략하면 Linux는 `$XDG_DATA_HOME/tactile-app`(미설정 시 `~/.local/share/tactile-app`), Windows는 `%LOCALAPPDATA%/tactile-app`이다. `--demo`의 기본 폴더는 별도 `tactile-app-demo`로 분리한다. 명시한 `--data-dir`은 그대로 사용한다. 프로필·설치·화면 구성·센서 로그를 저장소에 넣지 않는다.

제품의 ID·버전은 기존 표기를 보존하되, 대소문자를 무시했을 때 같은 `(id, version)`이 되는 다른 표기는 저장 전에 거절한다. 예를 들어 `Demo@V1`이 있으면 `demo@V1`·`Demo@v1`은 저장할 수 없다. Windows에서 같은 파일을 덮어쓰지 않기 위한 모든 OS 공통 규칙이다. 이미 존재하는 충돌 파일은 로딩 오류로 알리며, 과거에 덮어써진 데이터의 자동 복구는 하지 않는다.

## 시험

실측 캡처의 원시값·status·감지 유효성 대조는 [오프라인 검증 도구](validation/README.md)를 사용한다. 11/5 실물 WebSocket 대조는 기존 live 경로의 수신을 확인했으며 GUI 화면·실물 감지 통합은 남아 있다.

저장소 루트에서 실행한다.

```powershell
python -m unittest discover -s pc/core/tests -t pc
```

장비 없이 진행하는 시험이다. 일부 통합 시험은 로컬 loopback 소켓과 별도 Python 프로세스를 사용한다. 파서·권한·기록 시험 통과가 실물 동작이나 10ms 지연 성능을 의미하지 않는다.

## GUI 게이트웨이 실행 (장비 없이)

`pc/`에서 합성 센서와 명시적 모의 그리퍼를 실행한다.

```powershell
python -m core.application --demo --data-dir /tmp/tactile-app-demo
```

- `ws://127.0.0.1:8765`에서 연결을 받는다. 제품 `demo-tip@1`을 `sensor:demo`에 설치하고 합성 8채널 입력·감지·모의 보정을 제공한다. 합성 입력은 200샘플 주기의 파지(대기·하중 상승·유지·놓기)에 잡음, 유지 중 미끄러짐 튐, 드문 1샘플 튐을 더한 정수 counts이며 tick마다 같은 값이 나온다(실측 로그에 맞춘 값 아님).
- 모의 입력은 샘플을 연속 생성하므로 유한 CSV의 반복 경계 때문에 실행을 중단하지 않는다. 실제 CSV 재생에서 처음으로 돌아갈 때 보정·실행을 무효화하는 보호는 유지한다.
- 합성 센서와 모의 제어는 `mock` 문맥으로 동작한다. 등록 시나리오 실행에는 아래 `core.launcher --demo`의 관리 채널이 필요하다. 실물 센서 포트를 여는 요청은 거절한다.
- GUI 종료 후에도 백엔드가 실행 중이면 기록은 계속된다. 재접속하면 `app/state`로 장치·프로필·설치·화면 구성·기록 상태를 복원한다.

기존 CSV를 반복 재생할 수도 있다.

```powershell
python -m core.application ../tests/fixtures/sensor-csv/normal-8ch.csv --hz 100 --data-dir /tmp/tactile-app-replay
```

재생 출처는 `sensor:mcu0`, 포트 이름은 `replay:<파일 이름>`이다. 적합한 제품 프로필을 적용한 뒤 정규화·감지를 사용한다. 임의의 좌표·배치를 추측해 적용하지 않으며, 일반 파일 재생에는 모의 그리퍼도 자동 구성하지 않는다. 해제하면 프레임 발행이 멈춘다.

`python -m core.gateway ...`는 같은 앱으로 연결되는 기존 CLI 호환 경로다. 별도 부모 프로세스가 백엔드를 시작·감시하게 하려면 `python -m core.launcher --demo --data-dir /tmp/tactile-app-demo`를 사용한다.

기존 Gateway CLI의 `--device-key`, `--mock-ports`, `--msg-ver`, `--dev-open-grants`는 앱 조립에 연결해 유지한다. `--device-key`는 파일 재생의 원래 센서 키를 지정하고 연결·설치와 동일한 64자 검증을 사용한다. `--mock-ports <CSV> ...`는 파일별 모의 포트를 제공하며 실물 포트를 열지 않고 기본 데이터 폴더도 모의용으로 분리한다. `--dev-open-grants`는 명시적인 재생·모의 입력에서만 허용한다. 제품 프로필 없이 기존 작업 공간의 센서 배정을 사용할 수 있으며, 미배정 입력의 배치를 추측하거나 제어·기록 요청에 가짜 적용 성공을 돌려주지 않는다.

## 런처와 시나리오 실행

이 로컬 설치용 빌드는 손가락당 유효 전단 채널을 최소 1개 요구한다. 시나리오 센서 준비 검사와 슬립 감지에 같은 기본값을 적용한다.

```powershell
python -m core.launcher --demo --data-dir /tmp/tactile-app-demo
```

런처는 자신이 시작한 앱 백엔드의 관리 생존·동일 세대 ready를 확인한 뒤 시나리오 프로세스를 관리한다. GUI의 시나리오 창은 등록 목록·허용 인자·장비 역할을 조회하고 실행·중지·상태를 요청한다. `RunManager`가 실행 예약의 정본이며 그리퍼 명령·보정은 `ControlService`로 연결한다. 초기 파지·인계는 모의 장치에서만 구성했고 `live` 시나리오는 거절한다.

`scenario/request`의 `list` 응답은 `{scenarios}`, 전체 `status`는 `{runs,launcher_alive}`다. 시작에는 `scenario_id,args,context,devices`가 필요하다. 이벤트·상태는 정본 기록을 경유하며 `context,run_id,link_gen`을 가진 0.2 봉투를 사용한다. 강제 종료·미확인 정지는 `attention_required`로 남고 재연결만으로 예약을 풀지 않는다. 자세한 필드는 [런처 계약](../docs/architecture/런처-시나리오-계약.md)을 따른다.

시작 요청의 선택 항목 `correction`은 시나리오 코드의 인자와 분리된 백엔드 보정 설정이다. `source`는 대상 그리퍼에 설치한 센서 출처이며 `policy`, `force`, `max_close_delta`, Motion용 `settings`를 지정할 수 있다. 백엔드가 형식·권한을 검사하고 실행 상태에 사본을 고정한다. 생략하면 기존 센서 배정에서 출처를 고르고 입력 형식에 따라 `hold_motion` 또는 `bounded_step`을 선택한다. 기본 보정량은 16, 힘 제한은 초기 파지의 값이다. 여러 설치가 있으면 명시적으로 출처를 지정한다. 준비 후 센서 연결 세대가 바뀌면 인계를 거절한다.

`core.launcher.scenario_client.AppGripper`는 실행에 결합된 `control/request prepare/grip/open`과 `initial_grasp/grasp_ready/release_requested` 이벤트를 사용한다. `prepare`로 수집·설치 준비를 확인한 후 초기 파지와 인계 완료를 기다리고, 놓을 위치에 도착하면 보정 중지·반환 완료 뒤에만 `open`을 요청한다. `open`은 그리퍼를 여는 동작이고 기존 `release`는 명령권 반환이므로 구분한다. 센서 포트·보정 루프·그리퍼 ROS 발행·정본 기록은 시나리오에 넣지 않는다. 현재 명령 결과는 명시적 모의 근거이며 실물 관측을 만들지 않는다.

## 호출자 인증

Linux 설치 앱은 `core.application.desktop`을 통해 모드별 하나의 소유자 전용 Unix 소켓에 연결한다. GUI와 MCP는 각자의 임시 자격으로 `client/hello`를 보내고 Gateway가 확인한 역할로 접속을 유지한다. GUI는 기존 앱 API와 GUI 중계·종료 권한을 사용한다. MCP는 조회와 허용 목록의 기능을 사용한다. 실물에 영향을 주는 MCP 요청은 Codex 확인을 거쳐 Gateway에 준비한 일회성 요청으로 실행한다. WebSocket 호출자의 인증과 시나리오 런처 연결은 별도로 유지한다.

MCP 도구의 실행 범위, OS 격리 조건과 Codex 승인 방식은 [앱 MCP 연동](../docs/architecture/앱-MCP-연동.md#linux-설치-앱의-기본-연결)을 따른다. GUI를 닫고 작업을 계속하는 방법은 [Linux 앱 연결 안내](../dashboard/tactile-gui/README.md#코어-연결)를 따른다.

`core.application`과 `core.launcher`는 `--tokens <저장소 밖 등록 파일>`을 받는다. 파일은 `{토큰: {client,caller_id,grants,targets?}}` 형식이다. GUI는 `client: gui`, MCP는 `client: mcp`를 사용하고 고유 `caller_id`와 필요한 등급(`observe/edit/policy/drive/admin`)을 명시한다. `targets`를 지정하면 해당 장비 범위만 허용하고, 앱 전체 구성·프로필·기록 작업에는 범위 없는 앱 호출자가 필요하다. 토큰 원문·실제 등록 파일은 저장소나 로그에 넣지 않는다.

GUI의 Electron 프로세스에 `TACTILE_CORE_URL=ws://127.0.0.1:8765`와 같은 토큰을 `TACTILE_GUI_TOKEN` 환경 변수로 제공한다. GUI는 런타임 IPC로 이를 받아 `client/hello` 후 구독한다. 토큰은 Vite 빌드 환경에 넣지 않는다. 등록 파일 없는 기본 live/replay 서버는 미인증 요청을 거절하고, `--demo`에서만 명시적인 모의 개발 권한을 제공한다. 등록 파일을 준 demo에서도 등록된 호출자로 연결한다.

런처의 `--registry`는 버전·고정 실행 파일·인자 스키마·장비 역할·문맥이 있는 시나리오 목록과 `mounts`를 읽는다. `--demo`의 기본 등록 ID는 `hold-v1`이며 `devices: {gripper: "gripper:gripper0"}`, `context: mock`으로 실행한다. GUI가 백엔드 목록에서 허용 인자·역할을 읽는다. 이전 `mock-external`은 기존 개편의 검증 이력으로 보존하며 현재 관리형 실행의 등록 ID가 아니다.

`hold-arm-v1`은 `scenarios/hold.py`의 PICK → GRASP → LIFT → HOLD다. `required_roles: robot, gripper`, `hold_seconds` 0~230초이며 `--demo`에서는 `devices: {robot: "robot:arm0", gripper: "gripper:gripper0"}`처럼 두 역할을 주고 `context: mock`(모의 팔)으로 실행한다. 등록 문맥은 `mock`뿐이다. ROS 팔 어댑터는 남아 있지만 예약된 `robot` 장비를 ROS 주소로 고르는 검증된 매핑이 없어 `live`를 등록하지 않고, 팔 팩터리도 시작 장벽 전에 거절한다. 실물 팔 연결(예약 장비 → ROS 주소)은 별도 이슈에서, 실물 그리퍼 파지·인계는 -329에서 다룬다. 대응표와 미구현 항목은 [런처 계약 5절](../docs/architecture/런처-시나리오-계약.md#5-정상-흐름과-hold-어댑터)을 따른다.

`pick-place-1cycle-v1`은 제공받은 1사이클 파일의 네 관절 자세와 접근·운반·해제·복귀 순서를 유지한 관리형 수정본이다. 기본 초기 파지는 위치 355·힘 20%, 열기 위치는 1000이다. `pause_seconds`와 `grasp_settle_seconds`는 작업 대기값이며 파지 관측·인계 확인을 대신하지 않는다. `--demo`의 등록 목록에 포함되며 두 역할과 `context: mock`으로 실행한다. 원본의 보정 힘 100%·최대 조임 32·최소 위치 300을 사용하려면 백엔드의 Motion 보정 설정으로 별도 선택한다. 이 값은 실물 한계 검증이나 자동 활성화를 뜻하지 않는다. 현재 실물 그리퍼 관측·팔 매핑·독립 정지 경로가 미완성이므로 `live` 실행은 계속 거절한다.

외부 폴더의 수정본은 `PYTHONPATH=<레포의 pc 경로> python3 수정본.py --registry`로 해당 파일을 가리키는 등록 JSON을 출력한다. 같은 `PYTHONPATH`로 `core.launcher --demo --registry <등록 JSON>`을 시작하면 외부 사본도 공통 SDK를 사용한다. 레포에 포함된 기본 예제는 `python -m core.launcher --demo`만으로 등록된다. `--run`은 런처 전용이며 직접 실행만으로 장비를 열지 않는다.

수정본과 함께 전달한 `backend-settings.json`은 원본의 보정 설정을 옮긴 `scenario/request start.correction` 입력 예시이며 자동 적용 파일이 아니다. `source`의 `sensor:BOARD_KEY`를 실제 센서 보드 출처로 바꾸고, Motion 입력이 준비된 백엔드에 적용한다. 기본 CSV 모의 예제에서는 `bounded_step`과 모의 센서를 사용한다. 등록 JSON과 보정 설정을 준비했다는 이유로 실물 실행 차단이 해제되지는 않는다.

## GUI 게이트웨이 실행 (실물 센서)

CSV 파일·`--demo` 없이 실행한다. 이 명령만으로 장치를 열지는 않는다. 실제 연결과 명령 전송은 [장비 작업 가드레일](../docs/workflows/장비-작업-가드레일.md)을 따른다.

```powershell
python -m core.application
```

- `device/ports`로 목록을 조회하고 `device/connect`의 `role: collector`, `device_key`, `port`, `input_format`으로 선택한다. 같은 포트를 여러 장치가 점유하지 못한다.
- `input_format: csv`는 기존 `csv`·`csv_v2` 헤더를 판별하는 수신 전용 연결이다. `input_format: motion`은 기업 Motion schema 2/3과 [Nano·GIGA Motion v1](../docs/architecture/Motion-FULL-통신-계약.md)을 해석한다. Motion 연결은 초기화 후 START/HEADER, 종료 시 STOP을 보낸다.
- 연결된 헤더와 제품 프로필의 입력 형식·채널을 검사한 뒤 설치한다. 설치·해제 시 해당 출처의 보정·판정 이력을 무효화한다. 기록 중에는 설치 변경을 거절한다.
- CSV의 원시 축은 제품 부호로 한 번 변환한다. Motion의 MCU 제공 `tip_dx/tip_dy`는 다시 뒤집지 않는다. 설치가 없거나 불일치하면 보정을 시작하지 않는다.
- Nano·GIGA Motion v1은 원시 센서 보기용이다. 이 프로필의 수집 프레임은 Hold의 입력 자격이 없다.
- [`diagnostic/request`](../docs/architecture/코어-인터페이스.md#46-motion-full-요청-s15p31c105-343344346)의 `inspect`는 장치의 지원 여부·시작 가능 여부·복구 보호와 소유한 작업을 조회한다. FULL 시작은 진단 실행 권한, 센서 보기 상태, 고유 USB 식별자와 제품용 Motion v1 헤더를 요구한다. 단절 뒤에는 같은 장치의 새 연결에서 운영자의 전원 재인가 확인을 받아 복구한다.
- `device/disconnect`와 종료는 해당 포트를 닫고 최신값·보정권을 무효화한다. 자동으로 과거 명령을 재전송하지 않는다. 이 API의 그리퍼 직접 시리얼 연결은 지원하지 않으며, 그리퍼 제어는 아래 ROS 경로를 사용한다.

## ROS 장비 설정과 상태 수신

Linux GUI는 기동 때 로컬 인증 백엔드를 준비한다. Ubuntu 22.04는 Humble, Ubuntu 24.04는 Jazzy를 선택한다. GUI는 해당 PC에 설치된 ROS와 사용자가 선택한 신뢰된 워크스페이스를 자식 프로세스에 적용한다. 제조사 드라이버는 해당 배포판에서 빌드한 `install/setup.bash`로 제공한다.

로봇팔과 그리퍼의 기종과 상태 토픽은 각각 설정한다. Nova2·AG95 프리셋은 기존 상태 이름과 3D 자세 연결을 유지한다. 사용자 지정 장비는 `sensor_msgs/msg/JointState`의 관절 이름과 원본 위치를 표시한다. 일반 관절 메시지에서 회전·이동 종류와 단위를 추정하지 않으므로 3D 관절 매핑은 모델별로 검증한다. 기존 설정 파일은 Nova2·AG95 프리셋으로 읽는다.

저장 MY 기구의 Nova2·AG95 자세도 같은 상태 메시지를 사용한다. 작업 공간의 선택 필드 `myFeedbackSources`는 합성 URDF의 부품별 주관절 이름을 `robot:<id>` 또는 `gripper:<id>`에 연결한다. 기구 하나에서 동일 수신원을 여러 부품에 지정할 수 없다.

환경 확인은 같은 ROS 도메인에서 발견한 상태 토픽·서비스와 작업공간에 설치된 launch 파일 후보를 보여준다. 기존 드라이버에 바로 연결하거나, 사용자 지정 장비의 설치된 패키지와 launch 파일을 골라 제조사 문서에 있는 인자를 이름과 값으로 지정한다. 드라이버 시작 때 대상과 설정을 확인한다. Nova2 프리셋에는 `cr_robot_ros2`와 로봇 IP가 필요하고, AG95 프리셋에는 `gripper_control`, PyModbus, pyserial, USB-RS485 권한과 `fuser`가 필요하다. AG95 기동에는 장비 초기화와 설정 쓰기가 포함된다.

`ros/request`는 기본적으로 범위 제한이 없는 인증 GUI 전용이다. 별도 토큰 등록 파일과 함께 백엔드에 `--allow-mcp-ros`를 명시하면 범위 제한이 없는 등록 MCP 호출자도 사용할 수 있다. 관리형 데스크톱 MCP는 저장된 설정의 관측 연결을 허용하고, 설정 관리와 드라이버 작업은 별도 활성화 및 요청별 승인 범위를 따른다. `options/status/save/check/connect`는 `edit`, `start/disconnect`는 `drive`가 필요하다. `start`는 저장된 구성의 `config_revision`, 선택 장비(`targets`), 사용자 확인(`confirm`, `confirm_idle`)을 검사한다. `ros/state`에는 연결 상태를 담고, PC별 설정과 검색 후보는 요청 응답으로만 반환한다. 관측은 `robot:<id>`와 `gripper:<id>` 출처로 발행한다. 앱이 시작한 프로세스만 앱에서 종료한다. 로봇 전원·Enable·이동은 현장 운전 절차를 따른다.

그리퍼 조회 서비스는 0.1초마다 하나씩 조회한다(-329 파지 확인에 필요한 후보 주기. AG-160-95 단독 조회 응답 14~18ms 확인, 센서·제어 동시 실행 지연은 미측정). 응답하지 않으면 만료된 요청을 정리하고 다음 조회를 시도한다. 정상 응답은 순번·요청/수신 시각을 붙여 실행 관리의 관측 근거로도 쓴다([런처 계약 5절](../docs/architecture/런처-시나리오-계약.md#5-정상-흐름과-hold-어댑터)). 앱에서 시작한 드라이버를 종료할 때는 ROS 2 launch의 종료 절차가 끝날 시간을 준다. 강제 정리 또는 ROS 워커의 비정상 종료는 작업 종료 결과에 반영하고, 기록 마무리는 계속 시도한다. 장비의 실제 정지는 현장에서 확인한다.

### 그리퍼 명령과 자동 보정

ROS 설정에서 AG95를 선택하고 연결하면 제어 경로가 자동 연동된다. 별도 제어 설정 영역과 사용 체크박스는 없다. `gripper_control.topic` 기본값은 `/gripper_cmd`, `device_key`는 `gripper0`이며 다른 연결 이름이 필요할 때만 고급 설정에서 바꾼다. 백엔드는 기존에 저장한 위치·힘 범위를 유지하고, 누락된 경우 기존 예제의 300~1000·20~100%를 기본값으로 사용한다. 이는 기구 한계의 실물 검증 결과가 아니다. 이전 설정에 `enabled: false`가 있거나 제어 항목이 없어도 AG95 선택에서 자동 정규화하며, 다른 기종의 사용자 지정 JointState는 관측 전용을 유지한다. AG95 설정 저장에는 운전 권한이 필요하다. 저장·연결은 목표 명령을 보내지 않고 운전 창의 목표 전송·보정 시작 요청에서만 발행한다.

운전 창에서 명령권을 받고 목표를 전송하면 `ControlService → RosGripperAdapter → ROS 워커 → std_msgs/String "위치,힘" → gripper_cmd`로 전달한다. 직렬 포트는 기존 `gripper_node`가 계속 소유한다. 명령은 쓰기 작업자에서 보내므로 센서 경로가 파이프 응답을 기다리지 않는다. 한 번에 한 목표만 대기하며 발행 결과를 받기 전 추가 보정은 보류한다. 워커는 0.25초 유효기간·명령 세대·선택 범위·최신 초기화 상태·구독자 1개·다른 명령 발행자 유무를 발행 직전에 확인한다. 명령 검사용 최근 관측값은 GUI 전송 대기열과 분리해 보관하며, GUI로 상태를 전송해도 지우지 않는다. 상태 출처가 사라지거나 읽기가 무효가 되면 사용할 수 없고, GUI 전송 자체는 수신 시각을 갱신하지 않는다.

자동 보정은 현재 작업 공간의 센서 그룹 배정(`board/channels/mechanismId/link`)을 우선 사용하며 제품 프로필 설치를 요구하지 않는다. 같은 보드의 모든 전단 센서 그룹이 하나의 그리퍼에 배정되어야 한다. AG95 기구가 하나이면 현재 제어 장치로 연결하고, 여러 개이면 장치 키와 일치하는 기구 ID·이름 또는 명시적인 그리퍼 상태 수신원으로 유일하게 구분되어야 한다. 배정이 없거나 모호하면 거절한다. 기존 제품 설치는 작업 공간에 해당 보드의 그룹이 없는 경우에만 호환 경로로 사용한다. Motion 2/3은 MCU가 계산한 tip 좌표를 그대로 사용하고 표시용 부착 회전으로 센서 축을 추정하거나 다시 회전하지 않는다. 일반 CSV는 어댑터가 명시적으로 제공한 tip 축 값이 있어야 하며 Motion v1의 기존 제어 차단은 유지한다. 「보정 기준 위치로 사용」은 관측 위치를 입력란에 복사하며 명령을 발행하지 않는다. 기준 위치와 실제 위치가 3단위 이내이고 잡힘/도착 상태를 받은 뒤 보정을 시작한다. 수동 목표와 보정 목표는 같은 명령권·범위 검사를 거치고, 보정 중 수동 발행은 거절한다. 보정 중지·임대 만료·센서/ROS 단절은 이전 세대와 대기 목표를 무효화한다. 이미 ROS로 발행한 목표의 취소나 물리 정지를 보장하지 않는다. 발행 실패·응답 불명확 시 오류와 명령권 무효화를 유지하며 자동 재개하지 않는다.

`app/state.correction_inputs`는 보드별 배정 출처·그리퍼·그룹·채널·차단 사유를 제공한다. 센서 배정 변경은 저장과 보정권 회수를 같은 잠금에서 처리하고, 변경 이후의 새 프레임을 받아야 다시 시작할 수 있다. 실패한 저장은 기존 배정과 보정을 유지한다. 시나리오 준비와 MCP 보정 승인도 배정 리비전에 묶는다.

Motion 보정의 슬립 점수 임계값은 운전 창에서 지정할 수 있다(기본 0.2, 0 초과·1 미만). 수동 시작과 시나리오의 `correction.settings`에 `slip_trigger_score`, `slip_release_score`, `position_relax_score_threshold`를 같은 값으로 전달해 낮은 임계값에서도 기존 정책 검증과 일치시킨다. 연속 확인 횟수 3회·힘/위치 한계·보정 후 대기 등은 유지하며 자동 이완을 켜지 않는다. 실행 중인 값은 `control/state.correction.slip_trigger_score`로 읽고, 값 변경은 중지 후 새 시작에서 적용한다. 이 화면의 입력값은 전역 정책 파일을 덮어쓰지 않는다.

`control/state`에는 `publication`의 `queued/published/rejected/unconfirmed/inhibited`와 `observed_position`이 별도로 있다. GUI·MCP는 `published`를 실제 도착으로 표시하지 않는다. MCP의 `start_gripper_correction/stop_gripper_correction`도 같은 API를 사용하며 기존 실물 활성화·일회성 승인·운전 권한·대상 변경 검사를 따른다. 등록 시나리오의 실물 파지 인계·로봇암 매핑과 live 실행 제한은 별도이며 이번 수동·자동 보정 연결로 해제하지 않는다.

## 공용 앱 API와 기록

| 요청 | 구현된 동작 |
| --- | --- |
| `app/state` | `devices,profiles,installations,workspace,recording,recording_dir,config,mode` 조회. `recording_dir`는 `--data-dir` 아래 기록 폴더 경로이며 실행 중에는 바꾸지 않는다 |
| `app/workspace` | `get/save`: 기구·수동 센서 그룹 구성 저장. 깊은 검증 후 저장하며 제어 상태는 복원하지 않음 |
| `device/forget` | 해제된 수집 보드의 런타임 목록·최신 캐시 제거. 연결 중이면 거절 |
| `profile/request` | `list/get/validate/save/apply/unapply`: 제품 버전·설치 관리 |
| `record/request` | `start/stop/status/list/get/search`: 백엔드 정본 기록·페이지 조회 및 종료된 기록의 이벤트 검색 |
| `control/request`, `control/correction` | 명령권·명령·보정 세션. 기본 실물 어댑터 미구성은 거절 |
| `scenario/request` | 등록된 시나리오 `list/start/ready/stop/status`. `recover`는 같은 세션에서 종료를 확인한 mock 실행에만 관리자 확인·최신 세대를 요구. 기존 실행을 재개하지 않음 |
| `config/request` | `status`만 지원. 아직 구현하지 않은 설정 변경을 성공으로 답하지 않음 |

기록은 `<data-dir>/recordings/<recording_id>/session.json`과 `events.jsonl`에 남는다. GUI의 30Hz 표시 병합 전에 각 이벤트를 접수한다. 기록 큐 포화·쓰기 오류·종료 제한 시간 초과는 불완전 기록으로 표시한다. 조회·화면 재생은 저장된 명령을 실행하지 않는다.

Core는 승인된 시나리오의 첫 동작 전에 자동 기록을 열고 종료 상태를 남긴 뒤 닫는다. 자동 기록의 `origin`은 `scenario`이며 `scenario_runs`에는 실행 ID, 시나리오 ID, 표시 이름과 종료 상태가 기록된다. 자동 기록에 합류한 실행이 여럿이면 마지막 종료까지 기록한다. 실행 시작 시 이미 수동 기록이 진행 중이면 해당 기록에 시나리오 이벤트를 추가한다. 수동 기록은 사용자가 종료한다.

## 게이트웨이 공통 동작

- 표시 값은 토픽·출처·손가락별 최신값으로 병합하고 30Hz로 전송한다. GUI가 느려져도 정본 기록을 그 표시율로 줄이지 않는다.
- 접속 시 `app/state` → 배치 → 설정 → 제어 모드 → 장치 상태 → 기록 상태 → 나머지 최신값을 보낸다.
- 토큰이 구성된 연결은 `client/hello` 후 `subscribe`를 `session` 없이 시작한다. 다른 요청은 현재 `session`이 맞아야 한다. GUI·시나리오의 호출자와 대상 권한은 Gateway가 확인한다. 무토큰 개발 권한은 명시적인 모의 실행에 한정한다.
- 같은 `req_id`·같은 내용은 다시 실행하지 않고 마지막 결과를 돌려준다. 같은 ID·다른 내용은 거절한다.
- 로컬 Origin 검사·요청 크기·대기함 제한을 유지한다. 로컬 앱 전용이며 원격 공개 서버가 아니다.

이번 반영의 기준 커밋·검사·미검증 범위는 [MR 통합 결과](../docs/validation/results/2026-11-08-MR147-148-통합.md)와 [MR !145 리뷰 수정](../docs/validation/results/2026-11-08-MR145-리뷰-수정.md)을 따른다.

## 2026-11-13 관리형 시나리오 파일과 실물 연결

사용자 요청으로 ed04d469 복구본에 파일 등록·이름·보정 설정 저장과 Nova2/AG95 실물 시나리오 연결을 추가했다. 이전 절의 모의 전용 설명은 당시 구현 이력이다. 지원하는 실물 템플릿은 `hold-arm-v1`, `pick-place-1cycle-v1`, `return-home-v1`이다. 임의 Python 실행을 허용하지 않는다.

GUI의 운전·시나리오에서 검토된 원본 또는 `SCENARIO` 리터럴 설정 파일을 불러온다. 표시 이름을 비우면 `자체 시나리오1`, `자체 시나리오2`로 저장한다. 파지 인자·보정 설정·원본 파일명과 해시는 사용자 데이터 폴더의 `scenarios/library.json`에 저장한다. 등록된 Hold·Pick-place의 최초 파지 위치와 힘은 같은 항목에서 수정할 수 있다. 삭제는 라이브러리 항목을 제거하며, 기존 실행은 시작 시 확보한 사본을 사용한다. 등록 예제를 참고한다.

`return-home-v1`은 팔과 그리퍼를 함께 배정하는 초기 위치 복귀다. AG95를 위치 1000(장치 단위)으로 열고 실제 위치를 확인한 뒤 Nova2를 기본 관절각 `(90,0,90,0,-90,0)`로 이동한다. 홈 복귀 · 저장한 자세는 `args.home_joints`에 Q1~Q6을 도 단위로 저장한 별도 등록 파일이다. 이때 파일의 목표를 실행 사본에 고정하며 그 목표로 이동하고 도착을 확인한다. 그리퍼 개방에는 장비에서 검증한 허용 힘 범위의 최솟값을 사용한다. 팔은 MovJ의 `mode=True`, `param_value=[]`를 유지하고 GetAngle·RobotMode로 도착을 확인한다. 기본 홈은 `args`를 빈 객체로 지정한다. 두 복귀 항목 모두 `correction`은 빈 객체이며 센서 수집과 보정이 없어도 시작할 수 있다. 장착 묶음의 예약과 수동 명령권 충돌을 검사한다. Hold나 Pick-place를 끝낸 뒤 정지·예약 해제 및 물체와 이동 경로를 확인하고 복귀를 별도로 실행한다.

기본 시연 파일 4개는 `args.start_from_current=True`로 시작한다. 팔의 정지를 `RobotMode`와 `GetAngle` 3회 관측으로 확인하고 같은 실행의 `OPEN_BEFORE_PICK`에서 그리퍼를 위치 1000까지 연다. 개방 도착을 확인한 뒤 Hold는 `pose:pick`, Pick-place는 `pose:pick_above`로 현재 자세에서 바로 이동한다. 현재 자세 시작에는 `require_home`과 `auto_return_home`을 생략한다. 기존에 이 두 홈 옵션을 사용하는 저장본은 해당 홈 확인·복귀 순서를 사용한다.

기본 계란 시연 01·03의 `args.finish_at_place_above=True`는 내려놓기와 그리퍼 개방을 확인한 뒤 놓는 위치 바로 위로 상승하여 종료한다. 값이 없는 다른 Pick-place에서는 원래의 집는 위치 상공 복귀를 유지한다. 강한 파지 02는 별도로 등록할 수 있는 기존 예제다. GUI와 관리형 MCP의 시나리오 시작은 같은 Core 조건을 사용한다.

실린더 시연 04·05 파일에는 앱에 저장한 파지·상승 관절 목표와 15초 유지 시간을 담았다. 한 번의 `MovJ`로 상승한 뒤 15초간 유지하고, 파지를 유지한 채 처음 집은 자세로 한 번에 내려간다. 상승과 하강 속도는 모두 `v=10`이다. 최종 도착과 보정 명령권 반환을 확인한 뒤 개방하고, 개방 도착을 확인하면 완료한다. 중지 요청이나 장비·연결 이상이 발생하면 후속 이동과 개방을 차단한다. 예제 관절각은 파일을 등록할 때 적용되며, 기존 저장본은 저장된 관절 목표와 보정 설정을 사용한다.

실린더 시연 04 또는 05를 `HOLD`에서 사용자 요청으로 정상 중지한 뒤에는 팔 정지와 자원 반환을 먼저 확인한다. 운영자가 실린더를 받침으로 지지하거나 제거한 뒤 같은 팔·그리퍼로 현재 자세 시작을 명시적으로 요청할 수 있다. 같은 Core 세션에서 ROS 연결과 그리퍼 제어 세대가 유지되고, 최신 `HOLDING` 관측의 연결 세대·목표 위치·힘이 직전 파지와 일치할 때 허용 힘 범위의 최솟값으로 한 번 열 수 있다. 위치 1000을 목표로 `AT_TARGET` 및 실제 위치 오차 3 이내를 확인한 뒤 첫 팔 이동을 허용한다. 중지는 정지와 자원 반환까지 수행하며 개방은 다음 시작에서 요청한다. 다른 파지나 오래되거나 누락된 관측은 시작 조건에 따라 거절한다.

실물 시작은 연결된 Nova2 상태와 한 제공자의 MovJ/GetAngle/RobotMode/Stop, AG95 최신 초기화 피드백, 예약 장비와 ROS 설정의 일치, 센서 배정과 새 보정 입력을 확인한다. 시나리오 자식은 저장된 ROS 배포판·워크스페이스 환경과 시스템 Python을 사용한다. 앱을 시작하거나 파일을 등록하는 것만으로 드라이버를 시작하거나 목표를 발행하지 않는다.

센서 수집·슬립 판정·보정·그리퍼 발행은 백엔드가 맡는다. 시나리오의 AppGripper는 같은 명령 ID의 관측 결과를 기다리며, 파지한 실제 위치를 기준점으로 고정하고 보정 힘 전환과 새 센서 입력이 확인된 뒤 LIFT한다. 221필드는 기존 Motion schema 2/3 경로를 사용한다. Hold의 `hold_seconds=0`은 유효한 실행 heartbeat가 유지되는 동안 사용자 중지까지 유지한다. 양수로 설정하면 시간이 지난 뒤 보정 명령권을 반환한다. `release_after_hold=True`와 양수 유지 시간을 함께 지정하면 위 실린더처럼 내려놓고 개방한다.

Hold의 선택 인자 `lift_waypoints`는 a~f 관절각(deg) 6개를 쉼표로 구분한 중간 자세 1~12개를 세미콜론으로 잇는 문자열이다. `pick_joints`와 `lift_joints`를 함께 지정한다. LIFT와 시간제 하강은 각각 하나의 시나리오 이동으로 보고한다. 각 점에서 GetAngle·RobotMode 도착을 확인하며, 마지막 점의 도착만 다음 단계로 전이할 수 있다.

GRASP·정지 상태의 HOLD에서는 같은 연결·센서 배정의 유효한 입력이 잠깐 늦으면 실행을 유지한다. GRASP는 새 입력과 파지 인계가 확인될 때까지 LIFT를 대기한다. HOLD는 최신성 기준을 넘긴 입력으로 새 보정 목표를 발행하지 않고 유효한 입력을 기다린다. 확정된 단절·배정 변경·장비 오류는 즉시 중지 절차를 시작한다. 실행 상태의 `failure`와 코어 로그에는 최초 오류의 단계·코드·상세 내용을 함께 남긴다. `stop_evidence`·`arm_evidence`와 `resources`는 정지 관측과 예약 반환을 별도로 기록한다.

AppGripper의 기본 파지 요청 대기는 최초 목표 관측 10초와 실제 위치 기준점 재확인 10초, API 전송 여유 1초를 합친 21초다. 열기·준비 요청의 기본 대기는 10초이며 명시적인 `wait_s`는 요청 전체 기한을 덮어쓴다. 백엔드의 개별 명령 관측 제한 10초와 최신성·연속 표본·실제 위치 확인 조건은 유지한다. 두 단계가 진행되는 동안에도 같은 명령 ID를 조회하며 취소·heartbeat 검사를 계속한다.

관리형 live Hold/Pick-place는 센서 수집·배정·Motion 형식을 자식 실행 전에 확인한다. 준비가 부족하면 구체적인 사유로 거절하고 실행·장비 예약을 남기지 않는다. 실행 직후 조건이 바뀌어 실패한 경우 원래 API 오류를 시나리오 로그에도 남긴다.

그리퍼 보정 시작·중지와 명령권 반환은 이전 명령 세대 차단을 확인할 때까지 `accepted`이며, 같은 요청에 최종 `applied` 또는 `rejected`를 보낸다. ACK 지연·누락, 연결 교체 또는 세대 변경을 완료로 처리하지 않는다. 첫 목표 발행 전 종료에서도 예약 장치의 차단을 요청한다. 이 ACK는 실제 장비 정지 관측과 다르다. MCP의 live 보정 시작에는 현재 장비·센서 배정에 연결된 일회 승인이 필요하며, 종료·명령권 만료 시 운영 권한을 회수한다.

운전에 필요한 원격 오류 수정은 기존 위치·힘 한계와 221필드 입력을 유지하며 선별 반영한다. 검사는 가짜 ROS·합성 센서·로컬 프로세스로 진행하며 실제 파지·운반·정지 효과는 별도 확인 대상이다.

ROS 그리퍼 상태 제공자와 명령 구독자는 같은 노드·네임스페이스여야 하며 DDS endpoint GID를 실행 바인딩에 고정한다. 발행 직전에 바인딩을 다시 확인하고 endpoint가 바뀌면 이전 조회·피드백을 폐기한다. 발행 전 거절과 발행 결과 불명확을 구분하며, 불명확 결과는 취소 후 늦게 도착해도 점검 필요 상태를 유지한다. 일시적인 최신 피드백 부족은 유효한 새 관측으로 복구할 수 있다.

운전·시나리오의 **암·그리퍼 복구**는 운영자의 유휴·주변 확인 후 `control/recovery start`로 요청한다. 실행·보정을 중지하고 자식 종료·이전 명령 차단을 기다린 뒤 별도 ROS 노드에서 Stop과 RobotMode를 확인한다. 알람(9)은 ClearError, 전원 꺼짐(3)은 PowerOn, 비활성(4)은 EnableRobot을 각각 필요한 때 한 번만 사용한다. 활성·정지 모드(5) 3회와 복구 스레드 종료, 초기화된 그리퍼의 최신 비이동 관측 2개를 확인한 뒤 오류·예약을 해제한다. 그리퍼 위치 변경·초기화와 시나리오 자동 재개는 하지 않는다. 실패·취소 때는 복구 스레드 정리까지 제어 차단을 유지하고, 미확인 상태의 예약을 해제하지 않는다. 결정과 미검증 범위를 참고한다.

`control/recovery`는 `start/status`와 `control/recovery` 상태 이벤트를 제공한다. 시작 본문은 `{action:"start",command_id,devices:{robot,gripper},confirm_idle:true}`이고 상태 조회는 `{action:"status"}`다. 같은 운영자의 같은 명령 ID는 한 작업만 실행한다. 복구 요청은 일반 요청 캐시 포화와 독립적으로 처리하되 명령 ID·승인·대상 바인딩 검사는 유지한다. 초기 파지·열기의 관측 대기도 원래 요청 ID를 재사용하고 백엔드가 원본 `accepted` 요청에 최종 응답을 보내므로 반복 조회가 미완료 요청으로 누적되지 않는다.
