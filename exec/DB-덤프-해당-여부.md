# DB 덤프 해당 여부

**제출 항목은 해당 없음입니다.** 택로봇 v1.1.0은 별도 DBMS를 사용하지 않습니다. 따라서 DB 서버·계정·접속 URL·테이블 ERD·SQL 덤프가 없습니다. PC 코어는 사용자 데이터 디렉터리에서 설정을 JSON으로, 기록 이벤트를 JSONL로 관리합니다.

## 실제 저장 구조

| 위치 | 내용 |
| --- | --- |
| 코어 `--data-dir` | Linux 기본 `~/.local/share/tactile-app` 또는 `$XDG_DATA_HOME/tactile-app`. Windows 기본 `%LOCALAPPDATA%/tactile-app`. 모의 실행의 기본 폴더 이름은 `tactile-app-demo`입니다. |
| `<data-dir>/workspace.json` | 작업 공간 기구와 수동 센서 그룹 |
| `<data-dir>/profiles/*.json`, `installations.json` | 제품 프로필과 보드·제품 설치 매핑 |
| `<data-dir>/scenarios/library.json` | 등록한 시나리오의 이름, 파지 인자·보정 설정, 원본 파일명·해시. 현장 설정을 옮길 때 작업 공간과 함께 백업합니다. |
| `<data-dir>/ros.json` | 해당 PC의 ROS 환경·장치 연결 설정 |
| `<data-dir>/recordings/<recording_id>/session.json`, `events.jsonl` | 수동 기록과 시나리오 자동 기록의 세션 메타데이터와 정본 이벤트. 세션 단위로 두 파일을 함께 보관합니다. |
| Electron 사용자 데이터의 `my-mechanisms/`, `mcp-connection.json` | GUI에서 저장한 MY 기구와 해당 PC의 MCP 수신 설정 |

[코어 사용자 데이터와 기록](../pc/README.md#공용-앱-api와-기록) · [GUI 기록 및 MY 기구 안내](../dashboard/tactile-gui/README.md#화면-흐름)

## 백업과 복구

1. 하단 기록 바에서 기록을 종료하고 코어가 기록을 마무리할 때까지 기다립니다. Linux 관리형 앱을 닫을 때는 **작업 종료**를 선택합니다.
2. 보존할 설정과 종료된 기록의 폴더를 운영 PC의 승인된 백업 위치로 복사합니다. MY 기구는 필요에 따라 GUI 사용자 데이터에서도 복사합니다.
3. 복구 검토는 별도의 데이터 디렉터리에 사본을 둔 뒤 같은 릴리스의 코어를 `--data-dir`로 실행해 진행합니다. 기록만 확인하려면 GUI **차트 → 기록 목록 → 폴더 찾아보기…**에서 세션 폴더를 고릅니다. 새 장비의 포트·연결 매핑은 대상 PC에서 확인합니다.

하단 **저장**으로 만든 `session.json`과 `sensor_<장치 키>.csv`는 화면 재생·공유를 위한 센서 값입니다. 모든 연결 상태·명령·구성 이벤트를 복구하려면 정본 세션의 `session.json`과 `events.jsonl`이 필요합니다. 제출 자료에는 토큰 등록 파일·개인 설정·실물 원시 기록을 넣지 않습니다.
