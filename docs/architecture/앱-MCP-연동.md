# 앱 MCP 연동

에이전트는 공통 stdio 어댑터를 사용한다. Linux 설치 앱의 기본 연결에서는 GUI 도구와 Core 조회·운영 도구가 Core 앱 안의 Gateway를 공유한다. Windows와 개발 실행에서는 GUI가 별도 루프백 브리지를 사용한다.

## Windows에서 시작하기

Windows에서는 NSIS 설치 프로그램(`Tactile-Touch-GUI Setup <버전>.exe`)으로 설치하거나 압축 해제형 `win-unpacked` 폴더에서 앱을 실행한다. 두 배포본과 Linux `.deb` 패키지에는 체크섬을 확인한 공식 Node.js 24 LTS 런타임이 들어 있다. 복사한 설정은 Windows에서 `resources/mcp/node.exe`, Linux에서 `resources/mcp/node`를 실행하고 `resources/mcp/server.mjs`를 인수로 전달한다. Windows 및 외부 Core 모드에서 로컬 GUI 브리지 포트와 토큰은 `TACTILE_MCP_GUI_PORT`, `TACTILE_MCP_GUI_TOKEN`으로 전달한다.

Linux AppImage에서 복사한 설정은 AppImage 파일의 절대 경로를 실행한다. 어댑터는 자신의 마운트에서 번들 코드와 PC 도우미를 찾으므로 GUI를 재시작해도 기존 설정을 쓸 수 있다. AppImage 파일을 옮겼거나 이전 버전에서 설정을 복사했다면 **MCP 설정 복사**로 등록값을 갱신한다.

Windows 휴대용 EXE에서 복사한 설정은 `command`로 `node`를 사용하며 `args`에 경로 자리표시자를 넣는다. Node.js 24 이상을 준비하고 `args`의 자리표시자를 별도 어댑터의 고정 절대 경로로 바꾼다. 예를 들어 아래 `npm ci` 명령으로 소스 작업본의 의존성을 설치하고 `dashboard/tactile-gui/mcp/server.mjs`의 절대 경로를 지정한다.

소스에서 실행할 때는 Node.js 24 이상을 준비하고 저장소 루트에서 아래 명령을 실행한다.

```powershell
npm.cmd ci --prefix .\dashboard\tactile-gui
npm.cmd --prefix .\dashboard\tactile-gui run dev
```

1. GUI의 **설정 › MCP 연결**을 연다. 기본 포트는 `8766`이며, 수신을 중지한 상태에서 `1024`~`65535` 범위의 포트를 지정할 수 있다. 주소는 `127.0.0.1:<포트>`로 표시된다.
2. 로컬 수신을 시작한다. **수신 대기**는 이 주소가 열려 있다는 뜻이다. 에이전트가 인증된 요청을 보내면 상태가 「요청 대기 중」으로 바뀌고 **최근 수행 작업**에 명령이 보인다(요청 시각은 행에 마우스를 올렸을 때). HTTP 어댑터는 MCP 클라이언트가 initialize에서 보낸 이름을 영숫자·공백·`.-_` 64자로 정리해 `x-tactile-mcp-client` 헤더로 보내고, 브리지는 토큰 검사를 통과한 요청에서만 다시 정리해 「Codex 연결됨」 같은 표시에 쓴다. 표시용이며 권한 판단에 쓰지 않는다. 관리형 Unix 경로는 이름을 전달하지 않는다.
3. 연결을 닫으려면 수신을 중지한다. 앱을 다시 열면 메인 창을 띄운 뒤 저장된 수신 설정과 포트를 적용한다. 시작 진행과 실패는 **MCP 연결**에 표시한다.

환경 변수로 토큰을 공급하지 않으면 앱이 생성한 토큰을 운영체제의 보안 저장소로 보호한다.

### 에이전트에 설정을 복사해 등록하기

**설정 › MCP 연결**에서 로컬 수신을 시작하고 **MCP 클라이언트**를 선택한 뒤 **MCP 설정 복사**를 누른다. 아래 사용자 설정에 `tactile-gui` 항목을 추가하거나 갱신한다. JSON 설정에 `mcpServers`가 이미 있으면 그 안의 `tactile-gui` 항목만 옮긴다. HTTP 브리지를 쓸 때만 복사한 설정에 포트와 접속 토큰이 들어간다. 이 경우 개인 설정에서 관리하고 포트 변경 후 다시 복사한다.

| 클라이언트 | 사용자 설정 | 적용 확인 |
| --- | --- | --- |
| Codex | `~/.codex/config.toml`의 `[mcp_servers.tactile-gui]` | Codex 재시작 후 `/mcp` [공식 안내](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) |
| Claude Code | `~/.claude.json`의 `mcpServers` | Claude Code를 다시 시작한 뒤 `/mcp` [공식 안내](https://code.claude.com/docs/en/mcp#mcp-installation-scopes) |
| Gemini CLI | `~/.gemini/settings.json`의 `mcpServers` | Gemini CLI를 다시 시작한 뒤 `/mcp` [공식 안내](https://geminicli.com/docs/tools/mcp-server/) |
| Antigravity CLI | `~/.gemini/config/mcp_config.json`의 `mcpServers` | `/mcp`에서 설정을 다시 불러오고 연결 상태 확인 [공식 안내](https://antigravity.google/docs/mcp) |

목록에서 `tactile-gui`를 확인한 뒤 “현재 tactile-gui의 작업 화면을 알려줘”라고 요청한다. GUI 설정 › MCP 연결의 상태가 「요청 대기 중」으로 바뀌거나 **최근 수행 작업**에 명령이 보이면 로컬 연결까지 확인할 수 있다. Gemini CLI의 개인용 Google 계정 로그인은 종료되었으며, Google은 Antigravity CLI로의 이전을 안내한다. [Google 지원 안내](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)

### 환경 변수로 시작하기

기존 방식도 쓸 수 있다. 저장소 루트에서 아래 명령을 실행하고 같은 PowerShell에서 에이전트를 시작한다. Electron과 에이전트가 셸에서 같은 브리지 토큰을 상속한다.

```powershell
$guiDir = (Resolve-Path .\dashboard\tactile-gui).Path
$mcpScript = Join-Path $guiDir 'mcp\server.mjs'
npm.cmd ci --prefix $guiDir
$env:TACTILE_MCP_GUI_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
Start-Process -FilePath 'cmd.exe' -ArgumentList '/d', '/c', 'npm.cmd run dev' -WorkingDirectory $guiDir -WindowStyle Hidden
```

GUI를 이미 열어 두었다면 환경 변수를 받은 프로세스로 다시 시작한다. GUI에 저장한 포트가 있으면 그 값을 사용한다. 저장한 포트가 없으면 `TACTILE_MCP_GUI_PORT`, 이 변수도 없으면 기본값 `8766`을 사용한다. 에이전트가 쓰는 포트는 GUI에 표시된 주소와 맞춘다. GUI에서 수신을 꺼 둔 경우에는 **설정 › MCP 연결**에서 다시 시작한다.

### Codex에 환경 변수 방식으로 등록

Codex 사용자 설정 `config.toml`에 아래 항목을 추가한다. `C:/path/to/S15P31C105` 부분을 현재 작업본의 절대 경로로 바꾸고 위 PowerShell에서 `codex`를 시작한다. 이미 실행 중인 호스트를 쓰려면 해당 프로세스의 환경에도 같은 변수가 있어야 한다. [Codex 공식 설정 안내](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.tactile-gui]
command = "node"
args = ["C:/path/to/S15P31C105/dashboard/tactile-gui/mcp/server.mjs"]
env_vars = ["TACTILE_MCP_GUI_TOKEN", "TACTILE_MCP_GUI_PORT", "TACTILE_CORE_URL", "TACTILE_MCP_CORE_TOKEN", "TACTILE_MCP_DEMO", "TACTILE_MCP_ALLOW_MOCK_ACTIONS", "TACTILE_MCP_ALLOW_LIVE_CONTROL", "TACTILE_MCP_ALLOW_ROS"]
```

### Claude Code에 환경 변수 방식으로 등록

같은 PowerShell에서 로컬 범위에 서버를 등록하고 `claude`를 시작한다. [Claude Code 공식 설정 안내](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server)

```powershell
claude mcp add --transport stdio --scope local tactile-gui -- node "$mcpScript"
claude
```

## Linux 설치 앱의 기본 연결

앱을 열고 **설정 › MCP 연결 › GUI 연결 켜기**를 선택한 뒤 새 MCP 설정을 복사한다. 이 스위치는 Electron의 GUI 요청 중계만 등록한다. Core 조회와 요청별 운영 권한은 Gateway가 결정한다. 이전 버전 백엔드가 실행 중이면 이전 앱에서 작업을 안전하게 종료한 뒤 새 앱을 실행한다. 실물과 데모는 각 실행 모드의 별도 소켓·자격·데이터 경로를 사용한다.

```text
Codex ── MCP stdio ── MCP 어댑터 [MCP 자격] ──┐
                                               ├── Unix 소켓 1개 ── Core 앱의 Gateway ── Core Runtime
Electron main [GUI 자격, GUI 중계 등록] ───────┘                         │
Electron renderer ◀────────── IPC ───────── Electron main ◀────────────┘
```

| 요청 | 처리 위치와 승인 |
| --- | --- |
| GUI 화면·수동 센서 그룹·기록 재생 | Gateway가 Electron main에 중계한다. renderer는 기존 화면과 작업 공간 저장 경로를 사용한다. `replace_saved_my_mechanism`은 일회성 승인 후 중계한다. 작업 공간의 기구 제거는 제어 연결이 없는 기구에 허용한다. |
| Core 조회·일반 운영 | Gateway가 Core Runtime의 기존 조회와 기록 API를 호출한다. 기록 시작·중지, 프로필 검증·신규 버전 저장, 저장된 ROS 설정으로 기존 드라이버 관찰을 연결하거나 해제하는 작업은 역할 범위에서 처리한다. |
| 센서 연결·해제, 실물 프로필 적용·해제 | 실물 모드에서 현재 연결 대상과 정확한 인자를 확인한 일회성 승인이 필요하다. |
| 센서 펌웨어 | 실물 관리형 연결에서 업로드 후보와 상태를 조회한다. 등록 이미지 업로드는 보드 모델·버전·포트를 확인한 일회성 승인과 Core의 장치 점유 검사를 통과해야 한다. |
| ROS 관리 | `TACTILE_MCP_MANAGED_ALLOW_ROS=1`로 Gateway와 어댑터 양쪽에 명시적으로 활성화한다. 설정 저장, 드라이버 시작, 앱이 시작한 드라이버를 정리할 수 있는 연결 해제는 일회성 승인을 요구한다. |
| 구동·시나리오 | 실물 모드는 `TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL=1`이 양쪽에 필요하다. 실제 이동·자동 보정 시작·실물 시나리오 시작은 일회성 승인과 기존 제어 임대·예약·한계 검사를 모두 통과해야 한다. 임대 해제와 중지 요청은 물리적 정지의 확인이 아니다. |

GUI와 MCP는 각각 다른 자격을 `client/hello`로 확인하고 연결 종료까지 역할을 유지한다. Gateway는 자격과 역할을 대조하고 MCP의 GUI 등록·응답·앱 종료·범위 밖 직접 호출을 거절한다. 직접 연결할 수 있는 프로세스는 OS의 소켓·자격 파일 접근 설정으로 관리한다. 소켓·자격을 파일 단위로 마운트하는 환경은 Core 재시작 후 갱신한다.

1. 어댑터가 실행할 종류·인자를 `mcp/prepare-action`으로 보낸다. 승인 대상이면 Gateway가 현재 Core 세션과 MCP 연결에 묶인 45초 도전값을 만든다.
2. 어댑터가 Codex의 기본 MCP 확인 폼으로 정확한 종류와 인자를 표시한다. Codex가 수락하고 운영자가 확인 항목을 체크한 경우에만 어댑터가 실행을 요청한다. 확인을 지원하지 않는 클라이언트, 거절, 취소 또는 만료는 요청을 종료한다. [Codex 확인 정책](../../dashboard/tactile-gui/README.md#codex에서-일회성-승인-받기)
3. Gateway가 `mcp/execute-action`에서 같은 연결, 세션, 만료와 준비 당시 대상을 검사한 뒤 도전값을 한 번 소비한다. 대상이 달라지면 다시 요청한다. 실행 후 응답이 끊기면 상태부터 조회한다.

사용자 확인은 어댑터와 연결된 Codex 호스트가 담당한다. Gateway의 도전값은 준비한 작업과 실행 요청을 묶는 값이다. 로컬 MCP 자격으로 소켓에 직접 접근할 수 있는 프로세스에는 Codex 확인 폼이 적용되지 않으므로 배치 환경에서는 그 자격에 접근할 수 있는 프로세스를 관리한다. 앱 화면에서 직접 수행하는 작업은 기존 GUI 역할과 확인 절차를 사용한다.

기본 운영 목록에서 모의 도구 8개를 제외한다. 관리형 데모에서 Gateway와 어댑터에 `TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS=1`을 설정하면 모의 Core 도구 7개를 공개한다. `show_mock_tip_sensor`는 GUI 내장 모의 코어를 쓰는 개발 실행에서만 공개한다. 테스트는 운영 환경과 다른 임시 소켓과 데이터를 쓴다.

### 외부 Core와 개발 연결

외부 Core·Windows·개발 실행의 GUI 루프백 HTTP와 외부 Core WebSocket 계약을 유지한다. 외부 Core 인증은 기존 등록 토큰과 별도 활성화 조건을 따른다. 이 경로에는 위 관리형 Unix 승인 검증이 적용되지 않는다.

복사한 설정으로 GUI에 연결한다. 별도 PC 백엔드도 사용하려면 클라이언트에서 실행되는 어댑터에 필요한 `TACTILE_CORE_URL`, `TACTILE_MCP_CORE_TOKEN`, `TACTILE_MCP_DEMO`, `TACTILE_MCP_ALLOW_MOCK_ACTIONS` 값을 전달한다. Codex에서 복사한 설정은 이 환경 변수 이름들을 전달 목록에 포함한다. Gemini CLI에서 토큰을 환경 변수로 관리하려면 서버의 `env`에 해당 변수 참조를 명시한다. [Gemini CLI 환경 변수 안내](https://geminicli.com/docs/tools/mcp-server/#environment-variable-expansion)

장비 없이 시험하려면 별도 PowerShell에서 저장소의 `pc/`로 이동해 `python -m core.launcher --demo`를 실행한다. 에이전트를 실행할 PowerShell에 `$env:TACTILE_MCP_DEMO = '1'`을 설정하고 “demo 센서의 새 프레임과 연결 상태를 읽어줘”라고 요청한다. MCP는 기본 `ws://127.0.0.1:8765`로 연결한다. 다른 루프백 포트는 `TACTILE_CORE_URL`로 지정한다. 무토큰 연결은 백엔드가 확인한 모의 모드에서 허용한다.

등록 토큰을 쓰는 백엔드에서는 `client: mcp`인 호출자 토큰을 `TACTILE_MCP_CORE_TOKEN`으로 전달한다. 조회에는 `observe` 권한이 필요하다. 장비 범위를 지정한 토큰은 해당 장비를 대상으로 하는 조회에 사용한다. 앱 전체 상태·작업 구성·프로필·기록의 조회에는 앱 범위의 토큰을 사용한다. [백엔드 호출자 인증](../../pc/README.md#호출자-인증)

모의 기록과 시나리오를 시작·중지할 때는 MCP 서버 시작 전에 `TACTILE_MCP_DEMO=1`과 `TACTILE_MCP_ALLOW_MOCK_ACTIONS=1`을 설정한다. 기록에는 백엔드의 `edit`, 시나리오에는 `drive` 권한이 필요하다. 시나리오 실행은 등록 ID·인자·장비 역할을 백엔드가 검사한다.

`start_scenario`와 `start_mock_scenario`는 선택 항목 `correction`을 받아 `scenario/request start`에 그대로 전달한다. 형식은 `{source, policy?, force?, max_close_delta?, settings?}`이며 센서 수집·자동 보정·그리퍼 발행은 백엔드가 맡는다. `settings`의 이름·범위는 백엔드의 Motion 정책 검사를 통과해야 한다. `list_scenarios`로 `pick-place-1cycle-v1`과 허용 인자·역할을 확인하고, `get_scenario_status`로 실행에 고정한 `correction`과 단계를 조회한다. 새 직접 구동 도구는 추가하지 않았으며 기존 모의 모드·명시적 활성화·실물 일회성 승인 경계는 그대로다. 현재 픽앤플레이스는 mock 전용이다.

같은 모의 옵션은 `claim_mock_gripper`, `move_mock_gripper`, `release_mock_gripper`를 노출한다. 백엔드가 모의 모드인지 먼저 확인하고, 명령 발행을 물리 위치 관측으로 해석하지 않는다. 별도 백엔드의 실물 구동 요청을 구성하려면 명시적 MCP 토큰과 `TACTILE_MCP_ALLOW_LIVE_CONTROL=1`이 모두 필요하다. 이 경우 `claim_gripper_control`, `move_gripper`, `release_gripper_control`, `start_gripper_correction`, `stop_gripper_correction`, `start_scenario`, `stop_scenario`가 노출되며 백엔드의 `drive` 권한·장비 범위·예약·임대·어댑터·검증된 한계와 실물 승인 검사를 우회하지 않는다. ROS 설정의 `gripper_control.enabled`는 선택한 드라이버에서 정규화하며 AG95는 별도 체크 없이 자동 연동한다. 이전 설정의 꺼짐 값도 같은 규칙을 적용한다. 명령 토픽·제어 장치 ID와 기존 위치/힘 범위는 유지하며 최신 초기화 상태가 있어야 실물 발행을 수락한다. AG95 설정 저장은 정규화된 구성으로 운전 권한을 검사하고 저장·연결만으로 목표를 발행하지 않는다. 실물 그리퍼 어댑터는 가짜 ROS로만 검증했다. 명령권 해제·시나리오 중지 요청은 물리적 정지의 확인이 아니다. 실물 실행은 별도 장비 가드레일을 따른다.

`get_app_state.correction_inputs`는 보드별 배정 출처(`workspace/profile/unconfigured`), 대상 그리퍼, 그룹·채널, 배정 리비전과 차단 사유를 반환한다. 기존 `get_workspace`와 센서 그룹 부착 도구를 그대로 사용한다. 현재 작업 공간에 해당 보드의 그룹이 있으면 그 배정을 우선하며, 미배정·여러 그리퍼·전단 외 채널은 추측하지 않고 거절한다. 배정 변경 뒤 준비한 보정 승인은 대상 변경으로 거절한다.

`start_gripper_correction`과 `stop_gripper_correction`은 같은 실물 제어 활성화 조건에서 노출한다. 시작은 `device_key,generation,source,policy,anchor_position,force,max_close_delta`와 선택적 `max_runtime_ms`, `slip_trigger_score`를 받는다. `slip_trigger_score`는 `hold_motion`에서만 허용하며 0 초과·1 미만이다(생략 시 기존 0.2). GUI와 동일하게 확인·해제·이완 점수 기준을 같은 값으로 맞춰 전달하고 자동 이완은 켜지 않는다. 적용값은 `get_gripper_status.correction.slip_trigger_score`로 확인한다. 실행 중 변경은 보정을 중지하고 새 시작으로 요청한다. 센서는 작업 공간의 기존 센서 그룹 배정으로 해당 그리퍼에 연결되어야 하며 제품 프로필 설치는 필요 없고 실제 관측 위치와 시작 기준을 확인한다. 중지는 최신 세대로 보정을 끝내고 명령권을 반환하며, 열기나 물리 정지를 의미하지 않는다. 두 도구는 관리형 Gateway의 운전 허용 목록에 연결하며 live 시작에는 일회성 승인이 필요하다. 중지는 추가 승인 없이 요청할 수 있다. 승인 준비 후 ROS 연결·토픽·범위 바인딩이 바뀌면 거절한다. `get_gripper_status`의 `publication`과 `observed_position`으로 대기·ROS 발행·실제 관측을 나눠 확인한다.

보정 시작·중지와 `release_gripper_control`은 이전 명령 세대 차단 ACK 대기 중에는 `accepted`이며 원래 요청으로 최종 `applied/rejected`를 받는다. 제한 시간 초과나 연결·세대 변경은 성공으로 바꾸지 않는다. 상태 조회는 대기 여부를 포함한 스냅샷을 즉시 반환한다. 명령권 반환·만료·무효화 뒤에는 해당 운영자의 실물 발행 권한도 정리한다.

초기 위치 복귀 `return-home-v1`도 기존 `inspect_scenario_file`·`save_scenario`·`list_scenarios`·`start_scenario`를 사용한다. 별도 복귀 목표는 파일의 `args.home_joints`에 Q1~Q6 각도를 도 단위의 쉼표 구분 문자열로 넣어 저장하고, 저장된 항목으로 실행한다. 저장 목록에서 목표값을 확인할 수 있다. `devices:{robot,gripper}`에 두 대상을 배정한다. 그리퍼가 위치 1000(장치 단위)에 도착했음을 관측한 뒤 팔을 `(90,0,90,0,-90,0)`도로 이동한다. 센서 수집이나 보정 없이 실행하며 `args`와 `correction`은 빈 객체다. 관리형 live 시작은 기존 일회 승인, 장착 묶음 예약, 두 장비의 현재 경로 검사를 거친다. 이전 실행의 정지와 예약 해제, 물체와 이동 경로를 확인한 뒤 별도로 시작한다. Hold와 Pick-place에서 `args.require_home=True`를 지정하면 같은 초기 자세를 관측한 뒤 시작한다.

실린더 시연 04 또는 05를 `HOLD`에서 `stop_scenario`로 중지한 뒤에는 `get_scenario_status`에서 `cancelled`, 팔 정지 관측, 자원 `released`를 확인한다. 운영자가 실린더를 받침으로 지지하거나 제거한 뒤 같은 장비로 관리형 시나리오를 명시적으로 `start_scenario`로 시작한다. 기존 live 승인과 권한, 현재 Core 세션과 ROS 연결, 그리퍼 제어 세대, 직전 파지와 일치하는 최신 `HOLDING` 관측을 확인한다. 조건이 맞으면 현재 자세 시작의 `OPEN_BEFORE_PICK`에서 한 번 열고, 위치 1000 개방을 확인한 뒤 지정된 첫 파지 목표로 이동한다. 기존 자동 홈 설정은 `AUTO_OPEN_GRIPPER`와 홈 이동 순서를 사용한다. `stop_scenario`는 정지와 자원 반환을 요청한다.

`get_scenario_status`는 단건과 목록에 최초 실패 `failure: {phase,code,detail} | null`을 반환한다. `grasp_lost`는 허용된 보정 OFF 시연에서 인계 후 물체 낙하가 관측되면 참이 된다. 시간 제한이 있는 HOLD의 설정과 남은 시간은 초 단위의 `hold_seconds`와 `hold_remaining_seconds`로 읽는다. `sensor_wait`가 참이면 GRASP의 새 센서 입력이나 정지 상태 HOLD의 보정 입력을 기다리고 있다. 정지 확인은 `stop_evidence`·`arm_evidence`, 예약 해제는 `resources`에서 확인한다. 조회는 실행에 명령을 보내지 않는다.

`get_control_recovery_status`는 장비 복구의 `job_id,state,phase,detail,devices,actions,robot_mode,error`를 읽는다. `recover_robot_and_gripper`는 명시한 `devices:{robot,gripper}`와 `confirm_idle:true`로 복구를 시작하며 내부 command_id를 같은 작업에 유지한다. 관리형 live 구동 활성화와 일회 승인이 필요하고 실행 직전에 ROS 경로·장치·그리퍼 세대를 다시 검사한다. 복구 시작만 최대 60초까지 원래 요청의 최종 응답을 기다린다. 승인 거절·취소·대상 변경이면 장비 명령을 보내지 않는다. 복구는 이전 시나리오/보정의 중지와 명령 차단, 상태별 필요한 서비스, 실제 정지 관측 후 예약 해제로 구성되며 팔 위치 이동·그리퍼 열기/초기화·이전 실행 재개를 요청하지 않는다. 일반 API 요청이 포화돼도 복구 조회·승인 실행은 별도로 처리하고 동일 명령 ID와 승인 nonce의 중복 실행을 차단한다.

ROS 설정과 드라이버 관리를 별도 백엔드에서 사용하려면 백엔드를 토큰 등록 파일과 `--allow-mcp-ros`로 시작하고 어댑터에 명시적 MCP 토큰과 `TACTILE_MCP_ALLOW_ROS=1`을 전달한다. 백엔드는 범위 없는 인증 MCP 호출자에만 요청을 허용하며 게이트웨이의 `edit`/`drive` 권한 검사와 ROS 설정 검증을 유지한다. 관리형 데스크톱에서는 위 Unix 연결의 별도 활성화·일회성 승인 조건을 적용한다. `start_ros_drivers`는 저장 설정의 리비전·대상·시작 및 유휴 장비 확인을 요구한다. 드라이버 시작이 실제 움직임을 일으킬 수 있으므로 장비 가드레일을 따른다. ROS 도구 시험은 가짜 게이트웨이와 서비스로 수행했으며 실제 ROS·장비는 미검증이다.

## Nova 2에 AG-160-95 장착

장착값을 정해 두었다면 “Nova 2의 Link6에 AG-160-95를 붙여 X 6 mm, yaw 15°로 맞추고 Nova2_AG-160-95_6mm라는 이름으로 바로 저장해줘”라고 요청한다. `compose_save_my_mechanism`은 미리보기를 생략하고 기존 앱의 URDF 합성과 기구 기본 자세를 사용해 MY 기구를 저장한다. 응답은 저장한 파일에서 다시 읽은 결과다.

```json
{
  "baseId": "nova2",
  "attachmentId": "ag95",
  "mountLink": "Link6",
  "positionMm": [6, 0, 0],
  "rotationDeg": [0, 0, 15],
  "name": "Nova2_AG-160-95_6mm"
}
```

저장 이름은 필수다. 생략한 위치와 회전의 기본값은 각각 `[0,0,0]`이다. 같은 이름이 있으면 오류를 반환한다. 저장 응답이 시간 초과되면 재시도 전에 `get_saved_my_mechanism`으로 해당 이름을 조회한다.

장착 링크 조회와 미리보기 없는 저장에는 URDF와 필요한 메타데이터만 읽는다. 저장할 때는 앱이 원본 메시를 저장 폴더로 복사하고, 3D를 열 때 메시를 불러온다.

저장한 기구를 곧바로 작업 공간에서 보고 싶으면 “저장하고 메인 작업 공간에서 열어줘”라고 함께 요청한다. `compose_save_my_mechanism` 또는 `save_my_mechanism`에 `openInWorkspace: true`를 지정하면 저장값을 확인한 뒤 3D 기구 탭을 연다. 3D 탭을 여는 데 실패하면 먼저 저장 결과를 확인하고, 저장된 기구를 다시 열도록 요청한다.

Windows에서 실행 중인 Codex App Server에 Nova 2와 AG-160-95 저장 요청을 보내고, 저장값을 확인한 도구 응답까지 측정했다. 동일한 모델과 추론 설정에서 기존 경로는 10.49초, 바로 저장은 7.75초였다. MCP 실행 시간은 기존 성공 호출 합계 499ms에서 새 호출 89ms로 줄었다. 기존 경로에서는 배열 요소가 문자열로 전달되어 한 번 재시도했다. 각 경로의 단일 실행 결과이며 앱과 MCP 연결을 준비하는 시간은 포함하지 않았다.

바로 저장 경로에서 모델과 추론 강도를 바꿔 같은 장착값으로 두 번씩 저장했다. 앱과 MCP 연결이 준비된 상태에서 자연어 명령 제출 시점부터 첫 도구 시작과 저장값 검증 응답까지의 시간을 각각 쟀다. 시험 이름은 매번 다르게 지정했다.

| Codex 모델과 추론 강도 | 첫 MCP 호출까지 | 저장값 확인까지 |
| --- | --- | --- |
| GPT-6.1 Sol `xhigh` | 6.07~7.66초 | 6.14~7.75초 |
| GPT-6.1 Sol `low` | 5.36~5.81초 | 5.43~5.87초 |
| GPT-6 Luna `low` | 4.61~6.06초 | 4.67~6.12초 |

Codex 데스크톱에서 반복 저장에 사용할 채팅의 `/reasoning`으로 낮은 추론 강도를 선택할 수 있다. 설정은 해당 채팅에 적용된다. [OpenAI Docs의 데스크톱 명령 안내](https://learn.chatgpt.com/docs/app/slash-commands#available-slash-commands)

### 미리보기에서 조정한 뒤 저장

1. “Nova 2에 AG-160-95를 달아서 MY 기구 장착 미리보기를 열어줘”라고 요청한다. GUI의 **MY 기구 장착 미리보기**가 열리고, `prepare_my_mechanism`이 초안의 `draftId`를 돌려준다.
2. “X 위치를 6 mm, yaw를 15°로 바꿔줘”라고 요청한다. `update_my_mechanism_draft`가 같은 초안의 위치와 회전을 바꾸고 3D 화면에 반영한다. `get_my_mechanism_draft`로 현재 값을 확인할 수 있다.
3. “이대로 Nova2_AG-160-95라는 이름으로 MY 기구에 저장해줘”라고 요청한다. `save_my_mechanism`이 저장한 URDF와 매니페스트에서 읽어 확인한 이름과 장착값을 반환한다. 저장한 조합은 **기구 추가 › MY 기구**에서 다시 불러올 수 있다.

Nova 2의 기본 장착 링크는 `Link6`이다. 위치는 링크 기준 XYZ(mm), 회전은 URDF roll/pitch/yaw(°) 순서다. 생략한 초기 위치와 회전은 각각 `[0,0,0]`이다. 다른 조합은 프리셋 ID 또는 저장된 `my:<이름>`을 사용하고 모델 상세에서 확인한 URDF 링크를 지정한다.

| 단계 | 도구 입력 예시 |
| --- | --- |
| `prepare_my_mechanism` | `{"baseId":"nova2","attachmentId":"ag95","mountLink":"Link6"}` |
| `update_my_mechanism_draft` | `{"draftId":"<초안 ID>","positionMm":[6,0,0],"rotationDeg":[0,0,15]}` |
| `get_my_mechanism_draft` | `{"draftId":"<초안 ID>"}` |
| `save_my_mechanism` | `{"draftId":"<초안 ID>","name":"Nova2_AG-160-95"}` |
| `get_saved_my_mechanism` | `{"name":"Nova2_AG-160-95"}` |

초안은 작업 구성과 별도로 편집한다. `cancel_my_mechanism_draft`에 초안 ID를 전달하면 저장 전 편집을 취소할 수 있다. 새 기구나 복사본을 저장할 때 이름이 겹치면 다른 이름으로 요청한다. GUI로 직접 작업할 때는 미리보기의 **장착**에서 값을 바꾸고 **MY 기구로 저장**을 누를 수 있다. 직접 저장에서 이름이 겹치면 앱의 덮어쓰기 확인이 열린다.

저장 결과의 위치는 장착 링크 기준 XYZ(mm), 회전은 URDF roll·pitch·yaw(°)다. 장착 관절 식별 정보가 없는 기존 파일은 이름과 구성 부품을 반환한다. 저장 응답이 시간 초과되면 재시도 전에 `get_saved_my_mechanism`으로 지정한 이름을 조회한다.

### 저장된 기구의 장착값 고치기

“선택한 MY 기구의 yaw만 15°로 바꾸고 새 이름으로 저장해줘”처럼 요청한다. `get_gui_context`에서 현재 선택과 내장 모의 코어·외부 백엔드 모드, 열린 초안과 대화상자를 확인할 수 있다. `edit_saved_my_mechanism`으로 편집 초안을 열고, `update_my_mechanism_draft`에 `rotationPatchDeg: {"yaw":15}`를 전달하면 나머지 축은 현재 값을 사용한다. XYZ도 `positionPatchMm`으로 개별 축을 바꿀 수 있다.

바꿀 값과 사본 이름을 정했다면 `edit_save_my_mechanism`에 `{"name":"작업용_그리퍼","rotationPatchDeg":{"yaw":20},"openInWorkspace":true}`를 전달한다. 현재 선택한 MY 기구의 저장 파일에 요청한 축 변경을 적용하고 사본을 확인한 뒤 메인 3D 화면에서 연다. 장착값 편집 미리보기는 생략하며, `openInWorkspace`를 생략하면 모델을 3D로 로드하지 않고 저장과 확인만 수행한다. 별도 저장본을 지정하려면 `sourceName`을 전달한다.

직접 편집은 원본 URDF와 버전으로 장착값을 바꾸고, 앱이 해당 버전을 확인한 뒤 원본 메시를 사본에 복사한다. Windows의 별도 테스트 프로필에서 Nova 2와 ORCA 기구의 yaw를 바꾸고 디스크에 저장된 값을 확인하는 MCP 호출은 첫 호출을 제외한 6회 중앙값이 약 118 ms에서 56~60 ms로 줄었다. 앱 시작, 자연어 해석, 3D 열기는 측정 범위에 포함하지 않았다.

`save_my_mechanism`은 새 이름으로 편집 사본을 만든다. 원본을 교체하라는 요청에는 `replace_saved_my_mechanism`을 사용한다. Linux 관리형 연결에서는 원본 교체 전에 Gateway가 일회성 승인을 확인한다. 편집을 시작한 뒤 원본이 바뀌면 최신 파일을 다시 열어 확인한다.

이미 저장한 기구를 보려면 “실험용_그리퍼를 3D로 보여줘”라고 요청한다. `show_saved_my_mechanism`은 `{"name":"실험용_그리퍼"}`로 저장된 모델을 작업 구성과 분리된 보기 전용 3D 미리보기에 연다. 렌더링이 끝나면 준비 상태를 반환한다.

보기 전용 미리보기가 열려 있을 때 다른 저장본을 표시하거나 새 장착 미리보기를 요청하면, 새 대상을 확인한 뒤 기존 미리보기를 교체한다. 편집 중인 초안은 먼저 저장하거나 취소한다.

작업을 이어가려면 “실험용_그리퍼를 메인 작업 공간의 3D 기구 탭에서 열어줘”라고 요청한다. `open_saved_my_mechanism_in_workspace`는 `{"name":"실험용_그리퍼"}`로 저장된 기구를 연다. 작업 공간에 이미 있으면 그 기구를 선택하고, 처음 열면 기존 **기구 추가 › MY 기구** 경로로 추가한다. 3D 화면이 준비되면 결과를 반환한다.

### 데모에서 3D 기구 탭의 모의 손끝 센서 보기

GUI 내장 모의 코어를 쓰는 개발 실행에서 모의 도구를 활성화한 경우에 사용한다. GUI의 내장 모의 코어에서 “실험용_그리퍼를 작업 공간에 열고 첫 번째 손끝의 모의 센서 데이터를 보여줘”라고 요청한다. AG-160-95가 포함된 저장 기구를 열고 센서까지 표시하려면 `show_mock_tip_sensor`에 `{"name":"실험용_그리퍼","tip":1,"openInWorkspace":true}`를 전달한다. 이미 작업 공간에서 선택한 MY 기구라면 `name`을 생략할 수 있다. 두 번째 손끝은 `tip: 2`를 쓴다.

도구는 작업 공간의 기구에 모의 수집 보드의 2×2 센서를 연결하고 3D 뷰에서 손끝의 센서 모니터 창을 연다. 모의 데이터가 들어오면 준비 상태를 반환한다. 이 센서 연결은 작업 공간에 속하며, 저장된 MY 기구는 원래 모델로 계속 불러올 수 있다. 표시용 부착 위치와 채널 순서는 전시 예제를 따른다. [전시용 MY 기구](../../dashboard/tactile-gui/examples/my-mechanisms/README.md#roboworld)

| 손끝 | 윗줄 | 아랫줄 |
| --- | --- | --- |
| `tip: 1` · AG95 finger1 | CH0 · CH2 | CH1 · CH3 |
| `tip: 2` · AG95 finger2 | CH4 · CH6 | CH5 · CH7 |

연속해서 작업할 때는 Electron을 켜 둔 채 MCP가 연결된 같은 Codex 세션에서 요청한다. 같은 기구나 모의 센서를 다시 열면 이미 준비된 작업 공간의 기구와 센서 연결을 재사용한다. 3D 모델을 처음 열 때는 렌더링을, 모의 센서를 처음 연결할 때는 샘플 수신을 확인한 뒤 완료를 반환한다.

Windows의 동일한 Nova 2와 AG-160-95 테스트 모델에서 연결된 MCP의 호출 시간만 비교했다. 첫 모의 센서 창은 1,971 ms에서 350 ms로 줄었다. 같은 3D 탭 다시 열기는 5회 중앙값이 55 ms에서 8 ms로, 센서 창 다시 열기는 24 ms에서 9 ms로 줄었다. 앱·Codex 시작 시간과 자연어 해석 시간은 측정 범위에서 제외했다.

## 구성된 센서의 차트와 현재 값

“왼쪽 센서 차트를 열고 현재 값을 읽어줘”라고 요청한다. `show_sensor_view`가 기존 센서 차트 탭을 열거나 이미 열린 탭을 선택하고 탭 ID와 센서 그룹을 반환한다. `includeSnapshot: true`를 주면 채널 값도 같은 응답에 포함한다. 화면을 바꾸지 않고 값을 읽을 때는 `get_gui_sensor_snapshot`을 사용한다. 두 도구 모두 `get_gui_context`에서 확인한 `{"groupId":"S1"}` 또는 `{"name":"왼쪽","mechanismId":"<기구 ID>"}`를 사용한다. 대상을 생략하면 현재 센서 탭을 사용하거나 선택한 기구의 센서 그룹이 하나일 때 그 그룹을 사용한다. 이름이 겹치면 그룹 ID를 지정한다.

스냅샷은 센서 그룹, 보드 출처, 링크·수신 상태와 채널별 `sample`·`usable`을 반환한다. `sampleView` 기본값은 `raw`이며 채널의 원시 값과 보드 읽기 상태를 유지한다. `sampleView: "display"`를 전달하면 GUI와 같은 데드밴드를 적용한 값과 적용한 `displayDeadbandCounts`를 반환한다. `show_sensor_view`에서는 `includeSnapshot: true`와 함께 지정한다. `usable`은 GUI에서 벡터로 표시할 수 있는지를 나타낸다. 표시할 현재 값이 없으면 `no_data`와 이유를 반환한다. 실시간 화면에서는 수신한 호스트·장치 시각이 있을 때 함께 제공하고, 재생 화면에서는 `source.mode`가 `replay`이고 기록 시작 기준의 현재 재생 위치를 `timestamps.cursorUs`로 반환한다. 두 도구는 이미 구성된 센서와 GUI가 받은 데이터만 사용한다. 센서 부착·설정 변경·장치 연결이나 측정 요청은 발생하지 않는다.

`get_display_deadband`로 현재 표시 데드밴드를 읽고 `set_display_deadband {counts}`로 설정 화면과 같은 0–100 counts 범위에서 변경한다. 원시 센서 프레임과 기록 파일은 그대로 읽을 수 있다.

보드의 모든 센서를 기존 보드 대시보드에서 보려면 `get_app_state`에서 보드 키를 찾고 `show_collector_dashboard {boardKey}`를 호출한다. 이미 열린 보드 탭은 선택하고, 닫혀 있으면 앱의 기본 보드 배치로 다시 연다.

`get_live_chart_series`는 GUI에 이미 수신된 최근 최대 150개 실시간 그래프 값을 오래된 순서부터 읽는다. `by`가 `channel`이면 `sourceId`에 `<보드 키>:<채널>`, `group`이면 그룹 ID, `board`이면 보드 키를 지정한다. `sensorKind` 기본값은 `shear`이며 `limit`로 조회할 최근 프레임 수를 줄일 수 있다. 선택한 프레임 범위의 결측값은 숫자 샘플에서 제외된다. 기본 `sampleView: "display"`는 표시 데드밴드를 채널 값에 적용한 뒤 그룹·보드 값을 평균한다. `raw`는 데드밴드 적용 전의 크기를 반환한다. `receiveRateHz`는 앱의 수신률이며 신선한 스트림이 없으면 빈 샘플과 `null` 수신률을 반환한다. 이 도구는 현재 화면과 장치 상태를 바꾸지 않는다.

### 수동 센서 그룹과 3D 모니터

`create_sensor_group`에 `boardKey`, 순서 있는 `channels`, `rows`, `cols`를 전달한다. 기존 수동 그룹은 `get_gui_context`에서 ID를 찾아 `update_sensor_group`, `attach_sensor_group`, `unassign_sensor_group`, `remove_sensor_group`으로 관리한다. 응답의 `persistence`가 `saved`이면 Core에서 작업 공간 저장을 확인했다. `unconfirmed`일 때는 중복 수정 전에 `get_workspace`를 조회한다. 제품 프로필로 설치된 그룹은 프로필 도구로 관리한다.

좌표를 정하기 전에는 `assign_sensor_group {groupId, mechanismId}`로 기구에만 배정한다. 같은 기구에 다시 배정하면 기존 부착을 유지하고, 다른 기구에 배정하면 기존 링크·좌표·MY 센서 자리 연결을 비운다. `open_sensor_placement {groupId, mechanismId}`는 기존 3D 부착 창을 연다. 이미 부착한 센서는 위치 단계에서, 새 부착은 링크 단계에서 시작한다. 창을 열거나 취소하는 동안 작업 공간은 바뀌지 않는다. 좌표를 이미 알면 `attach_sensor_group`으로 바로 저장한다.

ORCA 핸드와 AG95 그리퍼는 내장 모델이든 MY 기구 안(팔에 단 그리퍼 등, 링크 이름에 `ag95_` 같은 장착 접두사)이든 `attach_sensor_group {groupId, mechanismId, placement: "default"}`로 3D 부착 창의 「기본 위치」와 같은 자리에 붙인다. 이때 `link`·`face`·`positionMm`·`rotationDeg`는 넣지 않는다. 핸드는 엄지·검지·중지·약지·소지 끝(손끝 패드), 손바닥 순서이고, 그리퍼는 왼쪽 팁 안쪽면 가운데, 오른쪽 팁 안쪽면 가운데 순서다. 같은 기구의 다른 센서 그룹이 이미 부착된 링크와 MY 기구에 저장된 센서판이 놓인 링크의 자리는 건너뛴다. MY 기구에 그리퍼·핸드가 둘 이상이면 자리 이름 앞에 접두사가 붙는다(예: `ag95_2 · 왼쪽 팁 안쪽면`). 응답의 `defaultSpot`이 고른 자리이고 `group.mount`가 계산된 링크·면·좌표다. 기본 위치가 없는 기구이거나 자리가 모두 찼으면 `INVALID_ARGUMENTS`로 거절하므로 좌표를 직접 지정한다. 자리는 모델 형상에서 계산한 화면 표시 위치이며 실측 장착 위치가 아니다.

`show_sensor_monitor_3d`는 장착된 그룹을 기구 탭의 실시간 3D 센서 모니터에서 연다. 새 샘플이 아직 없으면 `no_data`를 포함한 현재 표시 상태를 반환한다.

### 대시보드 위젯 편집

`create_dashboard_tab`은 빈 커스텀 대시보드를 열고 `tabId`를 반환한다. 이미 열린 탭을 선택하려면 `show_gui_tab`을 호출한다. `get_dashboard_layout`은 현재 탭 또는 지정한 `tabId`의 행, 분할, 칸 ID와 등록된 그룹 및 선택 가능한 그래프 소스를 반환한다. 차트 칸의 ID는 이동 후에도 유지된다. 레이아웃을 초기화하거나 자동 레이아웃이 센서 구성에 맞춰 다시 만들어지면 최신 ID를 조회한다.

`update_dashboard_layout`은 `edit.action`으로 작업을 지정한다.

- `add`는 `kind`, `groupId`와 선택적 빈 `cellId`로 차트를 추가한다. `set_kind`는 기존 칸의 차트 형태를 바꾸고 `remove`는 칸을 닫는다.
- `split`은 `direction`에 `right` 또는 `down`을 받는다. `move`는 `cellId`, `targetId`, `zone`으로 차트를 옮기고 `move_to_end`는 맨 아래로 보낸다.
- `resize_row`의 `height`는 CSS 픽셀이다. `resize_split`의 `index`는 분할선 앞 칸의 0부터 시작하는 인덱스이고, `share`는 인접한 두 칸 중 앞 칸의 비율이다.
- `set_graph`는 `by`, 센서 `kind`, `items`로 최대 8개 그래프 항목을 지정한다. `graphSources`의 `key`를 사용하고 비워 둘 색상 슬롯에는 `null`을 넣는다.
- 모든 차트 형태는 같은 보기 전환을 가진다(차트 패널 머리 문법, 결정 D22). `set_grid_mode`의 `mode`는 `grid`(따로 보기: 채널마다 칸·막대·타일, 그래프는 채널별 선)와 `single`(한번에 보기: 방향 격자는 Σ 합성 벡터, 히트맵·막대·수치는 보이는 채널의 평균 \|v\|와 최대 채널, 그래프는 묶음 평균선. 이미 MCU 평균이면 MCU 유지)이다. 그래프는 `graph.by`를 바꾸고 그래프 목록을 그 칸 센서 기준으로 다시 채운다. 그래프가 아닌 칸의 `single`은 보이는 채널이 2개 이상이고 값 종류가 하나일 때만 받는다(섞인 종류의 평균·합성은 뜻이 없다). 그렇지 않은 칸은 `get_dashboard_layout`에서 저장값과 관계없이 `gridMode: grid`로 보인다.
- `set_channels`는 그래프가 아닌 칸에서 보일 채널을 `groups[].channels` 안의 서로 다른 값으로 지정한다. `null` 또는 전체 채널이면 저장 값을 지워 전체를 보인다. 그래프 선은 `set_graph`로 고른다. 여러 묶음 칸에서는 칸 묶음(첫 묶음)에만 적용하고 더한 묶음은 그대로 둔다.
- `set_sources`는 그래프가 아닌 칸 하나에 그릴 센서 묶음을 `sources: [{groupId, channels}]`(1~8개, 첫 항목이 칸 묶음)로 통째로 바꾼다(결정 D23). `groupId`는 `groups[].id`의 서로 다른 값, `channels`는 그 묶음 채널의 서로 다른 부분집합이고 `null`이면 전체다. 한 개만 보내면 기존 단일 묶음 칸이 된다. 여러 묶음 칸의 한번에 보기는 묶음마다 집계 1칸(막대는 1개)이며, 모든 묶음을 합쳐 보이는 채널이 1개이거나 값 종류가 섞이면 따로 보기로 보인다. 칸 묶음이 삭제되면 다음 묶음이 그 자리를 대신한다.
- `get_dashboard_layout`은 모든 차트 칸에 `gridMode`(저장 값이 없으면 형태별 기본: 방향 격자 `single`, 히트맵·막대·수치 `grid`, 그래프는 `by`에서 계산)와, 고른 경우 `channels`를 낸다. 묶음을 더한 칸은 `sources: [{groupId, channels|null}]`(칸 묶음 먼저)를 함께 낸다. 묶음 하나인 칸에는 `sources`가 없다. `groups[]`에는 `channels`가 함께 있다. 형태 id `grid`(화면 이름 「방향 격자」)와 `gridMode` 값은 기존 클라이언트와 저장된 배치 호환을 위해 그대로다.
- `reset`은 현재 탭의 기본 배치를 적용한다.

`show_sensor_monitor_3d`가 반환한 `panelId`를 `update_floating_widget`에 전달해 위치와 크기를 조정한다. `show_dashboard_mini_mechanism`은 대시보드 조작창(`dashboard-controls:<기구 ID>`)만 열며 별도 3D 창은 없다(2026-11-15). 조작창은 자리가 고정되어 `update_floating_widget`의 `bounds`는 거절된다. 예를 들어 `{"panelId":"<열린 위젯 ID>","bounds":{"x":60,"width":320}}`은 위젯 영역 안에서 위치와 크기를 CSS 픽셀 단위로 조정한다. 여러 채널이 있는 3D 센서 창은 `gridMode`를 `grid` 또는 `single`로 지정할 수 있다. 적용된 값은 응답 및 `get_gui_context.openPanels`에 나타난다. 배치와 표시 모드 변경은 현재 GUI 세션에 적용된다.

## 기록에서 이벤트 찾아 재생

GUI와 MCP를 같은 PC 백엔드에 연결한 뒤 “이 기록에서 처음 5초 안에 발생한 슬립을 찾아 차트에서 열어줘”라고 요청한다. `list_recordings`에서 종료된 기록의 ID를 찾고 `search_recording_events`에 `{"recording_id":"<기록 ID>","from_us":0,"to_us":5000000,"detection_state":"slip"}`를 전달한다. 시간 범위는 기록 시작부터의 마이크로초다. 센서 장치 키나 토픽으로도 검색 범위를 좁힐 수 있다. 현재 조회 구간에 일치 항목이 없어도 `next_offset`이 있으면 이어서 검색할 수 있다.

검색에서 아직 색인하지 않은 위치로 바로 이동하면 `indexing: true` 동안 응답의 `next_offset`으로 요청을 이어간다. 검색 결과로 연 차트는 원본 이벤트 앞뒤 최대 1,000줄씩 불러오며 기록 시작부터의 경과 시각을 유지한다. 이 화면에서는 구간을 재생할 수 있으며 원본 내보내기는 기록 목록에서 전체 기록을 열어 사용한다.

시나리오 자동 기록은 `get_recording_status` 및 `list_recordings`에서 `origin: "scenario"`와 `scenario_runs`로 확인한다. `scenario_runs[]`의 `run_id`, `scenario_id`, `display_name`으로 실행을 식별하고 `state`로 확정된 종료 결과를 읽는다. 겹친 실행은 같은 기록에 포함된다. 수동 `stop_recording`은 수동 기록을 닫는다. 자동 기록 저장은 플레이백을 열지 않는다. `open_gui_panel {panel:"recordings"}`는 앱의 **기록 열기**와 같은 목록을 연다.

선택한 검색 결과의 `event_index`를 `open_recording_at`의 `eventIndex`로 넘긴다. 예를 들어 `{"recordingId":"<기록 ID>","eventIndex":24}`는 원본 JSONL에서 0부터 센 이벤트 번호 24의 시각에 GUI 차트를 일시정지 상태로 연다. 당시의 기록 구성과 센서 값을 표시하며, 당시 센서 그룹이 없으면 재생 화면에 기록 채널을 표시한다. 재생 화면은 센서 프레임, 로봇팔·그리퍼 관측과 구간 내 그리퍼 보정 상태를 같은 재생 위치에 표시한다. `return_to_live`로 이전 실시간 작업 탭에 돌아온다.

`open_recording`은 종료된 전체 기록을 일시정지 상태로 연다. `play_recording`, `pause_recording`, `seek_recording {atUs}`로 열린 기록이나 이벤트 구간을 제어한다. `export_recording_csv`는 열린 전체 기록을 내보낸다. `import_recording_csv`는 선택창에서 고른 기록을 화면 재생으로 연다. 선택 인자 `source`는 기록 목록의 「파일 찾아보기…」와 「폴더 찾아보기…」에 대응하는 선택 방식이다. `csv`(기본값, 기존 호출과 같음)는 저장한 센서 CSV 폴더, `file`은 `session.json`·`events.jsonl`·`sensor_*.csv`·「저장」으로 내보낸 `.json`, `folder`는 다른 데이터 폴더에서 복사한 백엔드 기록 폴더나 CSV 폴더를 고른다. 기록을 여는 도구의 응답은 기록 ID, 센서 보드 키(`boardKey`), 기록된 장비 출처 목록(`feedbackSources`)을 제공한다. 그리퍼 보정 기록이 있는 대상은 `correctionDeviceKeys`에 포함된다. 센서 프레임이 없는 원본 기록은 `boardKey: null`이며 기록된 기구 관측과 보정 상태를 기구 대시보드에서 재생한다. 센서 CSV는 센서값을 재생한다. 재생과 시간 이동은 화면에만 적용된다. 이 도구에는 경로를 넘기지 않고 Electron 선택창에서 운영자가 지정한다. 대화상자를 취소하면 취소를 반환한다.

## 현재 작업 공간을 URDF로 저장

`save_workspace_mechanism {mechanismId, name}`으로 현재 작업 공간의 기구를 새 MY 기구로 저장한다. 표시 중인 관절 자세, 자식 기구 하나의 장착 위치·회전, 부모·자식에 부착한 센서판과 보드·채널, 지원하는 ROS 부품의 관절 대응을 포함한다. 센서만 부착한 기구도 저장할 수 있다. 기존 이름을 덮어쓰지 않으며 제품 프로필 센서와 여러 자식 기구는 GUI의 URDF 저장 제약을 적용한다. 저장한 파일과 자세·센서 정보를 다시 읽어 확인한 뒤 응답한다. 저장 결과의 `modelId`를 `get_mechanism_model`에 넘기면 관절 대응을 확인할 수 있다. 현재 작업 공간의 ROS 수신원 선택은 그 기구에 저장되므로 새 사본을 열면 사본의 부품별 수신원을 지정한다.

## 제공 도구

작업 공간에서 로봇암 Link6에 그리퍼를 붙이려면 `get_gui_context`의 두 기구 ID와 `get_mechanism_model`의 정확한 링크를 사용한다. `attach_workspace_mechanism`에 부모·자식 ID와 링크를 전달한다. 옵션인 `positionMm`, `rotationDeg`는 링크 기준 XYZ(mm)와 RPY(°)다. GUI에 표시한 관계는 Core 작업 공간에 저장되고, 응답의 `persistence`에서 저장 확인 여부를 볼 수 있다. MY 기구 저장·편집 도구는 사용자가 해당 MY 모델이나 저장 작업을 지정한 요청에서 사용한다.

| 기능 | MCP 도구 |
| --- | --- |
| 현재 화면·선택·열린 초안 조회 | `get_gui_context` |
| 기구 목록·링크와 MY 기구의 센서 자리·ROS 관절 대응 조회 | `list_mechanism_presets`, `get_mechanism_model` |
| 현재 작업 공간 조립·센서·표시 자세를 MY 기구로 저장 | `save_workspace_mechanism` |
| 장착값으로 MY 기구 바로 저장 | `compose_save_my_mechanism` |
| MY 기구 초안·저장 | `prepare_my_mechanism`, `edit_saved_my_mechanism`, `update_my_mechanism_draft`, `get_my_mechanism_draft`, `cancel_my_mechanism_draft`, `save_my_mechanism`, `get_saved_my_mechanism` |
| 편집한 MY 기구 원본 교체 | `replace_saved_my_mechanism` |
| 저장본의 장착값 수정과 사본 저장을 한 번에 처리 | `edit_save_my_mechanism` |
| 저장된 MY 기구 3D 미리보기 | `show_saved_my_mechanism` |
| 작업 공간의 3D 기구 탭 열기 | `open_saved_my_mechanism_in_workspace` |
| 데모 선택 도구의 모의 손끝 센서 | `show_mock_tip_sensor` |
| 구성된 센서 차트·3D 모니터·GUI 현재 값 | `show_sensor_view`, `show_sensor_monitor_3d`, `get_gui_sensor_snapshot` |
| 표시 데드밴드 읽기·변경 | `get_display_deadband`, `set_display_deadband` |
| 대시보드 만들기·배치 조회·편집 | `create_dashboard_tab`, `show_gui_tab`, `get_dashboard_layout`, `update_dashboard_layout` |
| 대시보드 조작창과 3D 플로팅 위젯 | `show_dashboard_mini_mechanism`, `update_floating_widget` |
| 수동 센서 그룹 구성 | `create_sensor_group`, `update_sensor_group`, `assign_sensor_group`, `open_sensor_placement`, `attach_sensor_group`, `unassign_sensor_group`, `remove_sensor_group` |
| 수집 보드 전용 대시보드 열기 | `show_collector_dashboard` |
| 수집 보드 표시명 변경·목록에서 제거 | `rename_sensor_board`, `remove_sensor_board` |
| 실시간 차트 시계열·수신률 조회 | `get_live_chart_series` |
| GUI 화면 열기 | `open_gui_panel` |
| 운전·시나리오 탭·배치·너비 변경 | `update_operations_panel` |
| 기구·장치·설정 창과 작업 탭 닫기 | `close_gui_panel`, `close_gui_tab` |
| 작업 공간 기구 장착·위치 및 회전 조정·분리 | `attach_workspace_mechanism`, `update_workspace_mount`, `detach_workspace_mechanism` |
| 단독 프리셋을 작업 공간에 추가 | `add_preset_mechanism` |
| 작업 공간의 기존 3D·대시보드 열기, 기구 이름 변경 | `show_workspace_mechanism`, `rename_workspace_mechanism` |
| 작업 공간 기구의 표시 방향 | `set_workspace_mechanism_orientation` |
| 저장 MY 센서 자리를 수집 보드 채널에 연결 | `fill_my_mechanism_sensor_slot` |
| 프리셋의 자세 표시 모드·수신원 또는 저장 MY 기구의 부품별 수신원 지정 | `assign_mechanism_feedback` |
| 작업 공간의 기구 제거 | `remove_workspace_mechanism` |
| 앱·장비·센서 상태 | `get_app_state`, `get_workspace`, `list_device_ports`, `get_sensor_snapshot`, `get_gripper_status` |
| 선택적 ROS 설정·환경·연결·드라이버 | `get_ros_settings`, `save_ros_settings`, `check_ros_environment`, `connect_ros`, `start_ros_drivers`, `disconnect_ros` |
| ROS 피드백 읽기 | `get_ros_feedback` |
| 관리형 센서 수집 및 기록 시작·중지 | `connect_sensor`, `disconnect_sensor`, `start_recording`, `stop_recording` |
| 관리형 ROS 발견·관찰·선택 기동 | `discover_ros_drivers`, `observe_discovered_ros_driver`, `get_ros_observation_status`, `connect_gripper_observer`, `disconnect_gripper_observer`, `start_discovered_ros_driver` |
| 관리형 프로필 검증·저장·설치·해제 | `validate_product_profile`, `save_product_profile`, `apply_product_profile`, `unapply_product_profile` |
| 제품 프로필·기록 조회 | `list_product_profiles`, `get_product_profile`, `get_recording_status`, `list_recordings`, `get_recording_events` |
| 기록 이벤트 검색·차트 이동·실시간 복귀 | `search_recording_events`, `open_recording_at`, `return_to_live` |
| 전체 기록 열기·재생·이동·CSV | `open_recording`, `play_recording`, `pause_recording`, `seek_recording`, `export_recording_csv`, `import_recording_csv` |
| 시나리오 조회 | `list_scenarios`, `get_scenario_status` |
| 선택적 인증 구동 요청 | `claim_gripper_control`, `move_gripper`, `release_gripper_control`, `start_gripper_correction`, `stop_gripper_correction`, `start_scenario`, `stop_scenario` |
| 선택적 모의 실행 | `start_mock_recording`, `stop_mock_recording`, `start_mock_scenario`, `stop_mock_scenario` |
| 선택적 모의 그리퍼 명령 | `claim_mock_gripper`, `move_mock_gripper`, `release_mock_gripper` |

`get_gui_context`의 `openPanels`는 위에 있는 창부터 공통 ID와 닫기 가능 상태를 반환한다. `activePanel`은 맨 위 창이다. `open_gui_panel`은 앱 설정(`app_settings`)·설정·장치·기록 목록·프리셋·MY 목록·센서 추가·전시 화면 등 명시된 앱 화면을 열고 표시를 확인한다. 센서 부착이나 3D 센서 작은 창처럼 대상이 필요한 화면은 기존 GUI 흐름과 전용 도구에서 연다.

운전·시나리오는 기본으로 오른쪽 사이드바에 표시한다. `get_gui_context.operationsPanel`과 `update_operations_panel`은 적용된 `{visible, placement, width, tab}`을 반환한다. 사이드바의 공통 ID는 `operations`, 종류는 `sidebar`다. 변경 요청에 `placement: "sidebar" | "dialog"`, 양수 `width`(CSS px), `tab: "scenario" | "library" | "gripper"` 중 하나 이상을 전달한다. 탭은 시나리오 실행·복구, 등록·편집, 그리퍼·보정에 각각 대응한다. 표시 방식과 너비는 이 PC에 저장하고 탭은 앱 세션에서 유지한다. 닫힌 패널은 `open_gui_panel {panel: "operations"}`으로 연다. 패널 자체 대화상자는 사이드바로 전환할 수 있으며 다른 확인창·대화상자가 열려 있으면 변경을 거절한다. 화면 변경은 장비 명령을 보내지 않는다.

`close_gui_panel`에는 정확한 창 ID, `top`, `all`을 전달한다. 중첩 확인창은 취소하고, 편집을 버리라는 명시 요청이 있으면 `discardUnsaved: true`로 닫는다. 처리 중인 작업과 운영체제 대화상자가 남으면 그 ID와 이유를 보고한다. `close_gui_tab`은 탭 ID 또는 `all`을 받아 탭만 닫는다. 전시 화면을 열고 닫을 때는 앱이 실제 전체화면 상태로 전환됐는지 확인한 후 응답한다. 메인 창이 로드되는 동안에는 준비 후 다시 요청한다.

GUI에서 직접 시작한 실행이 자동으로 전시 화면을 열면 `get_gui_context.openPanels`에서 ID `exhibit`와 제목 **시나리오 전시 모드**로 확인한다. 전시 중에는 운전 패널을 일시 숨기고 `operationsPanel.visible`은 `false`다. `close_gui_panel`에 `exhibit`를 지정하면 화면을 닫고 운전 패널을 다시 표시한다. 실행 상태는 `get_scenario_status`, 중지 요청은 기존 시나리오 도구를 사용한다. MCP에서 `open_gui_panel`로 전시 화면을 직접 열면 일반 전시 화면이 표시된다.

`add_preset_mechanism`은 `nova2`, `ag95`, `orca-left` 단독 기구를 새로 추가하고 3D 렌더링을 확인한다. `remove_workspace_mechanism`은 정확한 작업 공간 기구 ID를 요구하며 제어 연결이 있으면 거절한다. 해당 기구의 센서는 미배정으로, 하위 기구는 분리된 상태로 남고 저장된 MY 기구 파일은 삭제하지 않는다. 기구 제거는 하드웨어 연결 해제나 물리 장비 정지를 실행하지 않는다.

`set_workspace_mechanism_orientation {mechanismId, orientation}`으로 작업 공간 3D 탭의 표시 방향을 `up`, `down`, `side` 중 하나로 바꾼다. 장착 위치·회전과 별도로 적용되는 화면 설정이다.

`assign_mechanism_feedback`으로 관측 중인 수신원을 3D 자세 표시에 지정한다. `persistence: "saved"`는 Core의 작업 공간 저장을 확인했다는 뜻이다. `persistence: "unconfirmed"`는 앱에 선택이 반영됐으나 Core 저장 확인이 남았다는 뜻이므로, 다시 지정하기 전에 `get_workspace`를 조회한다. 이 동작의 `affectsDeviceControl`은 `false`다. ROS 드라이버 연결·기동과 장치 제어는 별도의 도구를 사용한다.

- **저장 MY 기구**는 `get_gui_context`에서 작업 공간 기구의 `id`, `modelId`, `myFeedbackSources`와 현재 `observedFeedbackSources`를 확인한다. `get_mechanism_model {modelId}`의 `feedbackParts`에서 지정할 부품의 `partId`와 `model`을 고른다. 각 항목의 `joints`는 ROS 관절 이름에서 합성 URDF의 관절 이름으로 가는 대응이다. `partId`는 그 대응에서 Nova 2의 `joint1` 또는 AG95의 `gripper_finger1_joint`에 해당하는 정확한 URDF 관절 이름이다.
- 부품마다 `assign_mechanism_feedback {mechanismId, partId, source}`를 호출한다. 예를 들어 `roboworld`의 그리퍼 관절 ID가 `my_AG_160_95_2x2_gripper_finger1_joint`라면 그 값을 그대로 사용하고, `source`에는 관측 목록에서 모델이 `ag95`인 수신원의 ID를 넣는다. 해당 부품만 수동으로 돌리려면 `source` 대신 `mode: "manual"`을 전달한다. 결과의 `partId`와 `source`로 적용 대상을 확인하고 다시 연 작업 공간에서는 `myFeedbackSources`를 조회한다.
- 기존 MY 파일도 URDF 구조로 지원 부품을 확인할 수 있으면 같은 절차를 사용한다. `feedbackParts`가 비어 있으면 모델을 수동으로 표시한다.
- **단독 Nova 2·AG-160-95 프리셋**은 기존과 같이 `partId`를 생략한다. `source`를 지정하거나 `mode: "manual"`, `mode: "auto"` 중 하나를 사용한다.

`discover_ros_drivers`는 저장된 ROS 설정으로 역할별 상태 출처를 확인한다. 관찰 연결이 열려 있으면 관찰 결과를 읽고, 연결이 없으면 일회성 그래프 검색을 수행한다. `missing`은 설정한 토픽이나 서비스가 검색 범위에서 보이지 않았다는 뜻이다. 검색에 실패하거나 상태를 판단할 수 없으면 `unknown`을 반환한다. `get_ros_observation_status`는 현재 관찰 단계와 역할별 피드백 상태·소유권을 반환한다.

검색에서 확인한 외부 또는 앱 소유 역할은 `observe_discovered_ros_driver {target, config_revision}`로 관찰한다. 이미 열린 관찰 연결을 재사용하며 새로 열기 전에는 선택한 상태 출처를 다시 확인한다. 기존 `connect_gripper_observer`도 그리퍼 상태 출처를 확인한 뒤 같은 경로를 사용한다.

명시적으로 기동을 요청받았을 때만 `start_discovered_ros_driver {target, config_revision}`에 검색 결과의 저장 설정 리비전과 미발견 역할 하나를 지정한다. Codex의 일회성 승인에서 운영자가 유휴 상태와 기동 대상을 확인한다. Core는 실행 전 설정·대상 상태와 ROS 그래프를 다시 확인한다. 이미 출처가 발견된 역할, 상태를 판단할 수 없는 역할, 앱에서 시작한 드라이버가 있는 세션은 기동 요청을 거절한다. GUI에서 직접 기동하려면 `open_gui_panel {panel:"ros_settings"}`로 ROS 2 설정을 열고 **연결** 탭의 **앱에서 드라이버 시작** 구역을 사용한다.

`disconnect_gripper_observer`는 그리퍼와 로봇팔이 공유하는 앱의 ROS 관찰 연결을 해제한다. 외부에서 실행 중인 드라이버는 계속 동작한다. 앱이 시작한 드라이버를 포함하거나 상태를 확인할 수 없는 연결은 관찰 해제 도구가 거절한다.

GUI와 관리형 MCP의 신규 수집 보드 연결은 기본으로 Motion 형식을 사용한다. `connect_sensor`의 `input_format`을 생략하면 기존 보드의 형식이나 설치된 제품 프로필 형식을 먼저 사용한다.

`rename_sensor_board {boardKey, name}`은 현재 앱 세션의 표시명만 바꾼다. 보드 키는 유지되며 `get_gui_context.collectors`에서 이름을 확인할 수 있다. `remove_sensor_board {boardKey}`는 이미 연결이 끊긴 보드를 목록에서 제거한다. 연결 중이면 먼저 기존 `disconnect_sensor`와 해당 실행 조건을 적용한다. 보드의 센서 그룹도 함께 지우고 기구 부착도 사라지며, 응답의 `removedSensorGroupIds`가 지운 그룹, `detachedSensorGroupIds`가 그중 기구에 부착돼 있던 그룹이다(GUI 「제거」와 같음). 활성 제품 프로필 그룹이 있는 보드는 제거할 수 없다. MY 기구에 저장된 센서판과 제품 프로필은 보존한다. MY 기구 센서 자리는 보드를 연결해도 저절로 채우지 않으므로 `fill_my_mechanism_sensor_slot`으로 채운다. `persistence`는 작업 공간 저장 확인 상태를 나타낸다.

`get_sensor_snapshot`은 `sensor:` 접두어를 뺀 `device_key`를 받아 연결된 출처의 새 프레임을 기다린다. 값과 시각·유효성은 백엔드 형식을 따른다. 목록의 `offset`은 0부터 시작하고, 응답의 `next_offset`이 있으면 다음 페이지를 요청할 수 있다. `get_recording_events`는 종료된 기록에서 기본 10건, 최대 40건을 읽는다. 원래 기록의 구성 스냅샷이 필요하면 `include_snapshot: true`를 지정한다.

### 센서 펌웨어 업로드

Linux의 관리형 실물 연결에서 `list_firmware_upload_options {}`로 앱에 등록된 Nano 33 IoT·GIGA R1 WiFi CM7 운영 이미지와 연결된 보드의 후보를 조회한다. 후보의 포트·모델·버전·예상 프로토콜과 `target_id`를 사용한다. 후보가 없으면 준비 상태나 보드 식별 사유를 반환한다.

`upload_sensor_firmware {port, target_id}`는 같은 후보의 두 값을 받는다. 승인 폼에 Core가 확인한 모델·버전·포트를 표시한다. 승인 후에도 장치나 이미지가 달라졌거나 보드가 연결·예약·FULL 실행 또는 복구 보호 중이면 요청을 거절한다. 업로드 접수 응답의 `id`는 작업 조회에 사용한다.

`get_firmware_upload_status {id?}`는 최신 작업의 업로드·헤더·수신 결과를 구분해 반환한다. 작업을 시작한 적이 없으면 null을 반환하고, 지정한 ID를 최신 결과에서 찾을 수 없으면 `FIRMWARE_JOB_UNAVAILABLE`을 반환한다. 승인 뒤 결과를 받지 못했을 때는 상태를 먼저 조회한다. GIGA의 기존 수집 연결이 복원되면 GUI가 검증된 격자를 비어 있는 보드에 자동 적용한다. 미등록 GIGA는 수신 확인 뒤 작업 상태의 최신 포트와 새 장치 키를 `connect_sensor`에 지정한다. 생성된 그룹은 연결된 GUI의 `get_gui_context`에서 확인할 수 있다. [코어 업로드 계약](코어-인터페이스.md#47-등록-센서-펌웨어-업로드-s15p31c105-316)

### 수집 보드 전체 재검사

Linux 관리형 실시간 연결에서 `get_sensor_full_status {device_key, job_id?}`로 재검사 지원·실행 제한과 작업을 조회한다. 작업 ID를 지정하면 해당 호출자가 소유한 결과를 반환한다. 장치 키만 지정하면 복구가 필요한 관리형 GUI·MCP 작업의 `recovery.job_id`와 `recovery.ready`도 조회할 수 있다. 상태 조회에는 승인이나 시리얼 송신이 없다.

사용자가 명시적으로 요청하면 `start_sensor_full_check {device_key}`가 해당 장치의 FULL 한 건에 대한 운영자 승인을 연다. 단절 후에는 상태를 먼저 확인한다. 사용자가 같은 MCU의 전원 재인가를 확인하고 새 연결을 연 뒤 `recovery.ready`가 true인지 확인한다. `recovery.job_id`를 사용해 `recover_sensor_full_check {device_key, job_id, power_cycle_confirmed: true}`를 요청하고 일회성 복구를 승인한다. 복구가 끝난 뒤 검사하려면 별도의 새 시작 요청이 필요하다.

Core는 승인할 때의 물리 장치와 연결을 실행 때 다시 확인한다. 승인 거절·만료·대상 변경으로 거절된 시작은 FULL을 송신하지 않는다. GUI와 MCP는 같은 실행 제한을 적용하고 각자 시작한 검사의 상세 결과를 제공한다. 어느 경로에서 시작했든 GUI의 전원 재인가 확인이나 관리형 MCP에서 복구할 수 있다. 다른 경로에서 시작한 검사를 복구하면 응답에는 작업 ID와 복구 완료 여부가 담긴다. [코어 진단 계약](코어-인터페이스.md#46-motion-full-요청-s15p31c105-343344346)

## 검증

- `python3 -m unittest discover -s pc/core/tests -t pc`는 Unix 역할·직접 호출 차단, 승인 거절·만료·중복·대상 변경, 외부 WebSocket과 시나리오 회귀를 확인한다.
- `npm run check --prefix dashboard/tactile-gui`는 센서 매핑과 저장 확인, 재생과 CSV 계약, Electron IPC·설정·기존 루프백 회귀를 확인한다.
- `node --test dashboard/tactile-gui/mcp/desktop.integration.mjs`는 격리된 모의 백엔드와 stdio를 연결해 같은 소켓에서의 Core 조회·GUI 중계, 확인 거절과 수락에 따른 실행 여부, 데모·실물 목록 분리를 확인한다.
- 운영 인수에서는 앱을 다시 열어 수동 센서 그룹과 부착 상태를 확인하고, 차트와 3D의 현재 센서 값을 확인한다. 전체 기록을 재생·이동한 뒤 CSV로 내보내고 다시 열어 센서 데이터·시간을 비교한다. ROS는 실행 중인 테스트 드라이버의 실제 관측과 연결 해제 상태를 확인한다.
- 저장본 파일 관리와 자동 보정은 별도 기능·권한 검토 대상으로 둔다.

## 2026-11-13 시나리오 등록·실물 템플릿

ROS 고급 설정의 그리퍼 최소·최대 위치와 최소·최대 힘 제한 입력은 기존 `get_ros_settings`·`save_ros_settings`의 `config.gripper_control.{min_position,max_position,min_force,max_force}`와 같은 필드다. 저장은 연결 해제와 운전 권한을 요구하고 목표를 발행하지 않는다. 관리형 MCP의 ROS 관리 기능이 활성화되어야 하며 저장은 기존 일회 승인 경로를 따른다. 시나리오에 최소 위치 200을 넣어도 장치 범위가 자동으로 바뀌지는 않는다.

`list_saved_scenarios`는 등록 목록, `inspect_scenario_file`은 UTF-8 파일의 관리형 설정과 지원 템플릿, `save_scenario`는 저장된 항목을 반환한다. 기존 Hold·Pick-place에서 `scenario_id`, `expected_revision`, `args`를 보내 `grasp_position`(장치 단위 정수)과 `initial_force`(% 정수)를 부분 수정할 수 있다. `delete_scenario`에 등록 ID와 현재 revision을 보내면 목록에서 해당 항목이 삭제된다. GUI와 같은 `scenario/library` API, 편집 권한, 센서 범위와 revision 검사를 사용한다. 저장과 삭제는 앱 사용자 데이터에 적용되며, 이미 시작한 실행은 시작 당시 사본을 사용한다.

Hold의 선택 인자 `pick_joints`·`lift_joints`는 a~f 관절각(deg) 6개를 쉼표로 구분한 문자열이다. 두 인자를 함께 지정하면 선택 인자 `lift_waypoints`로 같은 형식의 중간 자세 1~12개를 세미콜론으로 구분해 전달할 수 있다. `inspect_scenario_file`·`save_scenario`의 파일 내용에 포함하면 검사·저장되며 `list_saved_scenarios`의 `args`로 조회한다. 설치된 `hold-arm-v1`을 직접 시작할 때는 기존 `start_scenario`의 `args`로 전달할 수 있다. 저장된 항목은 등록된 사본으로 시작하며 새 예제 파일의 관절값과 중간점은 파일을 등록할 때 적용된다.

중간점이 있으면 LIFT의 `pose:lift`가 순서대로, `release_after_hold=True`의 `pose:lower_to_pick`이 역순으로 이동한다. 각 경로는 시나리오 이벤트에서 한 번의 이동으로 보이며, 각 점을 관측한 뒤 다음 점으로 진행한다. 중간점을 생략한 시간제 하강은 `pose:pick`을 사용한다. 하강 도착과 반환을 관측한 뒤에만 그리퍼를 개방한다. 장비 승인 조건은 기존과 같다. 실린더 예제

`start_scenario`는 저장된 항목 또는 설치된 Hold/Pick-place 템플릿과 역할별 장비를 사용한다. 현재 자세 시작은 설치된 템플릿의 `args.start_from_current=True`로 요청한다. 이 경우 홈 옵션을 생략하고, 팔 정지 관측과 같은 실행의 `OPEN_BEFORE_PICK` 개방 도착을 확인한 뒤 지정된 첫 목표로 이동한다. 저장 항목은 파일 내용의 인자를 사용하며 `list_saved_scenarios`에서 적용값을 확인한다. 실물 시작은 기존 관리형 MCP 승인 경로와 백엔드의 장비·연결·센서 준비 검사를 거친다. 승인 실패·취소 시 실행하지 않으며 앱을 열거나 목록을 읽는 도구는 장비 연결·발행을 시작하지 않는다. 이번 검증은 모의 프로세스와 가짜 ROS를 사용한다.

그리퍼 보정 그래프는 기존 대시보드 API를 사용한다. `update_dashboard_layout {tabId, edit: {action: "set_gripper_graph", visible: true, deviceKey: "gripper0"}}`는 기구 탭의 첫 행 다음에 요청 목표 그래프를 표시하며 전체화면도 같은 설정을 사용한다. `deviceKey: null`은 이름이 일치하거나 유일한 그리퍼를 자동 선택한다. `get_dashboard_layout.gripperGraph`는 표시 여부·선택 대상·장치 키와 현재 Core의 수신 이력(`series`)을 반환한다. 새 보정이 시작돼도 같은 Core의 목표 이력을 이어간다. `source: "command_target"`, `unit: "device_units"`이며 실제 관측·도착과 구분한다. `seriesFresh`는 현재 연결에서 대상의 상태를 수신했을 때 참이다. 일시 단절 중에는 마지막 목표와 이력을 반환하며 현재 관측, 힘과 오류를 비우고 활성 여부를 거짓으로 표시한다. 기록 재생에서는 기록 경과 시각인 `atUs`, 그 위치까지의 기록된 목표 구간인 `segments`, 그 시점의 보정 상태인 `series`를 반환한다. `seriesFresh`는 해당 기록 시점에 표시할 대상 상태가 있으면 참이다. 기록 위치에 대상 상태가 없거나 새 Core에서 상태를 받기 전이면 `series=null`이다. 표시만 바꾸므로 일회성 장비 승인을 추가하지 않는다.
