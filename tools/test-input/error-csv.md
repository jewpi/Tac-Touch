# 오류 센서 CSV 시험 입력

관련 작업: S15P31C105-48. 공통 설정·정상 패턴은 [정상 입력 안내](README.md)를 따른다.

정상 생성기의 N=1~8 설정을 재사용하며 대표 1·4·8채널(6·21·41열) 모음을 제공한다. 요구사항 SEN-03·04·06, VAL-02에 대응한다. 제품 파서·GUI·펌웨어를 변경하거나 제품 회귀시험을 실행하는 도구는 아니다. 센서·MUX·직렬 포트 없이 생성·자료 검증할 수 있다.

```bash
node tools/test-input/generate-error-csv.mjs --config tests/fixtures/sensor-csv/normal-1ch.config.json --out dashboard/recordings/test-input/errors-1ch
node tools/test-input/generate-error-csv.mjs --config tests/fixtures/sensor-csv/normal-4ch.config.json --out dashboard/recordings/test-input/errors-4ch
node tools/test-input/generate-error-csv.mjs --config tests/fixtures/sensor-csv/normal-8ch.config.json --out dashboard/recordings/test-input/errors-8ch
```

각 명령은 `.csv`·`.expected.json`을 생성한다. 고정 예제는 [1채널 CSV](../../tests/fixtures/sensor-csv/errors-1ch.csv)·[기대값](../../tests/fixtures/sensor-csv/errors-1ch.expected.json), [4채널 CSV](../../tests/fixtures/sensor-csv/errors-4ch.csv)·[기대값](../../tests/fixtures/sensor-csv/errors-4ch.expected.json), [8채널 CSV](../../tests/fixtures/sensor-csv/errors-8ch.csv)·[기대값](../../tests/fixtures/sensor-csv/errors-8ch.expected.json)이다. 동봉 모음 재생성은 `--out`을 `tests/fixtures/sensor-csv/errors-{1,4,8}ch` 중 해당 접두사로 지정한다.

출력 대상 디렉터리·심볼릭 링크와 입력 설정을 덮어쓰는 경로를 교체 전에 거부한다. 두 파일을 임시 저장하고 교체하며, 오류 시 기존 파일을 복원한다. 복원 실패 시 백업 위치를 알리고 보존한다. 이는 처리 가능한 실행 오류 대상이며 전원 차단·강제 종료의 원자성을 보장하지 않는다.

설정의 `frames`는 정상 원본 패턴 길이(최소 3)이며 오류 모음의 출력 행 수가 아니다. 대표 1·4채널 원본은 8행, 8채널 원본은 11행이다. 데이터 후보 행마다 `startTimeMs + 후보 행 인덱스 × intervalMs`로 시각을 증가시키며 헤더·설명·빈 행은 시각을 증가시키지 않는다. 전체 모음의 uint32 시각 넘침은 파일 생성 전에 거부한다. UTF-8·LF·마지막 개행을 사용한다.

| 사례 ID | 입력·기대값 |
| --- | --- |
| `valid-zero` | 정상 품질 필드를 유지한 이동량 0. 실패 의심 조합 아님 |
| `suspect-fail-ch0`~`chN-1` | 해당 채널만 `0,0,0,0,255`. CH7까지 위치·이웃 채널·다음 정상 행을 기록 |
| `suspect-fail-all` | N>1일 때 모든 N채널을 실패 의심 조합으로 교체. 단일 센서는 ch0 사례가 전체에 해당 |
| `near-suspect-fail` | `0,0,0,1,255`는 전체 조합과 다름. IQA=255 하나로 실패를 확정하지 않음 |
| `boundary-low`·`boundary-high` | 모든 채널의 dx/dy에 -2048·2047, frame_avg/shutter/iqa에 0·255. 각각 다음 정상 행 포함 |
| `header`·`description`·`blank` | legacy 참조에서 헤더/빈 행은 무시, # 설명은 info. 프레임 수에서 제외 |
| `missing-column`·`extra-column` | 마지막 iqa 누락 또는 숫자 한 열 추가. legacy 참조 결과는 무시 |
| `nonnumeric-channel`·`nonnumeric-time` | 마지막 채널 dx 또는 time_ms를 abc로 교체. legacy 참조 결과는 무시 |
| `empty-field`·`header-width-2ch`·`header-width-3ch` | 빈 숫자 칸과 현재 헤더 N에 맞지 않는 11/16열 행. 정책 제안·다음 정상 행을 기록하고 합격 기준에서는 제외 |
| `recover-*` | 해당 오류·경계값·정책 대기 사례 바로 다음 정상 행. 원본 패턴의 전체 값·시각과 연결 ID 기록 |

사례 ID와 `fault.kind`의 `read-failure` 표기를 `suspect-fail`로 바꾸고 `recoversFrom`도 함께 갱신했다. `near-read-failure`는 `near-suspect-fail`이다. `suspect-fail-*`는 다섯 필드 조합의 실패 의심이며 실제 읽기 실패 확정이 아니다. CSV 바이트·원시 값·행 수와 기대값 구조 버전 2는 유지한다. 원시 dx/dy를 보존하고 미확인 좌우 배치·축 부호·물리적 정답을 추가하지 않는다.

### 기대값 버전과 정책 상태

오류 모음의 `schemaVersion: 2`는 시험 자료 버전이다. 종전 Draft !31의 버전 1에서 `ok`를 `legacyOk`, `failedChannels`를 `suspectFailChannels`, 요약의 `readFailureFrameCount`를 `suspectFailFrameCount`로 바꾸고 CSV 상태 기대값·정책 제안을 추가했다. 정상 입력 JSON은 기존 버전 1을 유지한다.

- `source: synthetic`, `normalConfig`는 재사용한 정상 설정이다. `expectationBasis`는 legacy 코드 경로·Git blob, 데이터 형식의 검토 당시 경로·Git blob과 초안 상태, [PC 담당자 의견](https://example.invalid/internal)의 제안 상태를 구분한다.
- `rows`는 모든 CSV 행에 대응한다. 행·열은 1부터(헤더·중간 빈 행과 time_ms 포함), 채널은 0부터 센다. 마지막 개행 뒤 파일 끝은 별도 행이 아니다.
- `expected.type`은 legacy 참조의 `frame`·`info`·`ignored`다. 프레임은 `timeMs`와 원시 `dx,dy,frameAvg,shutter,iqa`, `legacyOk`를 담는다. `ignored`는 legacy의 null에 대응하는 시험 표기다.
- 프레임 채널에는 CSV 문서 기준의 `read_ok: null`, 조합 일치 여부인 `suspect_fail`, 품질 기준 미정인 `quality_state: not_evaluated`를 함께 기록한다. `legacyOk`는 실패 의심 조합 아님을 뜻하며 실제 읽기 성공·품질 합격이 아니다. 이 객체는 완성된 코어 `sensor/frame` 메시지가 아니다.
- `fault`의 행·열·채널은 도구가 주입한 위치이며 제품 진단 출력이 아니다. 누락 열은 빠졌어야 할 위치를 기록한다. `suspectFailChannels`도 실제 장치가 보고한 실패 채널 목록이 아니다.
- PC 담당자는 빈 칸·헤더와 다른 열 수를 버리고 개수·원문만 남기며 0 채움·채널 수 재해석은 하지 않는 안을 제안했다. 아직 승인된 제품 정책으로 간주하지 않아 `expected: null`, `policyStatus: proposed-pc-review`, 별도 `proposedExpected`로 남긴다.
- 2·3채널 자체를 미지원으로 정의하지 않는다. 올바른 N채널 헤더로 생성할 수 있으며 위 사례는 현재 헤더와 행 폭의 불일치다. N=2/3 설정에서는 같은 폭을 오류로 오인하지 않도록 다른 N의 폭을 선택한다. 생성 지원이 제품의 수용 정책을 확정하지 않는다.
- `summary.referenceFrameCount`는 확정한 legacy 참조 행만 센다. 정책 대기 행의 프레임 수를 0으로 가정하지 않는다. 후속 53번은 정책 대기 행을 사유와 함께 건너뛰고 별도 검토한다.

`csvStateBasis.gitBlob`은 기대값을 검토한 문서 스냅샷의 출처 기록이며, 현재 문서 전체와 항상 같아야 하는 조건이 아니다. 현 기대값의 기준은 `7b50fb7373773b3eb5dd97d2e9cd6f021905e510` 커밋의 `docs/architecture/데이터-형식.md` 중 **2. 전송 프로필 (MCU → 코어)** 절이며, 당시 문서 blob은 `548feba56973d45c8af768e727870bf106422871`이다. 무관한 문구·다른 절 편집 때문에 생성기나 기대 JSON의 해시를 다시 맞추지 않는다. 아래 과거 검증 기록의 `e2f1806`도 해당 날짜에 확인한 당시 값으로 보존한다.

legacy 파서 소스는 현재 구현과 고정 blob이 같은지 계속 검사한다. CSV 상태 의미는 독립 원시 기대값 검사로 `read_ok: null`, 다섯 필드의 실패 의심 조합과 품질 미평가를 확인하며, 정책 대기 행은 미승인 상태로 유지한다. 문서나 제품 정책의 의미가 바뀌면 별도 검토 후 기대값을 갱신한다. 문서 해시 검사 제거를 정책 승인이나 제품 파서 검증으로 해석하지 않는다.

| 고정 모음 | 전체 행 | 참조 프레임 | 무시 | 정보 | 실패 의심 포함 프레임 | 정책 대기 |
| --- | --- | --- | --- | --- | --- | --- |
| 1채널 | 25 | 15 | 6 | 1 | 1 | 3 |
| 4채널 | 33 | 23 | 6 | 1 | 5 | 3 |
| 8채널 | 41 | 31 | 6 | 1 | 9 | 3 |

실패 의심 포함 프레임은 참조 프레임 수의 부분집합이다. 8채널의 전체 41행과 한 정상 데이터 행의 41열은 서로 다른 수치다.

### 검증과 후속 범위

```bash
node --check tools/test-input/generate-error-csv.mjs
node --check tools/test-input/generate-error-csv.test.mjs
node --test tools/test-input/generate-error-csv.test.mjs
node dashboard/legacy/app/node_modules/eslint/bin/eslint.js --config dashboard/legacy/app/eslint.config.mjs --global process --global console tools/test-input/generate-error-csv.mjs tools/test-input/generate-error-csv.test.mjs
node tools/verify-harness.mjs
```

오류 자료 시험은 Node 내장 모듈만 사용한다. 1·4·8채널 재생성·CLI 2회 바이트 비교, 독립적인 이동 정답과 오류/경계값/복구·이웃 채널 보존, 실제 열·행·시각, 참조 코드 Git blob과 문서 기준의 초안·제안 상태, 정책 대기·집계를 확인한다. 파일 저장 실패·복원·백업 보존과 입력 설정·심볼릭 링크 보호도 검증한다. 심볼릭 링크를 만들 수 없는 환경에서는 해당 시험 3개만 사유와 함께 건너뛴다(EPERM·EACCES·ENOSYS). 그 밖의 오류와 시험 실패는 그대로 실패로 보고한다.

제품 파서를 호출하는 오류 모음 회귀시험은 53번, CRLF·분할/묶음 전달·공백은 49번, 결과 요약은 54번이다. 장비 출력·실제 수신 안정성·Python 코어 연동·Electron 실행·실측 지연·미끄러짐/보정 성능은 이번 자료 검증 범위가 아니다.

### 2026-10-22 로컬 검증 조건

- Linux·Node.js v24.22.1·npm 11.19.1, 최신 develop `7c99007` + 선행 47번 `b3c0deb`의 로컬 적용본을 기준으로 한다. 선행 적용본에서는 최신 develop의 legacy 이동에 맞춰 정상 입력 시험의 위치·상대 경로를 보정했다. 원래 47번 브랜치는 변경하지 않았다.
- 48번은 전용 워크트리·브랜치에서 작업한다. PC 정책 리뷰·비작성자 리뷰·푸시·MR·병합은 이 로컬 검증의 범위가 아니다.
- CLI 자식 프로세스 검증은 제한 실행 환경에서 EPERM이 발생해, 동일 시험을 제한 밖에서 재실행한다. 통과 결과와 환경 제한을 구분한다. 장비·실제 포트는 사용하지 않는다.
- 검증 결과: 오류 자료의 Node 시험 **19개 통과**. 선행 정상 CSV·legacy 앱의 Vitest는 **4파일·40개 통과**이며, legacy 타입 검사·src lint·생성기/시험 파일 별도 ESLint·Node 구문 검사도 통과했다. 오류 모음을 제품 파서에 넣는 53번 시험 결과는 포함하지 않는다.
- 문서 전체 검사: **78개 문서·615개 상대 링크·오류 0개**. 길이 검토 알림 6개는 이번 변경 밖의 기존 문서이며 임의 분할하지 않았다. 변경 경로의 staged 공백 검사도 통과했다.
- `d8679a5` 재검토: 기대 JSON 경로가 디렉터리일 때 기존 CSV만 덮어써지는 문제를 재현·수정했다. 쓰기·교체 실패의 복원과 복원 실패의 백업 보존을 검증했다.
- 보강 후 오류 자료 시험 **30개 통과**. 독립적으로 작성한 이동 패턴으로 모든 행·나머지 채널·복구 값을 대조하고, CSV·JSON을 함께 잘못 바꾼 경우도 검출했다. 참조 코드의 실제 Git blob도 대조한다. 구문·별도 ESLint 통과.
- 기존 앱·정상 생성기·고정 CSV/JSON은 `d8679a5` 대비 변경이 없어 위 40개 시험 결과를 재사용했다. 이번 설명 문구만 바뀐 안내는 부분 문서 검사로 확인했다.


### 2026-10-23 8채널·리뷰 반영 검증

- 기존 48번 워크트리의 브랜치를 `feature/S15P31C105-48-test-error-csv`로 바꾸고, 기존 고유 2커밋을 47번이 Squash 병합된 `develop f524e2a` 위로 옮겼다. 원래 Draft !31은 사용자가 닫았으며 검토 이력은 보존한다.
- Linux·Node.js v24.22.1·npm 11.19.1. 오류 자료 회귀시험 **53개 통과·실패 0·건너뜀 0**, 생성기·시험 파일 구문 검사·별도 ESLint 통과. 시험의 통과는 모음 생성·참조 기대값·저장 보호 검증 결과이며 정책 대기 3행의 제품 수용을 승인한 결과가 아니다.
- 8채널 41열, CH0~CH7 개별/전체 실패 의심과 정상 복구, 모든 채널 -2048/2047·0/255, 1·4·8채널 CLI 2회 및 동봉 자료 바이트 일치를 확인했다. 8채널 모음은 전체 41행·참조 프레임 31개·정책 대기 3행이다.
- 기대값 버전 2의 legacyOk·read_ok·suspect_fail·quality_state, 헤더/행 폭 불일치와 PC 담당자 제안을 분리했다. 2·3·5·6·7채널 생성과 같은 폭을 오류로 오인하지 않는지도 확인했다.
- 입력 설정이 출력 대상과 겹치거나 심볼릭 링크로 지정된 경우 보호하며, 기존 저장 실패·복원·백업 보존 회귀시험도 통과했다.
- 전체 문서 검사 **86문서·745상대 링크·오류 0**. 길어진 정상/오류 안내를 이 문서와 README로 나눴다. 길이 알림 10건은 이번 변경 밖의 기존 문서이며 해당 책임자의 검토 범위로 유지한다.
- 정상 생성기·정상 자료·legacy 앱은 검증된 47번 c294eda 및 현재 develop과 동일함을 확인했다. 해당 legacy 64개·정상 CLI 12개 검증 결과는 재사용하며 이번에 재실행했다고 기록하지 않는다.
- 실기기·시리얼 CRLF/청크 수신·Python 코어 오류 모음 연동·Electron 실행은 미검증이다. PC 정책 확정·비작성자 리뷰·병합은 별도이며 Jira를 완료 처리하지 않는다.


### 2026-10-25 리뷰 후속 1·2번 로컬 검증

- 기준 `develop c5ce118`, 별도 워크트리의 `fix/S15P31C105-48-test-error-csv-review`에서 MR !51 리뷰 후속 1·2번만 반영했다. 정책 보류 3행은 `expected: null`·`proposedExpected`·제안 상태를 유지했다.
- 정상 CSV 시험과 같은 방식으로 심볼릭 링크 생성의 EPERM·EACCES·ENOSYS에 대해서만 해당 시험 3개를 사유와 함께 건너뛴다. 그 밖의 오류는 숨기지 않는다.
- `read-failure-*`와 복구 연결·오류 종류를 `suspect-fail-*`로 바꾸고 `near-read-failure`도 `near-suspect-fail`로 갱신했다. 1·4·8채널 CSV는 바이트가 동일하며 JSON은 이름·문서 참조 해시 외의 값·정책·집계가 동일함을 대조했다.
- 기준 데이터 형식 문서의 CSV 상태 절이 기존 참조와 동일함을 확인했다. 다른 절이 갱신되어 달라진 문서 전체 Git blob을 e2f1806으로 맞췄으며 기준 문서 자체나 정책 판정은 수정하지 않았다.
- Linux에서 오류 자료 회귀시험 **53개 통과·실패 0·건너뜀 0**, 생성기·시험 파일 구문 검사·별도 ESLint 통과. 심볼릭 링크 시험 3개를 선택해 EPERM·EACCES·ENOSYS를 각각 주입했을 때 **3개 건너뜀·실패 0**을 확인했다. EIO 주입은 건너뛰지 않고 실패로 전파됐다.
- 안내 문서 부분 검사 **1문서·8상대 링크·오류 0**, 변경 경로 공백 검사 통과. 링크·지도 변경은 없으며 전체 문서 검사는 재실행하지 않았다.
- 실제 Windows 환경 재실행은 미검증이며 위 결과는 Linux의 정상 실행과 오류 주입 검증이다. 장비·시리얼·Python 코어 연동·Electron 실행은 이번 변경 범위가 아니다.


### 2026-10-25 후속 수정 재검토

- 7aa1e30을 리뷰 의견 1·2번과 대조했다. 심볼릭 링크 생성 단계만 건너뜀 대상으로 삼고, 다른 오류는 전파하는 동작과 사례 ID·오류 종류·복구 연결의 이름 변경이 맞게 반영돼 있다.
- 임시 실행에만 있던 EPERM·EACCES·ENOSYS/EIO 주입을 오류 자료 시험에 포함했다. 별도 자식 실행기에서 정확히 해당 3개 시험만 선택해 지원 불가 오류는 건너뜀, 예상하지 않은 EIO는 실패로 유지되는지 검사한다. 이름 필터로 재귀 실행을 막고 부모 시험 실행 문맥도 자식에 상속하지 않는다.
- 1·4·8채널 각각에서 모든 오류·경계값 뒤 복구 행의 존재·참조 ID·인접 순서와 정상 프레임 상태를 검사하는 항목을 추가했다. 기존 이름이 사례 ID·오류 종류·복구 참조에 남지 않았는지도 확인한다.
- Linux·Node.js v24.22.1에서 **60개 통과·실패 0·건너뜀 0**, 구문·별도 ESLint 통과. 1·4·8채널 CSV 바이트와 JSON 변경 범위를 독립 대조했으며 정책 보류 3행은 그대로다. 이번 추가 변경은 시험 파일과 이 검증 기록뿐이다.
- 안내 문서 부분 검사 1문서·8상대 링크·오류 0과 변경 경로 공백 검사를 통과했다. 실제 Windows 재실행·장비·시리얼·Python 코어 연동은 위 기록과 같이 미검증이다.
