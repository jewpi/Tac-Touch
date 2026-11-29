# 센서 회귀시험 결과 출력

관련 작업: S15P31C105-54. 상태: **제품 연결 전 출력 도구 구현**. [53번 준비 도구](README.md)의 결과 JSON과 [순수 비교기](compare-sensor-frame.mjs)의 합성 예제를 터미널·파일로 출력한다. 제품 파서·수신 코어를 호출하거나 시험 판정을 다시 구현하지 않는다.

현재 53번 결과는 `prepared` 또는 `blocked`이며 제품 실행·통과·실패는 모두 0이다. 실제 제품의 통과·실패 결과 계약과 연결은 선행 구현 후 확인해야 한다. 아래 예제 통과는 보고 도구의 합성 검증이며 제품 회귀시험 통과가 아니다.

## 실행

Node.js 24 이상, 저장소 루트 기준이다. 새 외부 의존성은 없다. 입력 JSON의 상대 경로를 다시 열거나 제품을 실행하지 않고 제공된 메타데이터만 표시한다.

```bash
mkdir -p dashboard/recordings
node tools/regression/run-sensor-regression.mjs --prepare > dashboard/recordings/prepared.json
node tools/regression/report-sensor-regression.mjs --input dashboard/recordings/prepared.json --output dashboard/recordings/prepared.txt
node tools/regression/report-sensor-regression.mjs --input dashboard/recordings/prepared.json --format json --output dashboard/recordings/prepared-report.json
```

`run-sensor-regression.mjs`의 기존 JSON·옵션·종료 코드는 유지한다. 새 `report-sensor-regression.mjs`는 저장된 결과를 소비한다. `--output`을 지정하면 터미널과 파일에 동일한 내용을 쓴다. 상위 디렉터리를 먼저 만들고 새 파일 경로를 사용한다. 이미 있는 파일·심볼릭 링크는 덮어쓰지 않는다. 생성한 실행 결과는 Git 제외 위치인 `dashboard/recordings/`에 보관한다.

차단 결과도 같은 방법으로 확인한다. 첫 명령의 종료 코드 `2`는 현재 제품 API가 없어 실행하지 못했다는 뜻이다. 보고 명령도 결과의 코드 `2`를 유지하므로, `&&`로 이어 실행하면 보고 단계가 생략된다.

```bash
node tools/regression/run-sensor-regression.mjs > dashboard/recordings/blocked.json
node tools/regression/report-sensor-regression.mjs --input dashboard/recordings/blocked.json
node tools/regression/report-sensor-regression.mjs --help
```

| 옵션 | 의미 |
| --- | --- |
| `--input <경로>` | 기존 53번 결과 JSON. 준비 결과 형식 버전 1과 `preparation_error`를 지원 |
| `--example <ID>` | 아래 네 합성 예제 중 하나. `--input`과 함께 사용하지 않음 |
| `--comparisons <경로>` | `--input`에 연결할 명시적 합성 비교 메타데이터. 제품 관측값으로 취급하지 않음 |
| `--format text\|json` | 기본 `text`. JSON은 보고 모델의 형식 버전 1, `scope: sensor-regression-report` |
| `--output <새 경로>` | stdout과 동일한 내용의 새 UTF-8 파일. 생략하면 stdout만 출력 |

입력·출력 파일 경로는 호출한 작업 디렉터리를 기준으로 해석한다. 스크립트를 절대 경로로 실행하면 다른 작업 디렉터리에서도 사용할 수 있다.

## 집계와 진단 읽기

| 단위 | 표시·해석 |
| --- | --- |
| 제품 사례 | 53번의 `caseCount,prepared,executed,passed,failed,blocked`를 유지. 현재 입력은 6개, 전송 사례는 66개 |
| 제품 건너뜀 | 현재 53번에 없는 값은 `null`·미제공 사유로 표시. 비교 항목 skip를 제품 사례 skip로 바꾸지 않음 |
| 정책 보류 | 고유 입력 9행과 시나리오 반복 기대 판정 99개를 별도로 표시. 제품 실패·통과·건너뜀에 더하지 않음 |
| 합성 비교 사례 | 53번 비교기가 반환한 `passed/failed`를 사용. 비교 항목 skip가 있어도 사례는 `passed`일 수 있음 |
| 합성 비교 항목 | `pass/fail/skip` 및 각 사유를 별도 집계. skip를 통과 항목으로 더하지 않음 |
| 대상 버전 | 준비 결과의 `target.version: null`을 미제공으로 표시. 저장소 커밋을 제품 버전으로 추정하지 않음 |

입력 fixture별 채널 수, 시나리오 ID, CSV·설정·기대값 근거 경로를 표시한다. 실패·건너뜀 상세에는 합성 예제의 source, **기대 채널 ID**, 원본 행·열, 메시지 필드 경로, 기대·실제 값과 사유를 표시한다. 채널 ID 불일치는 실제 값도 함께 읽어야 한다. CSV 행·열은 1부터, 채널 ID는 0부터 센다.

메타데이터가 없는 source·행·열·기대/실제 값은 미제공 사유를 남긴다. 실제 값인 `null`, `0`, `false`와 값이 제공되지 않은 상태를 구분한다. 봉투나 `read_ok`·축 변환 같은 파생 필드에 CSV 열을 만들어 붙이지 않는다. `ok`·`legacyOk`는 실제 읽기 성공을 의미하는 `read_ok`로 옮기지 않으며, `quality_state: not_evaluated`도 품질 합격으로 해석하지 않는다.

JSON에는 원본 사례·입력 경로·해시와 비교 결과를 보존한다. 텍스트는 입력별 시나리오·차단 사유를 묶고, 실패·skip의 상세를 펼친다. 터미널의 경로·사유·관측값에 포함된 제어 문자는 이스케이프한다.

## 합성 비교 예제

```bash
node tools/regression/report-sensor-regression.mjs --example all-pass
node tools/regression/report-sensor-regression.mjs --example partial-failure
node tools/regression/report-sensor-regression.mjs --example skipped
node tools/regression/report-sensor-regression.mjs --example eight-channel-failure
node tools/regression/report-examples.mjs --check
```

| ID·저장 예제 | 확인 내용 |
| --- | --- |
| [all-pass](examples/all-pass.txt) | 1·4·8채널의 합성 비교 전체 통과 |
| [partial-failure](examples/partial-failure.txt) | 1·4·8채널 중 4채널의 원시 값 차이로 일부 실패 |
| [skipped](examples/skipped.txt) | 정확한 시각·순번·세션·축 설정 미제공으로 비교 항목을 건너뜀. 사례 판정과 항목 skip 분리 |
| [eight-channel-failure](examples/eight-channel-failure.txt) | 8채널 CH7 iqa, 원본 2행·41열, 기대 127·실제 128과 입력·설정·근거 경로 |

[예제 생성기](report-examples.mjs)는 실제 고정 fixture·정규화 행·53번 준비 결과를 재사용한다. 직접 작성한 합성 메시지를 기존 비교기에 넣으며 실제 제품 관측값을 만들지 않는다. 예제의 축·봉투 값도 합성 검증용이다. 제품 배치나 시계 기준을 합의한 증거로 쓰지 않는다.

`--example`의 비교 실패도 제품 준비 결과의 종료 코드 `0`을 유지한다. 원본 결과는 준비 성공이며 합성 비교 실패를 제품 실패 종료 코드로 바꾸지 않는다. 실제 제품 실패 코드의 전달 검증은 53번이 해당 실행 결과를 제공한 뒤 추가해야 한다. 입력의 비정상 종료 코드는 보고서 생성 성공으로 0이 되지 않는다.

저장 예제 재생성은 `node tools/regression/report-examples.mjs`로 수행한다. 이 명령만 위 네 예제 파일을 덮어쓴다. `--check`는 파일을 변경하지 않고 바이트 일치를 확인한다.

## 합성 비교 입력 계약

`buildRegressionReport(result, {comparisonExamples})`는 원본 결과를 변경하지 않는다. `comparisonExamples`는 54번의 별도 합성 예제 계약이며 제품 실행 결과의 새 형식을 정의하지 않는다.

```json
{
  "schemaVersion": 1,
  "scope": "sensor-regression-comparison-examples",
  "productCoreInvoked": false,
  "cases": [{
    "caseId": "normal-8ch/lf-whole",
    "fixtureId": "normal-8ch",
    "source": "sensor:synthetic-example",
    "lineNumber": 2,
    "columns": {"payload.channels[7].iqa": 41},
    "comparison": "compareSensorFrame 반환 객체를 그대로 제공"
  }]
}
```

위 `comparison` 문자열은 구조 설명용 자리표시자다. 실제로는 [비교기](compare-sensor-frame.mjs)의 `status,summary,assertions` 객체를 제공한다. 실행 가능한 예는 [생성기](report-examples.mjs)를 따른다. `caseId/fixtureId`는 입력 결과의 기존 사례와 일치해야 한다. `source,lineNumber,columns`는 제공된 경우만 사용하며 보고 도구가 CSV를 다시 해석하거나 실제 source를 추정하지 않는다.

## 오류와 종료 코드

- 정상 보고: 입력 결과의 `exitCode`를 그대로 반환한다. 현재 준비 성공 `0`, 실행 차단·준비 오류 `2`다.
- 입력 형식·집계 불일치·알 수 없는 옵션·읽기/쓰기 오류: 보고 도구 오류를 stderr에 표시하고 `2`를 반환한다. stdout에 성공 보고서를 내보내지 않는다.
- 현재 계약 밖의 실제 실행 결과는 거절한다. 필드나 scope가 바뀌면 53번의 실제 계약을 먼저 확인해 지원을 추가한다.

## 검증과 남은 연동

보고 도구의 검사는 다음 명령으로 수행한다. 자식 프로세스 실행을 제한하는 환경에서는 CLI 시험에 실행 권한이 필요하다.

```bash
node --test tools/regression/report.test.mjs tools/regression/report-examples.test.mjs tools/regression/report-sensor-regression.test.mjs
node tools/regression/report-examples.mjs --check
```

실행 디렉터리 독립성 시험은 `os.tmpdir()`를 사용한다. 기존 파일·입력 파일 덮어쓰기 보호는 심볼릭 링크 권한과 무관하게 검사한다. 링크 보호 시험은 그 사례에서만 링크를 생성하며 Windows의 링크 생성 `EPERM`에 한해 해당 사례 하나를 사유와 함께 건너뛴다. 그 밖의 오류와 CLI 실패는 건너뛰지 않는다. 권한 분기 오류 주입 검증과 실제 Windows 실행 결과는 구분해 기록한다.

53번의 실제 Python 입력/출력 API 연결과 실행 결과 형식은 `S15P31C105-116`·`S15P31C105-117`의 센서 어댑터 시험용 계약과 함께 정한다. `S15P31C105-115`는 그 수신 구현의 선행 작업이다. 제안된 `feed(chunk, t_host_us)`의 프레임·상태 수집, 공통 봉투 연결, 초기화·시간 기준을 먼저 합의하고 실제 결과의 형식·버전·제품 실패 종료 코드 전달을 검증한 뒤 보고 도구를 확장한다. 현재 보고 도구는 준비/차단·준비 오류 결과와 별도 합성 비교만 지원한다. 이번 단위 시험·예제는 실제 시리얼·장비·성능 검증을 대신하지 않는다.

### 2026-10-25 로컬 검증 기록

- 환경: Ubuntu Linux, Node.js v24.22.1. 별도 worktree의 `feature/S15P31C105-54-test-regression-report`, 53번 준비 커밋 `a671932` 위 미커밋 변경 기준이다. 선행 49·53번 변경을 포함한 기반이며 선행 MR 병합 후 최신 develop에서 54번 고유 변경을 확인해야 한다.
- 위 세 시험 파일의 통합 실행: **70개 통과·실패 0·건너뜀 0**. 준비/차단 집계, 1·4·8채널 합성 비교, CH7 위치·관측값, 미제공 정보, 잘못된 입력 거부, 원본 보존, 기존 CLI JSON과 종료 코드, 한글·공백 경로, 파일 덮어쓰기 방지를 확인했다.
- `node tools/regression/report-examples.mjs --check`: 저장 예제 4개 바이트 일치. 구현 JavaScript 3개 파일의 `node --check` 통과.
- `node tools/verify-harness.mjs`: **92문서·835상대 링크·오류 0**. 기존 길이 검토 알림 12개는 이번 변경 범위의 문서가 아니므로 유지했다. CLI 시험과 문서 검색은 일반 sandbox의 자식 프로세스 제한을 확인한 뒤 허용된 실행 환경에서 수행했다.
- 독립 코드 검토와 커밋 전 최종 검토에서 수정이 필요한 결함을 발견하지 못했다. 팀의 공식 비작성자 MR 리뷰·승인은 별도로 필요하다. 이 기록은 커밋 전 검증 시점을 기준으로 하며, 당시 커밋·푸시·MR·Jira 상태 변경은 수행하지 않았다.

### 오류 입력 명칭 호환성 검증

- 오류 자료의 현행 `suspect-fail`과 MR !54 병합 전의 `read-failure`는 실패 의심 메타데이터 이름으로만 읽는다. 원본 ID·복구 참조를 보존하며 `read_ok: null`, 5필드 조합, 채널·열 위치와 정책 보류 검증은 유지한다. 이전 이름을 실제 읽기 실패의 증거로 사용하지 않는다.
- 수정 기준은 원격 `develop c5ce118`, 53번 `a671932`, 54번 `44628ed`의 각 worktree 위 미커밋 변경이다. 53번 선행 로더·시험 수정을 54번에도 반영했으며 README와 고정 입력 원본은 변경하지 않았다.
- 각 worktree에서 53번 관련 시험 **193개**, 54번 보고 시험 **71개**가 통과했다. 새 시험은 두 명칭의 1·4·8채널 입력·복구·원본 보존과 현행 명칭 입력에서 네 보고 예제가 그대로 출력되는지 확인한다.
- 별도 임시 worktree에 실제 MR !54의 `6a0da537` 입력과 53·54번 수정을 함께 반영했다. 시험 입력·회귀·보고 시험 **336개 통과·실패 0·건너뜀 0**을 확인했다. `--prepare`는 66개 준비·종료 0, 기본 실행은 66개 차단·종료 2이며 보고서도 각 종료 코드를 보존했다. 제품 실행·통과는 모두 0, 정책 보류는 9행·99판정이다.
- 같은 실제 입력에서 `report-examples.mjs --check`로 네 저장 예제의 바이트 일치를 확인했다. 예제를 다시 생성할 필요는 없었다. 이 검증은 제품 수신 API 연결이나 실제 장비 시험의 완료를 의미하지 않는다.

### 2026-10-26 선행 병합 후 검증

- `origin/develop 56ac54f`를 반영한 53번 `0a9f45d`를 병합한 뒤, 작업 중 추가로 병합된 원본 수집·제어 변경까지 포함한 `origin/develop 2a97472`와 53번 `b973d75`도 반영했다. 도구 지도에서 세션 메타데이터·원본 바이트 기록·회귀 준비·결과 출력 안내를 모두 보존했다. 기준 문서가 바뀌어 생성기와 오류 기대 JSON 3개의 문서 해시 참조만 갱신했으며 CSV 바이트·행별 기대값·미확정 정책 9행은 유지했다.
- 공유 입력·회귀 도구 30개 파일이 검증한 53번과 같아 입력·회귀 시험 265개 통과 결과를 재사용했다. 보고 코드·시험·저장 예제 4개는 기존 54번과 같다.
- 위 보고 시험 3개 파일을 실행해 **71개 통과·실패 0·건너뜀 0**을 확인했다. 저장 예제 4개의 바이트 일치, 준비/차단 집계와 원본 종료 코드 보존도 포함한다. 추가 병합 뒤 입력·도구·시험이 같아 통과 결과를 재사용했다. 최종 문서 전체 검사 결과는 **100문서·923상대 링크·오류 0**이며 기존 길이 검토 알림 12개는 유지했다.
- 실제 제품 API·결과 계약 연동은 계속 선행 작업 대기다. 제품 실행·통과는 0이며 Draft와 미완료 상태를 유지한다.

### 2026-10-26 수집 결과 병합 후 재확인

- MR !62가 병합된 `origin/develop 8daa81c`를 반영한 53번 `52a710f`를 병합했다. 도구 지도에서 수집 결과·회귀 준비·결과 출력 안내를 모두 보존하고 준비 안내의 기준 커밋을 갱신했다.
- 이번 반영에서 수집 관련 7개 파일은 develop 내용을 그대로 받았다. 입력·기대 JSON·회귀 및 보고 코드·시험·저장 예제·검사 의존성은 기존 54번 `7b6a4e5`와 같은지 대조했다. 앞서 통과한 입력·회귀 265개와 보고 71개 결과를 재사용했으며, 이번에 해당 시험을 다시 실행하거나 예제를 재생성하지 않았다.
- 이번 수동 보완은 안내표 충돌 해결과 기준·검증 기록에 한정한다. 실제 제품 API·결과 계약 연동 대기와 제품 실행·통과 0은 유지한다. 앞선 검증 기록의 Draft 표기는 당시 상태이며, 이번 반영에서 GitLab의 현재 Ready 상태를 변경하지 않는다.

### 2026-10-26 Windows 시험 리뷰 보완 검증

- 13:07 검증 시점에는 `c0497a4` 위 미커밋 변경이었다. 53번의 계약 표기·문서 기준 검사 보완을 같은 내용으로 반영했다. 보고 구현과 저장 예제 4개는 유지하고 시험 실행 경로와 링크 권한 처리를 보완했다.
- Linux·Node.js v24.22.1에서 보고 시험 3개 파일을 새로 실행해 **75개 통과·실패 0·건너뜀 0**을 확인했다. 저장 예제의 바이트 일치와 준비/차단 종료 코드 보존도 포함한다. 공유 입력·회귀 시험은 53번에서 새로 실행한 265개 통과와 공유 변경의 동일성 대조를 근거로 한다.
- 추가한 권한 회귀 4개는 격리된 자식 프로세스에서 플랫폼 판단과 링크 생성 오류를 주입한다. Windows `EPERM`은 기존 파일·입력 보호 2개 통과와 링크 사례 1개 건너뜀을 확인했다. Windows `EACCES`·`EIO`와 비Windows `EPERM`은 나머지 2개가 통과하고 링크 사례는 실패로 남는지 확인했다. 이 예상 실패 검출을 부모 시험의 실패나 실제 Windows 실행 결과로 해석하지 않는다.
- 변경 보고 시험 2개 ESLint·공백 검사 통과. 54번 전체 문서 검사는 **101문서·927상대 링크·오류 0**, 기존 비변경 문서의 길이 알림 12개 유지다. 실제 Windows Node 24 재실행은 미실시이며 해당 환경의 확인이 남아 있다.
- 실제 제품 결과 계약·API·장비 시험은 미검증이며 제품 실행·통과 0을 유지한다. 해당 검증 시점에는 커밋·푸시·MR/Jira·댓글 변경을 수행하지 않았다.
