# GUI 화면 QA 계획

| 항목 | 내용 |
| --- | --- |
| 상태 | 초안. [1차](results/2026-11-11-GUI-디자인-QA-계획-검토.md)·[2차 검토](results/2026-11-12-GUI-디자인-QA-계획-2차-검토.md) 반영. P−1 재실사(2026-11-12) 반영. 정적 검사(1단계)는 일부 구현(2장), 순회 스크립트·체크리스트는 아직 없음. 첫 실행 결과는 [P5 화면 QA](results/2026-11-13-GUI-P5-화면-QA.md)(2026-11-13, E1 변형 DOM 자동 판정만, 스크린샷·3·4단계는 미실행). 커밋 전 |
| 대상 | `dashboard/tactile-gui` 앱의 모든 창(렌더러·메인 프로세스·OS 대화상자)·대화상자·화면·상태, 개발 앱과 배포본 |
| 기준 | S15P31C105-216 병합본 `100293f`(최신 develop + 216). 화면 목록·`panelId`·MCP 명령은 2026-11-12 P−1에서 이 커밋으로 다시 뽑았다(처음 목록은 216 `d8238b1`) |
| 적용 조건 | 화면 구성·대화상자·아이콘·테마를 바꾼 MR 전(빠른 묶음), 배포본을 만들기 전(전체 묶음) |
| 함께 쓰는 문서 | [GUI 디자인 시스템 통일 계획](../plans/GUI-디자인-시스템-통일-계획.md), 판정 기준 값은 [GUI 디자인 시스템](../../dashboard/디자인-시스템.md) |

화면이 열리고 보이는지를 확인하는 계획이다. 화면 확인은 센서 수신·장비 구동·제어 성능 검증을 대신하지 않는다. 실물 조건은 [요구사항별 시험표](요구사항별-시험표.md)와 [장비 가드레일](../workflows/장비-작업-가드레일.md)을 따른다.

범위 밖으로 둔 것: MCP 응답으로만 나가는 문구(화면에 그려지지 않음), 렌더 지연·프레임 저하, 실물 센서·그리퍼·로봇암 동작.

## 1. 단계

| 단계 | 방법 | 환경(3장) | 잡는 문제 |
| --- | --- | --- | --- |
| 0. 기준선 | develop 병합(`100293f`) → `npm run check` 통과 → 화면 목록·수치·줄 번호를 코드에서 다시 뽑음 | Node | 계획과 코드의 어긋남 |
| 1. 정적 검사 | vitest로 소스를 읽거나 정적 렌더(2장) | Node | 화면 목록 누락, 토큰 밖 값 증가, 토큰 대비 미달, 이름 없는 버튼, 이유 없는 비활성, 오류 원문 노출 |
| 2. 화면 순회 | 시나리오 파일을 따라 화면을 열고 자동 판정·스크린샷(6·7장) | E1, 가능하면 E3를 브라우저로 | 열리지 않는 화면, 잘림·겹침, 콘솔 오류, 아이콘 계층 섞임, 키보드 도달, 테마 깨짐 |
| 3. 실제 앱 흐름 | 사람이 따라 하는 체크리스트(9장) | E2~E5 | `window.desktop`·네이티브 창·3D·실제 코어·토큰이 필요한 화면 |
| 4. 배포본 확인 | 설치·실행·제거와 배포본 전용 화면(9장 끝) | E6·E7 | 패키징 경로·아이콘·CSP·배포본 전용 UI |

- 2단계는 새 의존성 없이 ego-browser로 시작한다. 3단계 자동화가 필요해지면 Playwright의 Electron 실행 기능을 그때 검토한다.
- `npm run dev`는 렌더러(`http://localhost:5173`)와 함께 Electron 창도 띄운다. 2단계는 브라우저 쪽만 쓴다.

## 2. 정적 검사(1단계)

화면을 띄우지 않고 잡을 수 있는 것은 여기서 잡는다. 새 의존성은 쓰지 않고 소스 파일을 글자로 읽거나 `renderToStaticMarkup`으로 그린다. 구현한 검사는 `dashboard/tactile-gui/src/renderer/src/guiQa.test.ts` 하나에 있고 `npx vitest run`으로 함께 돈다(디자인 계획 P0).

| 검사 | 내용 | 실패 조건 | 상태 |
| --- | --- | --- | --- |
| 화면 목록 대조 | `Open` 값, `<Dialog`·`<ConfirmDialog` 제목, `open_gui_panel` 패널 값, 메인의 `dialog.show*` 제목을 뽑아 시나리오 파일의 `covers`(또는 "제외 + 이유")와 비교. `panelId` 집합(4장 `panelId` 열, `trackNativeDialog`의 `native_` 포함)을 기준으로 쓴다 | 어느 쪽에도 없는 항목. 반대로 목록에만 남은 항목, 이유가 빈 제외 항목 | 구현(P0). 목록은 `dashboard/tactile-gui/qa/screens.ts` |
| 토큰 밖 값 | `styles.css`·TSX 인라인 스타일의 `:root` 밖 색, 토큰 아닌 모서리·글자 크기(`font` 줄임 포함)·z-index 개수 | 현재 개수보다 늘면 실패. 줄면 기준값을 낮추라고 실패. 디자인 계획 P2b에서 0으로 낮춤 | 구현(P0). 기준값은 `guiQa.test.ts`의 `BASELINE`: CSS 색 12·모서리 26·글자 크기 4·z-index 14·굵기 600 19, TSX 인라인 색 0 |
| 토큰 대비 | 라이트·다크 토큰 값을 읽어 "글자 토큰 × 놓이는 바탕 토큰"을 4.5:1, "경계·아이콘 고정색 × 바탕"을 3:1로 단언 | 표에 정한 조합 중 기준선 밖 미달. 기준선 안 조합이 기준을 넘으면 목록에서 빼라고 실패 | 구현(P0). 미달 42개를 `dashboard/tactile-gui/qa/known-issues.ts`의 `KNOWN_CONTRAST_FAILURES`에 둠. 반투명 토큰은 바탕에 겹쳐 잼 |
| 접근성 정적 렌더 | 대화상자·패널을 고정 props로 그려 글자·`aria-label`·`title`이 모두 없는 버튼, 이름 없는 입력, `disabled`인데 이유가 없는 버튼 | 0건 초과. 브라우저로 못 여는 상태(ROS 조합, 시나리오 실행 줄)도 props로 만듦 | 아직 없음 |
| 오류 원문 노출 | `setX(String(error))`, `${error.message}` 직접 표시 | 새로 생기면 실패 | 구현(P0). 기준값 8(`String(error)` 5, `error.message` 3) → 0(P4, 2026-11-13: `shared/ui/status.tsx` `errorText()`로 가공) |

## 3. 실행 환경과 상태 준비

### 3.1 환경

| ID | 환경 | 만드는 법 | 볼 수 있는 것 | 못 보는 것 |
| --- | --- | --- | --- | --- |
| E1 | 브라우저 + 내장 모의 코어 | `npm run dev`, `RENDERER_VITE_CORE_URL` 없이 브라우저로 5173 | 렌더러 화면 대부분, 빈 상태 | `window.desktop`(3D 모델·MY 기구 목록·파일 창·MCP), 읽기 실패·권한·시간 초과 |
| E2 | Electron + 내장 모의 코어 | 개발 앱 또는 Windows 배포본을 코어 주소 없이 실행 | 3D, MY 기구, MCP 명령, `show_mock_tip_sensor`(이 환경에서만) | 실제 코어 문구·거절 |
| E3 | 데모 코어 | `python -m core.launcher --demo --data-dir <새 임시 폴더>` + Electron에 `TACTILE_CORE_URL` | 시나리오 `hold-v1`·`hold-arm-v1` 등록·실행·확인 대기, 제품 `demo-tip@1` 설치 상태(S15) | 빈 상태(시작부터 보드 `demo` 연결됨) |
| E4 | 모의 포트 코어 | `python -m core.application --mock-ports <CSV…> --dev-open-grants observe,edit,policy,drive --data-dir <새 임시 폴더>` | 연결 중, 헤더 대기·프로필 미확인, raw 표시, 읽기 실패 의심, `invalid_lines` 증가, 포트 여러 개, Motion 형식 열기 실패, 연결 전 빈 상태 | `read_ok=false`(아래 미결) |
| E5 | 토큰 연결 | E3 코어에 `--tokens <저장소 밖 등록 파일>`, Electron에 `TACTILE_GUI_TOKEN` | 권한별 화면(observe만이면 「구동 권한 없음」·「권한 없음: edit 필요」), admin이면 S33 확인 대기 해제 | — |
| E6 | Windows 배포본 | `npm run pack` 결과, 릴리스 전에는 NSIS 설치본·휴대용 EXE | `resources/models` 경로, CSP, 창·작업 표시줄 아이콘, 휴대용 EXE의 MCP 안내 | Linux 전용 UI |
| E7 | Linux 배포본 | AppImage·deb(`localMode`) | 종료 선택창, MCP 권한 토글, 로컬 소켓 연결 | — |

- 코어 명령은 위로 고정한다. `python -m core.application --demo`(관리 없는 실행)는 S16 「등록된 시나리오 없음·런처 연결 안 됨」을 보는 별도 행으로만 쓴다.
- ROS 활성 상태(S20 연결됨, S33 ROS 시작 동의·해제, 자세 피드백 「수신 중」)는 Windows의 어느 환경에서도 열리지 않는다. Linux 환경을 따로 정할 때까지 "미검사"로 남긴다.
- 미결: `read_ok=false`(「읽기 실패」)는 `chN_status` 열이 있는 CSV가 필요한데 픽스처가 없다. 예시 파일을 픽스처로 추가할지 정한다. `no_data`는 실물 필요로 이번 QA 밖이다.

### 3.2 준비 수단

| 수단 | 내용 |
| --- | --- |
| QA 고정 모드(결정 필요) | 내장 모의 코어의 난수 장치 오류(20초 뒤, 이후 40~90초 간격)를 끄거나 켜고, 센서 값을 고정 프레임으로, 애니메이션을 멈춘다. 결정 전에는 스크린샷 비교를 하지 않는다(7.3) |
| 전용 사용자 데이터 | 개발 앱과 설치 앱이 같은 사용자 데이터 폴더를 쓰므로, 3단계는 Electron `--user-data-dir <QA 폴더>`로 띄운다. 삭제·덮어쓰기 확인은 시험용 항목에만 한다 |
| 코어 데이터 폴더 | E3·E4는 실행마다 새 임시 `--data-dir`. 기록·확인 대기 행 뒤에는 코어를 다시 띄운다. 저장 구성 복원은 같은 폴더로 다시 띄우는 별도 행 |
| MY 기구 시드 | 앱을 끈 뒤 `dashboard/tactile-gui/examples/my-mechanisms/roboworld`를 QA 사용자 데이터의 `my-mechanisms/roboworld`로 복사. 목록에 `roboworld`가 보여야 진행. 시드가 안 보이면 빈 상태 통과가 아니라 준비 실패로 기록 |
| 기록 시드 | E1: 같은 페이지 수명 안에서 "보드 연결 + 센서 1개 → 기록 시작 → 몇 초 뒤 종료"를 먼저 하고 S18·S31·S28 묶음은 새로고침 없이 이어서. E3: 같은 세션에서 기록 1개를 만든 뒤 그 폴더의 `session.json`을 「기록 파일 열기」 대상으로 |
| 토큰 | 등록 파일은 저장소 밖에 두고 토큰 값을 문서·로그에 남기지 않는다(pc README의 호출자 인증 절) |

## 4. 화면 목록

여는 경로는 S15P31C105-216 병합본 `100293f` 코드 기준이다. 환경 열은 주로 판정하는 환경이다.

`panelId` 열은 화면이 열릴 때 `shared/ui/guiPanels.tsx`에 등록되는 ID다. MCP `get_gui_context.openPanels`와 2장 화면 목록 대조가 이 값을 쓴다. `<id>`가 붙은 것은 기구·센서·보기 ID가 들어가는 동적 ID, `native_`는 메인 프로세스의 OS 창이다. 등록이 없는 화면은 「—」이다.

병합본의 `panelId`는 39개다. 고정 ID 29개(`Dialog`·`ConfirmDialog`의 `panelId` 25개, `GuiPanel`·`useGuiPanel`의 `chart_target`·`mechanism_menu`·`exhibit`·`sensor_wizard`, `App.tsx`가 넘기는 `device_settings`·`mechanism_settings`), 동적 ID 5종, `native_` 5개(`main/index.ts`의 `trackNativeDialog`)다. 어느 S에도 없던 `firmware_upload`는 S46으로, `confirm_firmware_upload`는 S33에 넣었다.

### 4.1 틀과 리본

| ID | 화면 | panelId | 여는 경로·조건 | 환경 |
| --- | --- | --- | --- | --- |
| S01 | 첫 화면(빈 상태)과 두 번째 빈 안내 | — | 앱 시작. 탭 0개·등록 없음·마법사 열림이면 「기구 없이 센서를 추가할 수 있습니다」 | E1·E4 |
| S02~S04 | 리본 연결·차트·설정 | — | 주 메뉴. 접힌 리본에서 메뉴를 누르면 펼쳐짐. 연결 리본은 기구·센서·장치(장치 연결·펌웨어 업로드)·운영 그룹 | E1 |
| S29 | 헤더 백엔드 상태와 테마 | — | 백엔드 상태 문구: 모의 백엔드 / 상태 동기화 중 / 백엔드 연결 끊김 / 모의 입력 백엔드 / 재생 입력 백엔드(해당 없으면 빈 칸). 테마는 앱 설정 「화면 테마」에서만 바꾸며(상단 바 전환 버튼 없음) 다음 실행에도 유지 | E1·E3·E5 |
| S30 | 상단 알림 줄 | — | 작업 구성 저장 실패(`role=status`), 서비스 알림(`role=alert`, 닫기). 원인별 변형·동시 표시·긴 문구(최대 1000자) | E1·E3 |
| S31 | 재생 모드 | — | 기록을 불러오면 리본 숨김·주 메뉴 비활성·배너 「실시간으로 돌아가기」. 재생 중 사이드바 톱니·「기구에 배정」은 눌려도 반응 없음 | E1·E3 |
| S27 | 사이드바 | — | 기구·보드·센서·채널 행, 같은 센서 두 자리 표시, 현재 탭 외곽선, 상태 점, 접기, 너비 끌기·키보드 ←/→, 60px 넘게 끌면 접힘, 행 더블클릭으로 탭 다시 열기, 기구 아래 센서를 자기 보드(보드 행·그 아래 센서 행)에 끌어 놓아 기구에서 떼기(다른 보드·제품 센서는 무시) | E1 |

### 4.2 리본에서 여는 대화상자

| ID | 화면 | panelId | 여는 경로·조건 | 환경 |
| --- | --- | --- | --- | --- |
| S05~S07 | 기구 추가 메뉴·프리셋·MY 기구 | `mechanism_menu`·`mechanism_presets`·`my_mechanisms` | 연결 › 기구 추가, MCP `open_gui_panel`. MY 기구는 E1에서 빈 목록만, 내용은 시드 후 E2 | E1·E2 |
| S08 | 기구 설정 | `mechanism_settings` | 연결 › 기구 설정, 사이드바 기구 톱니, MCP `open_gui_panel('mechanism_settings')`. 장치 설정과 같은 대화상자, 연결됨/끊김 분기·상태 칩, 배정 센서 칩 × 떼기(센서는 보드에 남음, 제품 센서는 × 없음), 기구 삭제 확인 뒤 창 닫힘 | E1 |
| S09 | 센서 추가 패널(비모달, 끌 수 없음)과 빈 상태 | `sensor_wizard` | 연결 › 센서 추가, MCP `open_gui_panel('sensor_wizard')`. 보드·수신이 없으면 장치 연결로 이어지는 빈 상태. 다른 대화상자와 겹침 | E1 |
| S10 | 센서 설정 | `sensor_settings` | 연결 › 센서 설정, 사이드바 센서 톱니, 센서 탭 「기구에 배정」, MCP `open_gui_panel('sensor_settings')`. 제품 센서면 S15. MY 기구 자리 센서 변형, 저장↔다음 | E1 |
| S11 | 장치 연결 | `devices` | 연결 › 장치 연결, 마법사 빈 상태, 프리셋 추가 직후(기구 탭만), S46 결과의 센서 보기(연결 안 된 보드), MCP `open_gui_panel('devices')`. 보드 탭의 「센서 통신」 입력 형식 3종(기본 「Motion · START / HEADER 초기화」, 「일반 CSV · 수신 전용」, 「CSV v2 · 수신 전용」). 연결 중이거나 S46에서 왔으면 형식 선택이 잠김. 연결 중·실패·거절·시간 초과 | E1·E3·E4 |
| S46 | 펌웨어 업로드와 결과 | `firmware_upload` | 연결 › 장치 › 펌웨어 업로드. 보드 찾는 중·후보 없음(E1 모의 코어는 「설치 가능한 펌웨어가 없습니다.」)·업로드 요청 중·결과·센서 보기. 업로드 확인 창은 S33. 실제 업로드는 [장비 가드레일](../workflows/장비-작업-가드레일.md) 대상이라 화면 QA는 확인 창에서 취소까지만 한다 | E1·E3 |
| S12 | 장치 설정과 이름 바꾸기·「고급 · 진단」 | `device_settings` | 사이드바 보드 톱니(키보드로는 못 엶), 장치 연결 포트 행 톱니(‹ 뒤로), MCP `open_gui_panel('device_settings')`. 제거 진행·결과 문구 | E1 |
| S13 | 채널 설정 빌드 | `channel_build` | 장치 설정(보드) › 고급 · 진단 › 「채널 설정 빌드」, 닫으면 장치 설정으로. 클립보드 복사·다운로드 | E1 |
| S16 | 운전·시나리오 | `operations` | 연결 › 운영 › 시나리오, MCP `open_gui_panel('operations')`(재생 중에도 열림). 기본 오른쪽 사이드 패널의 폭 조절·창/패널 전환(`update_operations_panel`)·편집 초안 유지와 복구 상태 표시도 확인한다. 패널 닫기는 운전을 중지하지 않는다. E1은 거절 문구만, 내용은 E3 | E1·E3·E5 |
| S17 | 차트 형태 5가지 | — | 차트 › 형태. 대시보드 보기·센서 있을 때만 활성. 결과는 화면 아래 새 줄에 생겨 스크롤 필요 | E1 |
| S32 | 차트 대상 메뉴 | `chart_target` | 커스텀 탭에서 차트 형태를 누를 때 | E1 |
| S18 | 기록 목록과 빈 상태 | `recordings` | 차트 › 기록 목록, MCP `open_gui_panel('recordings')`(재생 중에도 열림). 불러오는 중·기록 중 행·오류. 「기록 폴더 불러오기…」는 E1에서 반응 없음 | E1·E3 |
| S19 | 앱 설정(일반·기록 저장) | `app_settings` | 설정 › 앱 설정. 일반 탭에 화면 테마·데드밴드. 실제 경로·폴더 열기·실패 문구는 E2·E3 | E1·E3 |
| S20 | ROS 2 설정과 시작 동의·해제 확인 | `ros_settings`·`confirm_ros_start` | 설정 › ROS 2 설정, 장치 연결·기구 설정의 「ROS 2 상태 연결」(‹ 뒤로), MCP `open_gui_panel('ros_settings')`. 시작·관절값은 접힘 안. 활성 상태는 미검사(3.1) | E1·E2 |
| S21 | MCP 연결 | `mcp_settings`·`mcp_status` | 설정 › MCP 연결, MCP `open_gui_panel('mcp_settings')`. 시작·중지·포트 변경·복사·코드 미리보기·시작 실패(포트 사용 중). 켜져 있거나 시작 중·실패일 때 상단 바 MCP 칩(꺼지면 숨김), 누르면 상태 팝오버(`mcp_status`): 상태·주소·마지막 요청·오류, 서버 중지/시작, 설정 열기, Esc·바깥 클릭으로 닫힘. E1은 기능 제한 | E1·E2·E6·E7 |

### 4.3 리본 밖에서 여는 화면

| ID | 화면 | panelId | 여는 경로·조건 | 환경 |
| --- | --- | --- | --- | --- |
| S14 | 센서 부착(기구 › 링크 › 면 › 위치 4단계) | `sensor_placement` | 사이드바에서 기구 행으로 끌어 놓기, 3D 끌어 놓기, 면 메뉴, 마법사, 센서 설정, MCP `open_sensor_placement`. 진입마다 시작 단계가 다름. 재생 중 차단, 제품 센서면 S15 | E2 |
| S15 | 제품 프로필·설치 | `profiles` | 제품 센서 배정, MCP `open_gui_panel('profiles')`(보드 미선택). 리본 진입 없음. 표·파일 입력 | E3 |
| S22 | MY 기구 장착 미리보기·저장된 미리보기·편집 | `my_mechanism_draft`·`saved_my_mechanism_preview` | MCP `prepare_my_mechanism`·`edit_saved_my_mechanism`(둘 다 `my_mechanism_draft`)·`show_saved_my_mechanism`. 렌더링 실패 문구 | E2 |
| S33 | 확인 창 | `confirm_device_disconnect`·`confirm_remove_collector`·`confirm_delete_my_mechanism`·`confirm_overwrite_my_mechanism`·`confirm_ros_start`·`confirm_ros_disconnect`·`confirm_recover_scenario`·`confirm_equipment_recovery`·`confirm_firmware_upload`·`confirm_delete_mechanism`·`confirm_remove_sensor`·`confirm_motion_full_recovery` | 연결 끊기·보드 제거(센서 없음 / 함께 삭제될 센서 / 기구에 부착된 센서 문구, 제품 프로필 보드는 버튼 비활성)·MY 기구 삭제·덮어쓰기·ROS 드라이버 시작 동의·ROS 연결 해제·모의 실행 확인 대기 해제(E5 admin)·암·그리퍼 복구 확인(실행하지 않고 취소)·펌웨어 업로드 확인(S46, 취소만)·기구 삭제(기구 설정)·센서 삭제와 자리 센서 연결 끊기(센서 설정)·수집 보드 전체 재검사의 전원 재인가 확인 | E1·E2·E5 |
| S34 | 대화상자 안 빈 상태 | — | 등록된 기구·장치 없음, 포트 찾는 중·없음, 프리셋 검색 결과 없음, MY 기구 로딩·없음·삭제 실패, 저장된 기록 없음, 펌웨어 업로드 보드 없음 | E1·E2·E4 |
| S35 | `Hint` 설명 | — | 센서 설정·마법사의 ⓘ(네이티브 `title`이라 7.2의 title 목록으로 판정) | E1 |
| S41 | 메인 프로세스 종료 창 | `native_quit` | 창 닫기 → 「수집 작업을 어떻게 할까요?」(수집 계속/작업 종료/취소), 「작업 종료 확인 실패」, 「작업 정리 확인 필요」, 「앱 종료 실패」 | E7 |
| S42 | 파일 창 | `native_export_my_mechanism`·`native_save_recording`·`native_load_recording`·`native_ros_workspace` | MY 기구 내보내기(2곳), 기록 저장, 기록 파일 열기, 기록 폴더 불러오기, MCP `export_recording_csv`·`import_recording_csv`, ROS 작업공간 선택, 제품 프로필 파일 입력(브라우저 파일 입력이라 등록 없음), OS 파일 관리자 열기. 잘못된 대상(기록 폴더 아님·256MB 초과)·취소 | E2·E3 |
| S43 | 다중 실행 | — | 앱을 두 번 실행. 두 번째 창의 S21이 「시작 실패 · 다른 프로그램이 이미 사용 중인 포트입니다」 | E2·E6 |

### 4.4 본문

| ID | 화면 | panelId | 여는 경로·조건 | 환경 |
| --- | --- | --- | --- | --- |
| S23 | 대시보드 탭 줄 | — | 탭 추가·끌기(넓은 탭 포함 양 끝)·닫기·모든 탭 닫기, 탭 0개, 탭 많음. 보드·센서·커스텀 탭 머리줄. MCP `create_dashboard_tab`·`show_gui_tab`·`close_gui_tab` | E1 |
| S36 | 기구 탭 머리 | — | 상태·오류 배지(장치 오류 200자), 리셋, E-STOP(늘 비활성), 기본 배치(자동 배치면 비활성) | E1·E3 |
| S37 | 기구 탭 보기 전환 | — | 대시보드 / 기구, MCP `show_workspace_mechanism` | E1 |
| S44 | 대시보드 3D 칸 | — | 기구 탭 대시보드 보기의 `.mechanism-pane` | E2 |
| S24 | 센서 패널 | `chart-targets:<id>`(대상 ☰: 그래프 목록 편집·표시할 채널 고르기) | 5형태별 데이터 상태(값 없음·읽기 실패·raw·수신 끊김·채널 구성), 패널 머리 문법(값 종류·대상 ☰·따로/한번에 보기, 채널 1개면 비활성), 형태별 한번에 보기(방향 격자 Σ 합성, 히트맵·막대·수치 평균 \|v\|·최대 채널·부분 수신), 그래프 하위 상태(종류 선택, 따로=채널별 선·한번에=묶음/MCU 평균선, 범례, 호버 값, 목록 최대 8개, 비수신 안내 문구), 목록 편집, 분할, 빈 칸 [+] 선택기, 좁은 패널의 도구 줄 넘김(휠·가장자리 화살표). MCP `update_dashboard_layout` | E1·E4 |
| S45 | 끌어 놓기 중 표시 | — | 탭 끌기, 패널 머리 끌기(놓을 자리 5방향·끝 줄), 센서를 기구·빈 칸으로, 거부되는 조합 | E2(9장, 수동) |
| S25 | 기구 3D 보기 | `mechanism-controls:<id>`(조작 패널) | 로딩·실패·모델 없음, 뷰 큐브(다크 포함), 조작 패널(기종별 구성), 장착·URDF 저장 패널과 결과 문구 8종, 피드백 표시와 뷰 큐브 겹침 | E2 |
| S38 | 3D 면 메뉴 | `mechanism-link-menu:<id>` | 모델 면 클릭, Esc로 닫힘, MY 기구 센서 자리(흐림 표시·자리 메뉴) | E2 |
| S39 | 센서 핀·센서 창 | `sensor-monitor:<보기 ID>:<센서 ID>` | 3D 핀 클릭, MCP `show_sensor_monitor_3d`. 창 끌기·크기, 여러 개 동시·자리 피하기·기억된 위치, 여러 채널이면 채널 그리드 / 1×1 | E2 |
| S40 | 대시보드 조작창 | `dashboard-controls:<id>` | 대시보드 보기의 「조작창」(3D 모델 있는 기구), MCP `show_dashboard_mini_mechanism` | E2 |
| S26 | 전시 보기와 오류 배지·리셋 | `exhibit` | 헤더 「전체 화면」(3D 모델 있는 기구), MCP `open_gui_panel('exhibit')`. 전체 화면 크기, 나가는 경로 3가지, 고정 패널의 끌기 표시 | E2 |
| S28 | 하단 기록 바 | — | 대시보드·기구 탭에서만. 실시간·기록 중·재생·일시정지·타임라인·저장 중·저장 실패·불러오는 중, 저장·불러오기 결과 문구(`.log-note`, 바 위에 뜸) | E1·E3 |

### 4.5 MCP가 여는 화면

병합본의 GUI MCP 명령은 `shared/mcpGui.mts`의 `guiMcpSchemas` 기준 60개다. 그중 조회만 하는 9개(`get_gui_context`·`get_dashboard_layout`·`list_mechanism_presets`·`get_mechanism_model`·`get_my_mechanism_draft`·`get_saved_my_mechanism`·`get_live_chart_series`·`get_gui_sensor_snapshot`·`get_display_deadband`)는 화면을 바꾸지 않는다. 나머지 51개를 아래 표에 묶었다. 명령을 보내는 방법은 MCP 연결 설정을 MCP 클라이언트에 복사하는 것이다. 연결 방식이 unix면 확인 폼을 띄우는 클라이언트로 실행한다.

공통 전제: `overlay`가 아닌 창(`view`·`dialog`·`confirmation`·`native`)이 열려 있으면 대부분 `GUI_BUSY`로 거절한다. 재생 중에는 `recordings`·`operations` 열기와 탭·대시보드 명령 일부만 받는다.

| 명령 | 여는 화면·바뀌는 곳 | 전제 |
| --- | --- | --- |
| `open_gui_panel`(대상 14개) | `my_mechanisms`(S07)·`mechanism_presets`(S06)·`devices`(S11)·`profiles`(S15)·`recordings`(S18)·`operations`(S16)·`ros_settings`(S20)·`mcp_settings`(S21)·`device_settings`(S12)·`mechanism_settings`(S08)·`sensor_settings`(S10)·`sensor_wizard`(S09)·`exhibit`(S26)·`mechanism_menu`(S05) | 이미 열려 있으면 `already_open`. MY 기구 미리보기가 떠 있거나 다른 창이 막으면 거절. `exhibit`는 3D 모델 있는 기구 선택 |
| `close_gui_panel` · `close_gui_tab` | 위 `panelId`(또는 `top`·`all`)·탭을 닫음. 저장 안 한 편집·진행 중 작업·`native_` 창이면 막힘 | 열린 창·탭 |
| `create_dashboard_tab` · `show_gui_tab` · `update_dashboard_layout` | 커스텀 탭(S23)·탭 전환·센서 패널 칸(S24) | 탭 |
| `show_dashboard_mini_mechanism` · `update_floating_widget` | 대시보드 조작창(S40) 열기, 센서 창(S39)의 위치·크기·채널 그리드 | 3D 모델 기구, 열린 떠 있는 창 |
| `show_sensor_view` · `show_collector_dashboard` · `show_sensor_monitor_3d` | 센서 탭·보드 탭·3D 센서 창(S39) | 센서·보드 있음 |
| `create_sensor_group` · `update_sensor_group` · `assign_sensor_group` · `attach_sensor_group` · `unassign_sensor_group` · `remove_sensor_group` · `open_sensor_placement` | 사이드바(S27)·센서 부착(S14)·기구 설정 배정 센서(S08) | 연결된 보드, 직접 만든 센서 |
| `rename_sensor_board` · `remove_sensor_board` · `set_display_deadband` | 사이드바 보드 이름·보드 제거·차트 데드밴드(S19 값) | 보드 |
| `open_recording_at` · `open_recording` · `play_recording` · `pause_recording` · `seek_recording` · `return_to_live` | 재생 모드(S31)·기록 바(S28) | 기록 있음 |
| `export_recording_csv` · `import_recording_csv` | 파일 창(S42 `native_save_recording`·`native_load_recording`) | E2, 기록 있음 |
| `add_preset_mechanism` · `show_workspace_mechanism` · `rename_workspace_mechanism` · `remove_workspace_mechanism` · `set_workspace_mechanism_orientation` · `assign_mechanism_feedback` | 기구 탭·보기 전환(S37)·3D 보기 방향과 피드백 표시(S25) | 기구 |
| `attach_workspace_mechanism` · `update_workspace_mount` · `detach_workspace_mechanism` · `fill_my_mechanism_sensor_slot` | 3D 장착(S25)·MY 기구 센서 자리(S38) | 3D 모델 기구, MY 기구 시드 |
| `prepare_my_mechanism` · `edit_saved_my_mechanism` · `show_saved_my_mechanism` · `update_my_mechanism_draft` · `cancel_my_mechanism_draft` | S22 대화상자와 바깥에서 바뀌는 값 | E2, MY 기구 시드 |
| `save_my_mechanism` · `replace_saved_my_mechanism` · `save_workspace_mechanism` · `compose_save_my_mechanism` · `edit_save_my_mechanism` · `open_saved_my_mechanism_in_workspace` | MY 기구 저장과 작업 공간 기구·탭 추가 | E2, MY 기구 시드 |
| `show_mock_tip_sensor` | 모의 보드 `mcp_mock_tip`과 「모의 손끝 N」 센서, 기구 탭 | E2에서만 |

## 5. 상태 조건

기본 조합을 한 번 돌리고, 변형은 표시한 화면에만 적용한다.

| 조건 | 값 | 적용 |
| --- | --- | --- |
| 테마 | 라이트(기본) / 다크 | 전체 |
| 창 크기 | 1560×940(기본) / 1100×700 / 640×600·420×480(최소 420×480, `minWidth`·`minHeight`) / 1920×1080 전체 화면 | 작은 창은 리본(그룹 접힘·펼침 창·◀ ▶)·사이드바·대시보드·대화상자·센서 추가·조작 패널·센서 부착·MCP 미리보기와 세로 스크롤(앱 최소 높이 600 아래), 전체 화면은 S26 |
| 배율·고대비 | 지원 범위 미정(디자인 계획 결정 항목). 지원하면 125·150%, Windows 고대비 | 정하면 9장에 한 줄씩 |
| 접힘 | 리본·사이드바 펼침·접힘, 대화상자 안 `<details>` 닫힘·펼침 | S02~S04, S27, `<details>`가 있는 대화상자 |
| 데이터 | 빈 상태 / 모의 기구·센서·보드 / 제품 센서 / 3D 모델 기구 / MY 기구(시드) / 기구 장착(2개 이상) / 보드 2개 이상 | 전체 |
| 센서 배정 | 미배정 / 기구 배정·링크 미지정 / 부착됨 | S10, S14, S27 |
| 탭·배치 | 대상 탭(기구·보드·센서) / 커스텀 탭 / 탭 0개, 배치 자동 / 사용자 편집 | S17, S23, S24, S28, S32, S36 |
| 센서 데이터 | 정상 / 읽기 실패 의심 / raw(배치 미확인) / 헤더 대기·프로필 미확인 / 수신 손실·오류 줄 증가 / 데드밴드 켬 / 값 0·포화·큰 자릿수 | S24, S27, S09 (E4) |
| 연결 | 연결됨 / 연결 중 / 끊김 / 오류 문구 / 백엔드 연결 끊김·미준비 | S11, S12, S46, S16, S19, S20, S24, S27, S28, S29 |
| 요청 결과 | 접수 대기 / 거절 / 시간 초과 / 결과 미확인 | 요청을 보내는 화면 전부 |
| 연결 신원 | 무토큰 / 토큰 observe만 / 토큰 admin 포함 / Linux 데스크톱 소켓 | S16, S20, S33 (E5·E7) |
| 기록 | 실시간 / 기록 중 / 재생 중 / 기록 오류 / 불러오는 중 | S14, S15, S18, S27, S28, S31, S26, S09 |
| 경계값 | 이름 24자(한글), 그래프 선 8개, 한 줄 5회 이상 분할, 줄 높이 160·900px, 사이드바 180·480px, 8×8 배열, 비연속 채널, 장치 오류 200자, 알림 1000자 | 잘림 판정 대상 화면 |
| 상호작용 상태 | 기본 / hover / focus-visible / 눌림 / 비활성 | 컴포넌트 묶음별 대표 화면(6장 캡처) |
| 실행 환경 | E1~E7(3.1) | 단계 구분 |

모의 코어로 만들 수 없는 값(센서 25개 이상, 기록 11개 이상)은 상태 주입이나 3단계로 보낸다.

## 6. 화면 순회 스크립트(2단계)

- 위치: 실행 코드는 `dashboard/tactile-gui/qa/`에 둔다. 이 문서는 기준만 관리한다.
- 시나리오 파일: 화면마다 `id`, `covers`(대조할 코드 항목), 환경, 준비 상태, 동작 순서, 열린 것을 확인할 요소, 적용할 조건, 허용 목록(콘솔·말줄임)을 데이터로 적는다.
- 동작 종류: 클릭, 더블클릭, hover, 키 입력, 포인터 끌기(분할선·창 크기), 휠. HTML5 끌어 놓기는 브라우저 자동화로 시작되지 않으므로 S45는 9장 수동으로 둔다.
- 대기: 요소가 보일 때까지 최대 N초, 전환·애니메이션이 끝난 뒤 캡처, 실패 시 1회 재시도 후 기록. 결과가 화면 밖에 생기는 동작(S17)은 결과 요소로 스크롤한 뒤 판정.
- 캡처: 대화상자는 본문을 끝까지 스크롤하며 나눠 찍고, `<details>`는 펼친 상태로 한 번 더 찍는다. hover·focus·눌림은 강제 상태(CDP `CSS.forcePseudoState`)로 찍는다.
- 초기화: 시나리오마다 새로고침. 기록·재생 묶음은 3.2대로 이어서 실행.
- 실패 처리: 한 화면이 실패해도 다음으로 넘어가고 결과 표에 남긴다.
- 알려진 제약: Ego Lite 창이 최소화돼 있으면 스크린샷이 실패한다(2026-11-11 확인). 시작할 때 창 상태를 확인하고, 최소화돼 있으면 사용자에게 창을 띄워 달라고 하고 멈춘다.
- 결과 보관: 요약 표와 문제 화면만 `results/YYYY-MM-DD-GUI-화면-QA.md`에 남긴다. 전체 스크린샷은 저장소에 커밋하지 않고 위치만 적는다.

## 7. 판정 항목

### 7.1 자동 판정

| 항목 | 기준 |
| --- | --- |
| 열림 | 동작 뒤 예상 제목이나 요소가 보임 |
| 무반응 | 누를 수 있는 버튼을 눌렀는데 DOM·상태 변화가 없음(의도한 무반응은 시나리오에 표시) |
| 콘솔 | 허용 목록(`mechanism model:`·`mounted mechanism:` 등 `window.desktop` 없음에서 오는 것) 밖의 새 오류 0건. 허용 오류가 나온 화면은 "3D 미판정"으로 표시 |
| 잘림·넘침 | (1) 보이는 요소가 가장 가까운 `overflow` 조상이나 뷰포트 밖으로 나감, (2) 컨테이너(`.dialog-body`·`.ribbon`·`.topbar`·`.main` 등)의 가로·세로 넘침, (3) 말줄임 클래스는 허용 목록으로 빼되 전체 문구를 볼 방법(`title` 등)이 있는지 확인 |
| 겹침 | 떠 있는 요소끼리 가림(예: 3D 피드백 표시와 뷰 큐브) |
| 접근성 이름 | 이름 없는 버튼·입력 0건 |
| 키보드 도달 | 클릭·더블클릭·포인터 처리가 붙었는데 포커스할 수 없는 요소 목록, 화면별 Tab 순회 도달 수 |
| 포커스 | 대화상자 첫 포커스 위치, 포커스 가둠, 닫은 뒤 연 버튼으로 복귀, 겹친 확인 창 |
| ARIA 상태 | 같은 역할의 선택 표시가 `aria-pressed`·`aria-selected`·`aria-current` 중 하나로 일관되는지 |
| 아이콘 계층 | `svg[data-icon]`만 세어 자리의 기대 계층(선택자 표) ≠ `data-tier`, 같은 줄 계층 혼재, 그려진 크기 ≠ 계층 크기. `data-icon` 없는 svg·img는 "분류 밖"으로 따로 냄. `data-icon`이 생기기 전(디자인 계획 P3 첫 작업 전)에는 판정하지 않음 |
| 대비(보조) | 조상까지 알파 합성, `opacity` 누적, `disabled`·`aria-hidden` 제외, 큰 글자 3:1. 바탕에 그라데이션·이미지·canvas가 있으면 "판정 불가"로 분리. 정본은 2장 토큰 대비 |
| 오류 원문 | 보이는 글자와 `title`에서 `^(\w*Error): `·`Error invoking remote method`·영어 내부 문구 0건 |
| 위험 동작 | 삭제·제거·해제·적용 문구 버튼과 `.danger-outline`을 모아 "확인 창 있음 / 없음 / 되돌리기 가능" 표 |

### 7.2 사람 판정

- 정렬·간격·글자 크기가 같은 종류 화면끼리 맞는지
- 다크에서 글자·아이콘·뷰 큐브·썸네일·로고가 묻히지 않는지, 테마를 안 따르는 상자가 없는지
- 문구가 기능과 맞는지, 오류가 오류로 보이는지(색·위치), 비활성 이유가 있는지
- `title`로만 전하는 정보(비활성 이유·`Hint`·저장 결과)를 DOM에서 뽑아 문구를 읽는다(스크린샷에는 안 나옴)
- 색만으로 상태를 전하지 않는지(화면 계약 기준)
- 아이콘이 [디자인 시스템 계획](../plans/GUI-디자인-시스템-통일-계획.md#2-아이콘-체계)의 계층과 맞는지

### 7.3 전후 비교

모의 코어의 난수 오류와 값 변화 때문에 스크린샷 차이 비교는 QA 고정 모드(3.2) 결정 전에는 하지 않는다. 그동안은 계산된 스타일과 자동 판정 결과를 비교한다.

## 8. 운영

| 항목 | 기준 |
| --- | --- |
| 통과 | 막힘 0 + 알려진 실패 기준선에 없는 새 오류 0 |
| 기준선 | `dashboard/tactile-gui/qa/known-issues.ts`. 지금은 토큰 대비 미달 42개(`KNOWN_CONTRAST_FAILURES`)만 있다. 2단계 순회 결과는 같은 파일에 화면 ID·항목·서명·연결 Jira 또는 디자인 계획 단계로 더한다. 토큰 밖 값 기준값은 `guiQa.test.ts`의 `BASELINE`. 디자인 계획 P2a·P2b·P3가 끝날 때 줄인다 |
| 묶음 | 빠른 묶음(MR용, 기본 조합·E1) / 전체 묶음(배포 전, 모든 조건·E1~E7). 첫 실행에서 소요 시간을 재서 적는다 |
| 담당 | 실행·분류 담당과 결과 문서 작성자를 첫 실행 전에 정한다(미정) |
| 판정기 검증 | 이름 없는 버튼·잘린 글자·저대비 글자·계층 섞인 아이콘을 일부러 넣은 고정 HTML로 판정기가 잡는지 먼저 확인 |

문제 등급은 다음과 같다.

| 등급 | 뜻 | 처리 |
| --- | --- | --- |
| 막힘 | 화면이 안 열리거나 오류로 멈춤 | MR 전에 고침 |
| 오류 | 잘림·겹침·잘못된 문구·닫히지 않음·대비 미달·위험 동작에 확인 없음·무반응·오류 원문 노출 | 같은 작업에서 고치거나 Jira로 남김 |
| 다듬기 | 아이콘·간격 불일치 | 묶어서 정리 |

## 9. 실제 앱 체크리스트(3·4단계)

시작 전: 3.2의 전용 사용자 데이터·새 코어 데이터 폴더·시드를 준비한다.

| 흐름 | 환경 | 확인할 것 |
| --- | --- | --- |
| 데모 시작 상태 | E3 | 시작 시 보드 `demo` 연결·제품 설치 확인 → 해제 → `replay:demo.csv`로 다시 연결(이름 `demo` 고정) |
| 모의 포트 연결 | E4 | 연결 중, 헤더 대기, raw, 읽기 실패 의심, 포트 여러 개, Motion 형식 열기 실패, 연결 전 빈 상태 |
| 끊김·재연결 | E3 | 코어를 멈추면 헤더·보드 상태·S16·S19가 끊김, 다시 띄우면 재연결 |
| 시나리오 | E3·E5 | `hold-v1` 실행·정지, 확인 대기 → S36·S26 오류 배지·리셋, S30 서비스 알림, E5 admin으로 확인 대기 해제(S33) |
| 권한 | E5 | observe만인 토큰으로 대화상자마다 거절 문구 |
| 기록·재생 | E3 | 기록 시작·종료, 보드별 CSV 폴더 저장, 기록 파일 열기, 재생 모드 진입·복귀, MCP `open_recording_at` |
| 파일 창(S42) | E2·E3 | 창마다 여는 버튼·취소·잘못된 대상 문구, 저장 실패 문구에 IPC 접두어가 없는지 |
| 3D | E2 | S25·S38·S39·S40·S44·S26을 라이트·다크로, 센서 부착(S14) 4단계, 다크에서 센서 패치 테두리·모델 윤곽 |
| 끌어 놓기(S45) | E2 | 탭·패널·센서 끌기의 놓을 자리 표시와 거부 |
| MY 기구·MCP | E2 | 시드 후 S07 목록, S22 대화상자 3개, 4.5 표의 명령마다 한 건 |
| 다중 실행(S43) | E2 | 두 번째 창의 S21 상태 |
| Windows 배포본 | E6 | `npm run pack` 결과에서 창·작업 표시줄 아이콘, 3D 모델 3종, 글꼴, S21 어댑터 안내. 릴리스 전 NSIS 설치→실행→제거, 휴대용 EXE 실행 |
| Linux 배포본 | E7 | S41 종료 창 4종, MCP 권한 토글, 로컬 소켓 연결 |
| 배포 전 고지 | E6·E7 | `assets/makers/NOTICE`의 상표 사용 조건 확인 |

## 10. 남은 결정

- QA 고정 모드의 방식(모의 코어 옵션, URL 인자, 상태 주입)
- 시나리오 파일 형식(JSON 또는 JS 모듈)과 모의 기구·센서·보드·제품 센서 상태를 만드는 방법
- `read_ok=false`용 `chN_status` CSV 픽스처 추가 여부
- 배율·고대비 지원 범위
- Linux 환경(E7)과 ROS 활성 상태를 볼 장비
- 3단계 자동화 여부

[검증 기준과 결과](README.md)
