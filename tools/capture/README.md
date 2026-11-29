# 시험 준비 세션 메타데이터

관련 작업: S15P31C105-50. 시험마다 식별자·시작/종료·입력 출처·장비·버전을 같은 구조로 저장하고 다시 읽는 도구다. 실제 입력 수집 전에 조건과 미확인 정보를 남긴다. 구현은 [메타데이터 라이브러리](session-metadata.mjs), 명령행 진입점은 [session-cli.mjs](session-cli.mjs)다.

**이 문서의 50번 범위는 시험 준비 기록이다.** 메타데이터 명령으로 세션을 만들거나 종료해도 센서·그리퍼·Python 코어를 실행하거나 제품 저장을 시작/종료하지 않는다. 별도 51번 [원본 바이트·청크 기록 도구](raw-stream.md)는 파일·비동기 바이트 스트림 저장과 읽기 검증을 구현한다. 실제 포트·제품 파서·제품 기록기는 아직 연결하지 않는다.

## 식별자와 시각의 경계

| 필드·개념 | 의미 |
| --- | --- |
| `test_session_id` | 이 도구가 만든 시험 준비 세션의 UUID v4. 제품 식별자와 별개 |
| `started_at`, `ended_at` | 시험 준비 기록의 시작/종료 벽시계 시각. ISO 8601과 UTC 오프셋 사용. 진행 중인 `ended_at`은 `null` |
| `core_session` | 확인한 제품 코어의 실행 `session`을 연결할 값. 미확인은 `null`; 도구가 대신 생성하지 않음 |
| 제품 `recording_id`·`recording_started_at` | 실제 기록기가 관리할 저장 구간·저장 준비 완료 시각. 이 시험 메타데이터의 필드가 아님 |

제품의 코어 실행·저장 구간·각 CSV 행의 실제 저장 시작 시각은 데이터 형식 5절을 따른다. 시험 준비의 `started_at`을 `recording_started_at`이나 메시지 `t_host_us`로 복사하지 않는다. 벽시계·장치 시각을 단순 차감해 수신·제어 지연을 계산하지 않으며, 성능 측정에는 별도로 합의한 단조 시계·측정 경계가 필요하다.

## 설정 예제와 필수 필드

작은 설정 예제는 [합성 1채널](../../tests/fixtures/capture/session-synthetic-1ch.json)과 [합성 4채널](../../tests/fixtures/capture/session-synthetic-4ch.json)이다. 고정 정상 CSV를 출처 문자열로 참조할 뿐, 해당 CSV를 읽거나 장비를 연결하지 않는다. 논리 입력 식별자·`csv` 프로필·채널 목록만 선언하고 OS·장비 정보·코드/펌웨어/설정 버전은 미확인 `null`을 유지한다.

설정은 아래 키를 모두 포함해야 한다. 확인하지 못한 값은 키를 생략하거나 빈 문자열·`undefined`를 쓰지 않고 **명시적 `null`**로 남긴다. 단, 객체·목록과 식별 필드는 아래 형식을 따라야 한다. 알 수 없는 키는 거부하므로 제품 필드나 원시 CSV 열을 추가하지 않는다.

| 설정 필드 | 형식·기준 |
| --- | --- |
| `core_session` | 확인한 코어 실행 식별자 문자열 또는 `null` |
| `provenance` | `kind,reference` 객체. `kind`는 `synthetic`(합성), `provided`(제공 자료), `physical`(실물) 중 하나. `reference`는 출처 문자열 또는 `null` |
| `equipment` | `host_os,devices` 객체. OS는 문자열 또는 `null`, 장치 목록은 최소 1개 |
| `equipment.devices[]` | `device_key,model,source,port,device_id,source_profile,channel_ids`를 모두 포함 |
| `device_key` | 목록 안에서 고유한 소문자·숫자 식별자. 단어 사이 `-`·`_` 허용 |
| `model,port,device_id,source_profile` | 각각 비어 있지 않은 문자열 또는 `null` |
| `source` | `sensor:<device_key>` 또는 `gripper:<device_key>`와 일치하는 문자열, 미확인은 `null` |
| `channel_ids` | 중복 없는 0 이상 안전한 정수의 비어 있지 않은 목록, 미확인은 `null` |
| `versions` | `code,firmware,configuration` 객체. 각 값은 확인한 버전 문자열 또는 `null` |
| `notes` | 시험 조건·한계·주의점을 적은 문자열 또는 `null` |

설정 파일에는 `test_session_id,started_at,ended_at,schemaVersion,scope`를 넣지 않는다. 생성기가 UUID·시작 시각과 `schemaVersion: 1`, `scope: test-session`, `ended_at: null`을 붙인다. 입력한 출처·버전·장비 값은 선언한 사실이며 도구가 Git·포트·펌웨어·참조 파일의 실제 상태를 자동 조회하거나 검증한 값이 아니다.

## CLI로 만들기·읽기·종료

Node.js 24 이상과 Node 내장 모듈만 사용한다. 저장소 루트에서 실행하며 앱 의존성 설치가 필요 없다. 출력 루트는 필수 인수다. 권장 위치 `dashboard/recordings/test-sessions/`는 기존 Git 제외 경로 아래다.

```bash
node tools/capture/session-cli.mjs create --config tests/fixtures/capture/session-synthetic-1ch.json --out dashboard/recordings/test-sessions
node tools/capture/session-cli.mjs create --config tests/fixtures/capture/session-synthetic-4ch.json --out dashboard/recordings/test-sessions
node tools/capture/session-cli.mjs --help
```

각 생성 결과의 `directory` 값을 확인한다. 다음 명령의 `생성된-세션-디렉터리` 부분을 그 경로에 맞춰 바꾼다.

```bash
node tools/capture/session-cli.mjs read --session "dashboard/recordings/test-sessions/생성된-세션-디렉터리"
node tools/capture/session-cli.mjs finish --session "dashboard/recordings/test-sessions/생성된-세션-디렉터리"
```

- `create`: 시작 시각·UUID를 붙여 새 세션 디렉터리와 `metadata.json`을 생성한다. 디렉터리 이름은 시작 시각을 UTC로 정리한 값과 UUID를 결합한다. 같은 설정이라도 별도 실행에는 새 시험 식별자를 만든다.
- `read`: 기존 파일의 UTF-8·JSON·필드·디렉터리와 식별자의 일치를 확인하고 같은 메타데이터를 반환한다.
- `finish`: 현재 벽시계 시각을 `ended_at`에 기록한다. 과거 실제 종료 시각을 명시해야 하면 `--ended-at`에 UTC 오프셋을 포함한 ISO 8601 값을 전달한다. 시작보다 이른 시각이나 이미 종료된 세션의 재종료는 거부한다.
- 성공 시 표준 출력 JSON은 `{scope,status,directory,metadata,unconfirmedFields}`이며 `status`는 `created`, `read`, `finished`다. 종료 코드는 `0`이다. 실패 시 표준 오류에 `{scope,status: error,error: {code,message}}`를 내보내고 종료 코드 `2`로 끝낸다.

실패 응답의 `error`에는 상황에 따라 `metadataSaved,directory,cleanupError`가 추가된다. 저장 여부와 잠금 정리 오류를 구분하며, 종료 코드만 보고 저장이 되돌려졌다고 판단하지 않는다.

`metadata.json`에는 메타데이터 본문만 저장한다. 응답의 `unconfirmedFields`는 `core_session`, `equipment.devices[0].port`, `versions.firmware`처럼 값이 `null`인 정확한 경로를 정렬해 보여 준다. 진행 중인 `ended_at: null`은 미확인 사실 목록에서 제외한다. 미확인이 있어도 구조가 유효하면 생성되며, 빈 목록도 실물 검증이나 출처의 진위를 보증하지 않는다.

## 저장 보호와 복구 경계

- 새 디렉터리를 배타적으로 생성하며 기존 세션을 덮어쓰지 않는다. 같은 출력 루트에서 같은 시험 UUID가 있으면 `session_exists`, 이미 종료된 세션을 다시 종료하면 `session_finished`로 거부한다.
- `finish`는 `.metadata.lock`을 배타적으로 만들어 동시 종료를 막는다. 잠금이 있으면 `session_busy`로 종료하고 기존 잠금을 보존한다. 자동으로 오래된 잠금을 지우지 않는다. 실행 중인 종료 처리가 없는지와 기존 `metadata.json`의 상태를 먼저 확인하고, 중단 뒤 남은 잠금인지 운영자가 수동 점검한다.
- 종료 시각 저장 뒤 잠금 정리만 실패하면 `session_finish_cleanup_failed`, `metadataSaved: true`, 해당 `directory`를 반환한다. 이는 저장 롤백이 아니므로 `read`로 `ended_at`을 확인한 뒤 잠금을 점검한다. 검증·쓰기 오류와 정리 오류가 함께 발생하면 최초 오류를 보존하고 `cleanupError`에 정리 실패를 덧붙인다.
- 파일은 같은 디렉터리의 임시 파일에 완성한 뒤 rename으로 교체한다. 교체 전 쓰기 실패에는 기존 메타데이터를 유지한다. 오류 뒤에는 저장 상태를 다시 읽어 확인하며, 전원 차단·프로세스 강제 종료에서 디스크의 영구 저장까지 보장하는 구현은 아니다.
- 읽기·종료 대상 세션 디렉터리와 `metadata.json`은 실제 디렉터리·일반 파일이어야 한다. 해당 대상이 심볼릭 링크면 거부한다. 파일 시스템 권한·용량·I/O 오류는 실패로 반환하며 기존 자료를 임의 정리하지 않는다.

## 라이브러리 API

모든 함수는 [session-metadata.mjs](session-metadata.mjs)에서 가져온다. 입력 객체를 변경하지 않고 검증된 메타데이터를 복제해 반환한다.

| API | 결과 |
| --- | --- |
| `createSessionMetadata(spec, options = {})` | 파일 쓰기 없이 메타데이터 생성. 시험용 `testSessionId,startedAt`을 options로 지정 가능 |
| `validateSessionMetadata(value)` | 저장 형식 검증과 독립된 복제본 반환 |
| `unconfirmedFields(value)` | 명시적 `null`인 정보 경로 목록 반환. 진행 중인 종료 시각 제외 |
| `createTestSession(outputRoot, spec, options = {})` | 새 디렉터리·파일 생성 후 `{directory,metadata,unconfirmedFields}` 반환 |
| `readTestSession(directory)` | 저장 파일을 검증해 같은 응답 구조 반환 |
| `finishTestSession(directory, options = {})` | 종료를 저장하고 같은 응답 구조 반환. `endedAt` 지정 가능 |

## 검증과 후속 범위

```bash
node --test tools/capture/session-metadata.test.mjs
node tools/verify-harness.mjs
```

회귀시험은 메타데이터·명시적 미확인·식별자/시각·파일 생성/읽기/종료·CLI와 저장 실패 경계를 확인한다. 이 시험 통과는 원본 수집·제품 저장·장비 성능을 검증한 결과가 아니다.

기준 [검증 계획](../../docs/validation/검증-계획.md)은 S15P31C105-15의 MR !55에서 검토 중인 변경과 다시 대조해야 한다. 50번의 시험 준비 형식을 제품 기록 계약이나 전체 검증 계획의 확정으로 간주하지 않는다.

S15P31C105-51의 원본 기록 도구는 이 시험 세션 아래에 독립 녹화 UUID·원본 바이트·수신 index·저장 경계를 연결한다. 제품 수신기는 실제 디코딩 전 바이트·시각 API를 제공받아 연결해야 한다. S15P31C105-52는 수집 중단·저장 실패 기록과 수집 통계 구현으로, 입력 중단·쓰기 실패·바이트/조각/공백 통계를 다룬다. 이 문서의 `finish`만으로 원본 writer 종료·버퍼 배출·완전 기록을 보고하지 않으며, 아래 50번 검증 이력은 그 당시 메타데이터 구현의 결과로 보존한다.

## 2026-10-25 로컬 검증 기록

- 환경: Ubuntu Linux·Node.js v24.22.1. 별도 worktree의 `feature/S15P31C105-50-test-session-metadata`, 기준 `origin/develop c5ce118`의 미커밋 구현을 확인했다.
- `node --test tools/capture/session-metadata.test.mjs`: **23개 통과·실패 0·건너뜀 0**. 구조·명시적 미확인·ID/시각·저장/조회/종료·CLI와 저장 실패·잠금 예외를 확인했다.
- 라이브러리·CLI·시험 파일의 구문 검사와 ESLint **3개 파일 통과**. 해시가 같은 기존 ESLint 설정·잠금 파일의 검사용 `node_modules`를 재사용했다. 초기 검사에서 드러난 `URL` 명시적 import와 `finally`의 오류 처리 보완 뒤 최종 검사를 통과했다.
- 추가한 1·4채널 설정 예제 2개로 임시 출력 루트에서 실제 CLI `create/read/finish`를 수행했다. 서로 다른 시험 ID·디렉터리, 입력 설정의 바이트 보존과 제품 코어 미호출을 확인했다. 실제 장비 연결·원본 수집 시험은 아니다.
- 문서 검사기 의존성은 오프라인 `npm ci`로 35개 패키지를 설치했다. 전체 `node tools/verify-harness.mjs`: **90문서·798상대 링크·오류 0**. 기존 문서의 길이 검토 알림 12건은 이 변경과 책임이 달라 유지했다.
- 독립 코드 검토에서 지적한 종료 정리 오류가 최초 오류를 가리는 문제를 수정했다. 저장 완료 뒤 정리만 실패한 상태와 최초 오류+정리 오류 보존을 위 23개 시험에 포함했다. 이 검토는 팀의 공식 비작성자 리뷰·승인을 대신하지 않는다.
- 변경 경로의 unstaged·cached 공백 검사와 신규 6개 파일의 no-index 공백 검사에서 오류 0을 확인했다. 기존 센서 CSV 고정 자료 16개 파일은 기준 HEAD와 바이트가 같다. 권장 출력 경로와 도구 의존성은 Git 제외 대상이며 실제 기록·원본·장비 상태는 이 변경에 포함하지 않았다.
