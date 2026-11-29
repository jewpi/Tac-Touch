# 센서 수신 회귀시험 준비

관련 작업: S15P31C105-53. [정상·오류 CSV](../test-input/README.md)와 [모의 전송](../test-input/csv-transfer.md)을 묶어, 실제 Python 센서 수신 구현에 연결할 시험 입력·기대값·사례 목록을 준비한다.

**상태: 제품 연결 전 준비 단계.** 현재 [PC 코어](../../pc/README.md)에는 감지 모듈만 있으며 원시 바이트를 받는 센서 수신 API가 없다. 이 도구는 제품을 호출하지 않고, 실행 요청도 제품 시험 성공으로 처리하지 않는다. 현재 `target.status: unavailable`은 이 준비 구현의 고정 상태이며 향후 제품 연결을 탐지하거나 실행하는 기능은 아직 없다.

## 실행과 종료 코드

저장소 루트에서 Node.js 24 이상으로 실행한다. Node 내장 모듈만 사용하며 앱 의존성·Python 실행 환경·시리얼 포트가 필요 없다.

```bash
node tools/regression/run-sensor-regression.mjs --prepare
node tools/regression/run-sensor-regression.mjs
node tools/regression/run-sensor-regression.mjs --root /path/to/S15P31C105 --prepare
node tools/regression/run-sensor-regression.mjs --help
```

| 실행 | 출력·종료 의미 |
| --- | --- |
| `--prepare` | 입력·기대값과 66개 전송 사례를 준비해 JSON 출력. 정상 준비 시 종료 코드 `0`, `prepared: 66`, 제품 `executed/passed: 0` |
| 인수 없이 실행 | 현재 제품 API 부재를 이유로 66개 사례를 `blocked`로 출력. 종료 코드 `2`, 제품 `executed/passed: 0` |
| `--root <경로>` | 고정 입력을 읽을 저장소 루트. 생략하면 스크립트 위치에서 저장소 루트를 찾으므로 현재 작업 디렉터리에 의존하지 않음 |
| `--help` | 사용법 출력 |

CLI는 결과 JSON을 표준 출력으로 내보내며 출력 파일을 쓰지 않는다. 필요하면 셸 리다이렉션으로 기존 Git 제외 위치인 `dashboard/recordings/` 등에 저장한다. 저장 디렉터리는 먼저 준비한다. `--prepare`의 성공은 준비 자료가 갖춰졌다는 뜻이며 제품 파싱·수신 안정성·정책 승인 결과가 아니다.

잘못된 인수·누락된 파일·기대값 불일치 등 준비 오류는 `status: error`, `error.code: preparation_error`, `exitCode: 2`로 출력한다. 같은 종료 코드 `2`라도 66개 사례의 제품 실행 차단과 준비 오류는 JSON 구조·이유로 구분한다.

## 터미널·결과 파일 보고

[54번 결과 출력 안내](reporting.md)의 별도 CLI가 위 JSON을 읽어 터미널·파일로 출력한다. 기존 실행기의 JSON과 종료 코드는 유지한다. 현재 준비·차단 결과와 합성 비교 예제를 구분하며 제품 실행·통과를 추가하지 않는다.

```bash
node tools/regression/report-sensor-regression.mjs --input /path/to/53-result.json
node tools/regression/report-sensor-regression.mjs --example eight-channel-failure
```

## 입력과 66개 전송 사례

- 고정 입력: [정상 자료](../test-input/README.md)와 [오류 자료](../test-input/error-csv.md)의 1·4·8채널 CSV, 설정, 원시 기대값. 기존 파일을 생성·수정하지 않고 SHA-256을 결과에 남긴다.
- 정상 기대값 `schemaVersion: 1`과 오류 기대값 `schemaVersion: 2`를 공통 시험 기대값으로 정규화한다. 제품 메시지 형식이나 새로운 통신 규격을 정의하지 않는다.
- 6개 입력 × [기존 11개 전송 시나리오](../../tests/fixtures/sensor-csv/transfer-scenarios.json) = **66개 사례**다. LF/CRLF, 전체 전달, 7바이트 분할, 헤더를 포함한 3행 묶음, 헤더·필드·행 경계 분할, 모든 CR/LF 사이 분할, 인덱스 2 청크 뒤 가상 250ms 공백을 포함한다.
- 오류 입력의 설명·빈 행·불완전 열·숫자가 아닌 필드도 원문 그대로 전송한다. 경계 분할의 첫 숫자 행은 정상 입력에서 2행, 설명이 있는 오류 입력에서는 3행을 사용한다.
- 전송 바이트·순서·가상 시각은 기존 전송 도구를 재사용한다. LF 원본과 CRLF 전송의 해시는 다를 수 있으며, 가상 공백은 실제 타이머를 진행시키지 않는다.

오류 자료의 `empty-field`, `header-width-2ch`, `header-width-3ch`는 제품 수용 정책이 합의되지 않았다. 3개 오류 입력의 **9개 정책 대기 행**을 전송에서 빼거나 임의 보정하지 않는다. 해당 행의 기대 판정만 보류하고 이유·제안 상태를 보존한다. 11개 전송 시나리오에서 반복하므로 `policyPendingAssertions`는 **99**다. 이 수치는 보류한 행별 기대 판정 수이며 제품 실행·실패·성공 건수가 아니다.

## 모듈과 API

| 위치 | 책임 |
| --- | --- |
| [fixtures.mjs](fixtures.mjs) | `loadRegressionFixtures(repoRoot)`: 입력·기대 JSON을 읽고 정상/오류 기대값을 같은 시험 구조로 정규화 |
| [suite.mjs](suite.mjs) | `buildRegressionCases(repoRoot)`로 사례 준비. `prepareSensorRegression({repoRoot, mode: 'prepare' \| 'run'} = {})`로 현재 제품 호출 없이 준비·차단 상태 집계 |
| [run-sensor-regression.mjs](run-sensor-regression.mjs) | `main(args)`와 CLI. 인수 해석·JSON 출력·종료 코드 처리 |
| [compare-sensor-frame.mjs](compare-sensor-frame.mjs) | `compareSensorFrame(expectedFrame, actualMessage, context = {})`: 실제로 관찰한 `sensor/frame`을 비교하는 순수 함수. 제품을 실행하거나 메시지를 생성하지 않음 |

정규화한 행은 `id,lineNumber,type,rawLine,byteOffset,byteLength`를 가진다. `type`은 `frame`, `ignored`, `info`, `policy_pending`이다. 행 번호는 헤더·설명·빈 행을 포함해 1부터, 채널 ID와 바이트 오프셋은 0부터 센다. `byteLength`는 행 끝 LF를 제외한 원본 행의 길이다. 오류 주입 위치·복구 연결·원본 프레임 인덱스와 정책 상태는 시험 메타데이터로 보존한다.

프레임 기대값은 `t_device_ms`와 채널의 `channel_id,dx,dy,frame_avg,shutter,iqa,read_ok,suspect_fail,quality_state`다. CSV의 `read_ok`는 `null`, 다섯 원시 필드의 실패 의심 조합은 `suspect_fail`, 품질 미평가는 `not_evaluated`로 구분한다. 정상 자료의 `ok`와 오류 자료의 `legacyOk`를 실제 읽기 성공이나 품질 합격으로 바꾸지 않는다.

이 기대값은 공통 `sensor/frame` 메시지의 일부 필드를 비교하기 위한 시험 자료다. `source,session,seq,t_host_us,msg_ver` 봉투를 파일 이름·행 번호·청크 시각 같은 시험 메타데이터로 꾸며 넣지 않는다. 실제 제품이 발행한 봉투·프로필·원시 값·채널 순서와 수신 시각의 의미는 정본과 제품 경계에 맞춰 확인해야 한다. 좌우 축 부호와 `tip_dx/tip_dy`는 확인되지 않은 배치로 추정하지 않는다.

비교 함수의 `context.source`에는 실제 시험 연결의 합의한 `sensor:<device_key>`를 제공한다. `session,seq,tHostUs`의 정확한 기대값과 채널별 축 부호 `layout`은 알려진 경우에만 제공한다. 값이 없으면 봉투의 형식 검사는 수행하지만 해당 정확값·축 변환 비교는 사유와 함께 `skip`한다. 반환값은 `status`, 항목별 `assertions`, `summary: {passed,failed,skipped}`이며 제품 사례 집계와 별개다. 누락·잘못된 타입·채널 순서·원시 값 차이는 비교 실패로 남긴다.

### 선행 센서 어댑터와 합의할 경계

시험용 입력·출력 계약은 `S15P31C105-116`의 파싱 구현과 `S15P31C105-117`의 수신·파싱 단위 시험에서 담당자와 맞춘다. `S15P31C105-115`의 바이트 수신·행 복원은 그 구현의 선행 작업이다. 현재 준비 결과의 `target.prerequisites`는 시험용 계약을 합의할 116·117번을 가리키며, 115번의 구현이 불필요하다는 뜻이 아니다.

- 제안된 `feed(chunk, t_host_us)`는 아직 제공된 제품 API가 아니다. 기존 `replayTransfer`는 `(bytes, metadata)` 콜백을 기다리지만 반환된 프레임·상태는 수집하지 않고 전송 요약만 반환한다. 실제 연결 계층에서 제품의 프레임·상태 출력을 별도로 수집해야 한다.
- `metadata.atMs`는 전송 계획의 가상 밀리초다. 제품의 `t_host_us`에 사용할 시계 기준·단위 변환·공백 진행 방법을 먼저 합의한다. 이를 실제 수신 시각이나 제품 봉투 값으로 간주하지 않는다.
- `compareSensorFrame`은 완성된 공통 `sensor/frame` 메시지를 받는다. `feed`가 원시 프레임만 반환한다면 실제 제품 발행 계층의 봉투·세션·순번·시각을 함께 관찰할 연결 경계가 필요하다. 시험 메타데이터로 누락된 제품 봉투를 만들어 통과시키지 않는다.
- `receiver_reset`의 실제 호출 방법과 사례 간 버퍼·프로필·카운터·시계 초기화 범위를 정한다. 상태 출력·버린 행 수·수신 공백 비교는 프레임 값 비교와 구분하고, 승인된 정책과 제공된 상태 출력만 검증한다.
- 실제 실행 결과의 형식·대상 버전·통과/실패/건너뜀·실패 종료 코드는 이 계약과 함께 정한다. 현재 준비 결과를 실제 제품 실행 결과로 확장한 것으로 보지 않으며, 후속 보고 도구도 합의한 결과 계약을 받은 뒤 연결한다.

## 결과 JSON 읽기

| 필드 | 의미 |
| --- | --- |
| `schemaVersion` | 준비 결과 형식 버전 `1`. 장치·제품 메시지 버전과 별개 |
| `scope` | `sensor-regression-preparation` |
| `mode` | `prepare` 또는 `run` |
| `productCoreInvoked` | 현재 `false`. 제품 코어를 호출한 결과가 아님 |
| `target` | `kind: python-core`, `status: unavailable`, `version: null`. 선행 작업·필요 입력/출력/초기화 기능·선택 가상 시계 기능·차단 이유 |
| `scenarioInput` | 전송 시나리오 설정의 저장소 상대 경로·SHA-256 |
| `fixtures[]` | 입력 ID·정상/오류 구분·채널 수·입력 경로·파일 해시·기대 행 집계 |
| `cases[]` | `caseId,fixtureId,scenario`, 전송 길이·해시·분할 기준 행·청크 수·공백·가상 기간. 준비 상태의 이유는 `product_not_executed`, 차단 상태는 `core_boundary_unavailable` |
| `summary` | `caseCount,prepared,executed,passed,failed,blocked,policyPendingRows,policyPendingAssertions` |
| `exitCode` | 준비 성공 `0`, 현재 제품 실행 차단 `2` |

`prepared`는 전송 계획을 준비한 사례 수, `blocked`는 제품 API 부재 때문에 실행하지 못한 사례 수다. 현재 두 실행 모드 모두 `executed`, `passed`, `failed`는 `0`이다. 차단을 제품 불합격으로 세거나, 실패가 없다는 이유로 전체 합격을 보고하지 않는다.

## 검증 범위와 전체 완료 조건

이 디렉터리의 단위 시험은 입력 로딩·정규화·정책 보류·전송 계획·집계·CLI와 순수 비교 함수를 확인한다. 직접 작성한 메시지를 사용한 비교 함수 시험은 시험 도구의 동작 근거이며, CSV 바이트를 제품이 올바르게 파싱했다는 증거가 아니다. 아래 준비 검증 기록도 이 범위에 한정한다.

준비 단계가 갖춰져도 S15P31C105-53의 제품 회귀시험 완료를 뜻하지 않는다. 실제 연결에는 다음이 필요하다.

1. `S15P31C105-116`, `S15P31C105-117`에서 시험용 입력·출력·초기화·시계 계약을 합의하고 실제 제품 API를 제공받는다. 바이트 수신·행 복원 구현의 선행 작업은 `S15P31C105-115`다. 현재 [코어 인터페이스의 센서 위치](../../docs/architecture/코어-인터페이스.md#7-구현자가-맞출-모듈-계약)는 예정 위치다.
2. 그 API를 호출하는 얇은 연결 계층을 추가해 원시 청크를 **바이트 입력 → 행 복원 → 프로필·CSV 검증 → 센서 메시지** 경계에 넣는다. 완성 행이나 만들어 낸 제품 메시지로 이 경로를 대신하지 않는다.
3. 사례마다 제품 상태를 초기화한다. 공백·시간 검증은 제공된 가상 시계를 연결하고 미지원 경계는 사유와 함께 보류한다. 같은 입력의 LF/CRLF·분할·다중 행·공백 시나리오에서 실제 관찰값을 원시 기대값과 비교하고, 공백 뒤 재개·불완전 행 보존·여러 행 처리·오류 뒤 복구를 확인한다.
4. 미합의 정책은 담당자와 확정한 뒤 기대 판정을 활성화하거나 승인된 보류로 구분한다. 제품 실행 수·통과·실패·차단·정책 보류를 실제 결과로 갱신하고 비작성자 검토를 받는다.

준비 도구에서 제품 CSV 파서·행 버퍼·추정 수용 정책·Python 연결 대역을 새로 구현하지 않는다. 제품 API가 준비되면 현재 고정 `unavailable` 처리도 실제 연결 결과를 반영하도록 바꿔야 한다. 실제 시리얼·실측 지연·장비·감지/보정 성능은 각각 별도 시험이다. [54번 출력 도구](reporting.md)는 현재 준비 JSON·합성 비교 예제를 지원하며 실제 실행 결과 연동은 후속으로 남는다.

2026-10-26 선행 MR !56·!59·!61·!62가 병합된 `origin/develop 8daa81c`를 반영할 때, 도구 지도에서 시험 세션·원본 바이트 기록·수집 결과와 회귀 준비 안내를 함께 보존했다. 당시에는 앞선 `2a97472` 반영 때 맞춘 문서 해시 참조와 CSV·행별 기대값·미확정 정책·회귀 코드를 유지했다. 이후 리뷰 보완과 검증은 아래 별도 기록을 따른다. 실제 제품 API 연결과 비작성자 검토·MR 병합은 남아 있다.

## 2026-10-25 준비 검증 기록

- 환경: Ubuntu Linux·Node.js v24.22.1. 별도 worktree의 `feature/S15P31C105-53-test-sensor-regression`, 기준 `d822f04`(`origin/develop c5ce118` + 선행 49번 구현)에서 확인했다.
- 저장소 루트의 `node --test tools/test-input/csv-transfer.test.mjs tools/test-input/csv-byte-transfer.test.mjs tools/regression/suite.test.mjs`: **65개 통과**. 기존 정상 전송과 원시 오류 전송, 66개 사례의 바이트 보존·정책 보류·준비/차단 집계·CLI 재현을 확인했다.
- `node tools/regression/fixtures.test.mjs`: **41개 통과**. 정상/오류 기대값 정규화, 원시 필드·실패 의심·정책 보류와 입력/기대 자료의 불일치 거부를 확인했다.
- `node --test tools/regression/compare-sensor-frame.test.mjs`: **63개 통과**. 직접 작성한 합성 메시지로 공통 봉투·채널·원시 값 비교와 미확인 정확값·축 변환의 보류를 확인했다.
- 위 세 명령의 합계는 **169개 통과·실패 0·건너뜀 0**이다. 제품 코어를 호출한 시험 수나 제품 합격 수가 아니며, 코드·테스트가 바뀌지 않은 결과는 재사용했다.
- JavaScript 9개 파일의 최종 ESLint 통과. 최초에는 검사 의존성이 설치되지 않아 실행하지 못했고, 해시가 같은 ESLint 설정·잠금 파일의 기존 검사용 의존성을 재사용했다. `URL`·`Buffer`의 명시적 import 두 건을 보완한 뒤 영향 파일을 다시 검사했다. 검사 전역은 `process,console,structuredClone`을 사용했다.
- 문서 검사기의 의존성은 오프라인 `npm ci`로 설치했다. 전체 `node tools/verify-harness.mjs`: **91문서·823상대 링크·오류 0**. 기존 문서의 길이 검토 알림 12건은 이 변경과 책임이 달라 유지했다.
- 허용한 변경 경로의 unstaged·cached 공백 검사와 신규 9개 파일의 no-index 공백 검사에서 오류 0을 확인했다. `tests/fixtures/sensor-csv/`의 Git 관리 파일 17개는 기준 HEAD `d822f04`와 바이트가 동일했다.
- 독립 코드 검토에서 중요한 결함을 발견하지 못했다. 이 검토는 팀의 공식 비작성자 MR 리뷰·승인을 대신하지 않는다. 실제 Python 수신 경계·시리얼·실측 지연·장비 동작은 미검증이며 제품 회귀시험의 완료 조건은 그대로 남는다.

## 2026-10-26 리뷰 보완 검증

- 13:07 검증 시점에는 53번 `52a710f`와 54번 `c0497a4` 위 미커밋 보완이었다. 시험용 계약의 선행 표기를 116·117번으로 맞추고, 115번의 구현 선행 관계와 제안된 입력·출력·초기화·시간 경계를 구분했다. 실제 어댑터는 구현하지 않았다.
- 데이터 형식 문서 전체의 현재 blob 동등성 검사를 없애고 검토 당시 출처 기록으로 보존했다. legacy 파서 blob 검사와 CSV 상태·미확정 정책 검사는 유지했다. 임시 복사본의 무관한 문서 문단 추가는 허용됐으며, `read_ok`·제안/검토 상태·정책 대기 기대값 변조는 기존 시험이 예상대로 거부했다.
- Linux·Node.js v24.22.1에서 53번의 `node --test tools/test-input/*.test.mjs tools/regression/*.test.mjs`를 새로 실행해 **265개 통과·실패 0·건너뜀 0**을 확인했다. 54번에 같은 공유 파일 변경을 반영하고 내용 일치를 대조했다.
- 변경 JavaScript 3개 ESLint와 공백 검사 통과. 53번 전체 문서 검사는 **100문서·915상대 링크·오류 0**이며 기존 비변경 문서의 길이 알림 12개는 유지했다. CSV·설정·기대 JSON은 변경하지 않았다.
- 제품 실행·통과는 0이며 실제 수신 API·장비·실측 성능은 미검증이다. 해당 검증 시점에는 커밋·푸시·외부 상태 변경을 수행하지 않았다.
