# 센서 CSV 모의 전송

관련 작업: [S15P31C105-49](https://example.invalid/internal). [정상 입력](README.md)의 합성 CSV를 LF·CRLF, 분할·묶음 청크, 수신 공백으로 전달하는 시험 도구다. 제품 파서·직렬 포트·GUI·Python 코어를 호출하지 않는다.

- 적용 범위: `csv` 정상 입력의 전송 바이트·순서·가상 도착 시각 재현. 실제 장치 수신이나 성능 측정 결과가 아니다.
- 구현: [csv-transfer.mjs](csv-transfer.mjs), 시험: [csv-transfer.test.mjs](csv-transfer.test.mjs).
- 기본 모음: [transfer-scenarios.json](../../tests/fixtures/sensor-csv/transfer-scenarios.json). 정상 1·4·8채널 자료와 각각의 설정·기대값을 재사용한다. 고정 CSV·기대값을 전송 방식에 따라 다시 생성하지 않는다.
- 실행 환경: Node.js 24 이상, Node 내장 모듈만 사용. 앱 의존성·센서·MUX·직렬 포트가 필요 없다.
- 상태: 모의 전송 도구와 제품 수신 구현을 구분한다. Python 코어의 바이트 주입 경계와 PC 담당자 현은빈의 합의는 아직 확인되지 않았으며, 아래 [제품 연결과 후속](#제품-연결과-후속)을 따른다.

## 실행

저장소 루트에서 실행한다.

```bash
node tools/test-input/csv-transfer.mjs --config tests/fixtures/sensor-csv/transfer-scenarios.json
node tools/test-input/csv-transfer.mjs --config tests/fixtures/sensor-csv/transfer-scenarios.json --scenario crlf-between
```

CLI는 `{schemaVersion: 1, scope: "mock-transfer", productCoreInvoked: false, plans: [...]}` JSON을 표준 출력으로 내보낸다. 자체 파일 저장 옵션은 없으며 필요하면 셸의 출력 리다이렉션으로 저장한다. 원시 출력·임시 실행 자료는 기존 Git 제외 위치인 `dashboard/recordings/` 등을 사용한다. 저장할 디렉터리는 실행 전에 준비한다.

기본 설정은 3개 입력 × 11개 시나리오로 **33개 전송 계획**을 만든다. `--scenario ID`를 지정하면 세 입력에 해당 시나리오만 적용한다. CLI는 계획의 바이트·해시·순서·가상 시각을 확인한 뒤 출력하며 제품의 수신 성공 여부를 판정하지 않는다.

## 모음 설정

```json
{
  "schemaVersion": 1,
  "fixtures": [
    {
      "csv": "normal-1ch.csv",
      "config": "normal-1ch.config.json",
      "expected": "normal-1ch.expected.json"
    }
  ],
  "scenarios": [
    {"id": "lf-whole", "lineEnding": "LF", "mode": "whole"},
    {"id": "lf-fixed", "lineEnding": "LF", "mode": "fixed-bytes", "chunkBytes": 7}
  ]
}
```

위는 구조를 설명하는 축약 예다. 기본 모음의 모든 입력·시나리오는 설정 파일에서 확인한다.

- `fixtures[]`의 `csv`, `config`, `expected` 상대경로는 **모음 설정 파일이 있는 디렉터리**를 기준으로 해석한다. 현재 작업 디렉터리 기준이 아니다.
- `config`는 정상 생성기의 `channelCount,frames,startTimeMs,intervalMs`를 재사용한다. 전송 도구에서 채널 수·행 수를 고정하지 않는다. 데이터 행 수는 `frames`, 한 행의 열 수는 `1+5×channelCount`다. 헤더는 데이터 행 수에 포함하지 않는다.
- 입력은 ASCII 숫자·헤더의 LF CSV이며 마지막 개행이 필요하다. 설정과 다른 헤더·행 수·행 폭을 거부한다. 원본에 이미 CRLF가 있는 경우는 수용하지 않고 LF 원본에서 전송용 CRLF를 만든다.
- `expected`는 원시 시각·채널 필드의 독립 비교 자료다. 모음 로더는 기대값의 버전·합성 출처·설정·프레임 수를 확인하며, 전체 숫자 값과 제품 출력의 대조는 후속 회귀시험의 책임이다. 전송 JSON의 `schemaVersion`은 이 시험 도구의 버전이며 장치 전송 규격·코어 메시지 버전이 아니다.

| 시나리오 필드 | 의미 |
| --- | --- |
| `id` | 모음 안에서 시나리오를 선택하는 이름 |
| `lineEnding` | `LF` 또는 `CRLF`. 전송할 행 구분자 |
| `mode` | `whole`, `fixed-bytes`, `row-batches`, `boundaries`, `crlf-split` 중 하나 |
| `chunkBytes` | `fixed-bytes`의 청크 크기. 마지막 청크는 더 짧을 수 있음 |
| `rowsPerChunk` | `row-batches`에서 한 청크로 묶을 완성 행 수. 헤더도 한 행으로 셈 |
| `gapMs` | 지정 청크 이후 한 번 추가할 가상 수신 공백(ms) |
| `gapAfterChunk` | 공백을 넣을 청크의 0부터 시작하는 인덱스 |

`chunkBytes,rowsPerChunk,gapMs`는 1 이상인 안전한 정수다. 공백을 지정할 때는 `gapMs,gapAfterChunk`를 함께 넣고, 뒤에 다음 청크가 있어야 한다. 분할 모드와 무관한 옵션·알 수 없는 필드·중복 시나리오 ID는 거부한다. `crlf-split`은 CRLF에서만 사용한다.

### 기본 시나리오

| ID | 분할 방식·가상 공백 |
| --- | --- |
| `lf-whole` · `crlf-whole` | 전체 전송 바이트를 한 청크로 전달 |
| `lf-boundaries` · `crlf-boundaries` | 헤더 중간·헤더 끝, 첫 데이터의 시각 숫자 중간(두 자리 이상일 때)·첫 쉼표 앞/뒤·행 구분자 앞/뒤에서 분할 |
| `lf-fixed` · `crlf-fixed` | 7바이트씩 분할 |
| `lf-multiline` · `crlf-multiline` | 완성 행 3개씩 묶음 전달 |
| `lf-gap` · `crlf-gap` | 완성 행 1개씩 전달, 인덱스 2 청크 뒤에 가상 250ms 공백 한 번 |
| `crlf-between` | 모든 행 구분자의 CR과 LF 사이에서 분할 |

청크 분할은 CSV 숫자·헤더·행 순서를 바꾸지 않는다. `lineEnding`만 전송용 행 구분자를 정한다. 원본 바이트와 행 구분자 변환 후 바이트를 별도 해시로 추적한다.

`atMs`는 첫 전달을 0ms로 두는 **가상 시각**이다. 공백 전에는 0, 지정 공백 뒤의 청크는 누적 공백만큼 증가한다. `gapAfterChunk: 2`는 세 번째 청크와 네 번째 청크 사이를 뜻한다. 실제 타이머·`sleep`·벽시계를 사용하지 않으므로 도구 실행 시간은 `virtualDurationMs`와 무관하다. 250ms는 시험 입력값이며 제품의 `no_data` 임계값·타임아웃·성능 기준을 확정하지 않는다.

## API와 전송 계획

| API | 입력·결과 |
| --- | --- |
| `createTransferPlan(csv, normalConfig, scenario)` | CSV `Buffer` 또는 문자열·정상 설정·시나리오로 전송 계획 생성 |
| `createByteTransferPlan(csv, scenario, {boundaryLineNumber = 2} = {})` | 원시 LF CSV를 행·열 보정 없이 분할. 오류 자료의 설명·빈 행·잘못된 열도 보존하며 경계 분할 대상 행을 지정 |
| `loadTransferSuite(configPath)` | 모음 설정과 입력 파일을 동기로 읽어 CLI와 같은 `{schemaVersion,scope,productCoreInvoked,plans}` 객체 반환 |
| `await replayTransfer(plan, onChunk)` | 계획 검증 뒤 `await onChunk(bytes, metadata)`를 순서대로 호출하고 `summary` 반환. 실제 대기 없이 가상 시각 유지 |

콜백의 `bytes`는 해당 청크의 `Buffer`, `metadata`는 `{index,offset,byteLength,atMs}`다. 비동기 콜백도 앞 청크의 완료 뒤 다음 청크를 받는다. 계획이 잘못되면 첫 콜백 전에 거부하며 콜백 오류는 호출자에게 전달한다.

53번의 [센서 회귀시험 준비](../regression/README.md)는 원시 전송 API로 정상·오류 자료를 함께 준비한다. 원시 계획은 `fixture` 대신 `boundaryLineNumber`를 가지며 기존 정상 입력 API의 결과 형식은 유지한다. 이 API도 제품 파서나 수신 버퍼를 호출하지 않는다.

`replayTransfer`는 실제 직렬 송신기가 아니다. 시험의 모의 수신기 또는 후속 제품 어댑터로 바이트를 전달할 때 사용한다. 가상 공백으로 제품의 시간 경과 처리를 확인하려면 후속 시험에서 가상 시계·타이머 경계를 연결해야 한다.

각 계획은 다음 정보를 가진다.

| 필드 | 내용·비교 목적 |
| --- | --- |
| `schemaVersion`, `source`, `scope`, `productCoreInvoked` | `1`, `synthetic`, `mock-transfer`, `false`. 합성 전송 계획임을 명시 |
| `fixture` | `channelCount,frames,columns`. 채널·데이터 행·열 수 |
| `scenario` | 적용한 시나리오 설정 |
| `original` | 입력 CSV 원본의 `byteLength,sha256` |
| `transmission` | 행 구분자 적용 후 `byteLength,sha256,dataBase64` |
| `chunks[]` | 순서대로 `index,offset,byteLength,atMs,dataBase64`. 오프셋·길이는 문자 수가 아닌 바이트 수 |
| `summary` | `chunkCount,gapCount,virtualDurationMs` |
| `inputs` | 모음 로더가 만든 계획에만 `csv,config,expected` 입력 경로 추가 |

`transmission.dataBase64`를 복원한 바이트와 모든 `chunks[].dataBase64`를 순서대로 복원·이어 붙인 바이트가 같아야 한다. 각 청크의 `offset`과 `byteLength`로 누락·중복·순서 변경을 확인한다. LF·CRLF 변환 후에는 원본 SHA-256과 전송 SHA-256을 혼동하지 않는다. 원본 해시는 고정 입력 보존, 전송 해시는 실제 재현 바이트 식별에 사용한다.

값 검증은 [정상 입력의 기대 결과](README.md#기대-결과와-기존-파서에-연결하기)를 따른다. 전송 도구의 바이트 보존과 제품 파서의 숫자·채널 해석은 서로 다른 검증 대상이다. 정상 자료의 `ok`는 legacy 파서 의미이며 실제 읽기 성공 보고·품질 합격이 아니다. 코어의 `csv` 프로필에서 `read_ok: null`, 실패 의심과 품질 미평가를 구분한다.

## 제품 연결과 후속

현재 [PC 코어](../../pc/README.md)에는 감지 모듈만 있다. [SensorFrame.from_message()](../../pc/core/detection/model.py)는 이미 파싱·축 변환된 메시지 객체를 감지 입력으로 바꾸며 바이트나 CSV 행을 받지 않는다. [코어 인터페이스 7절](../../docs/architecture/코어-인터페이스.md#7-구현자가-맞출-모듈-계약)의 `pc/core/sensor/`는 예정 위치이며, 제품 수신 어댑터의 클래스·함수 이름은 확정하지 않는다.

후속 [S15P31C105-53](https://example.invalid/internal)은 PC 담당자와 실제 입력 경계를 합의한 뒤 다음을 연결한다.

1. `replayTransfer`의 원시 청크를 **바이트 입력 → 행 복원 → 프로필 확인·CSV 검증 → 센서 메시지** 경계에 주입한다. 완성 행이나 메시지 객체만 넣는 시험으로 분할 수신 검증을 대신하지 않는다.
2. 헤더에서 프로필·N을 확인하고, 완성 프레임 수신 후 기대 시각·채널·원시 필드·순서를 [정상 기대값](../../tests/fixtures/sensor-csv/normal-8ch.expected.json)과 대조한다. 헤더·프로필 판별과 공통 메시지의 시각을 별도 확인한다.
3. 불완전 행은 다음 청크까지 보존하고 한 청크의 여러 행을 처리하는지 확인한다. LF·CRLF·CR/LF 사이 분할과 공백 뒤 재개를 같은 숫자 기대값으로 비교한다.
4. 수신 공백의 가상 시각을 제품의 시간 경과 경계에 연결한다. `no_data` 기준·유효 기한·감지 초기화는 [코어 인터페이스의 미정 항목](../../docs/architecture/코어-인터페이스.md#8-구현-전에-합의할-것)을 따라 별도 합의하며 이 도구에서 정하지 않는다.

연결 책임은 [통신 구조 3절](../../docs/architecture/통신-구조.md#3-pc-제어-코어), 프로필·필드 의미는 데이터 형식 2절을 따른다. 제품 입력 경계 확인과 담당자 합의를 -53의 연결 조건으로 남긴다. 오류 자료의 미합의 수용 정책은 [오류 CSV 안내](error-csv.md#기대값-버전과-정책-상태)에 별도 표시한다.

## 검증 명령과 범위

```bash
node --check tools/test-input/csv-transfer.mjs
node --check tools/test-input/csv-transfer.test.mjs
node --test tools/test-input/csv-transfer.test.mjs
node tools/verify-harness.mjs
```

도구 회귀시험은 전송 계획·청크 재결합·행 구분자·가상 공백·원본 해시·동적 행/열 수·결정적인 출력과 입력 파일 보존을 확인한다. 제품 파서 호출, 실제 시리얼 수신 안정성·장치 시간·지연 성능·감지/보정 동작·Electron 실행은 모의 전송 도구의 통과 범위에 포함되지 않는다.

## 로컬 검증 기록

2026-10-25, Linux·Node.js v24.22.1·npm 11.19.1. 기준 `origin/develop c5ce118`, 별도 worktree의 `feature/S15P31C105-49-test-csv-transfer`에서 확인했다.

- 새 도구·시험의 구문 검사 통과. Node 회귀시험 **40개 통과**, 실패·건너뜀 0. 1·4·8채널 전송·재조합, 8채널 41열·11행·CH7, 모든 CR/LF 사이 분할, 다중 행, 정확한 공백 위치, 비동기 콜백 순서·오류 전파·Buffer 격리, 잘못된 설정·손상 계획, 다른 작업 디렉터리의 CLI 재현을 포함한다.
- 잠금 파일·ESLint 설정이 동일한 기존 검사용 의존성을 재사용해 새 JavaScript 2개 파일의 ESLint를 통과했다. 기존 생성기·고정 CSV·원시 기대값·제품 코드는 변경하지 않았다.
- 문서 검사기의 의존성은 잠금 파일 기준으로 설치했다. 전체 문서 검사 **90문서·809상대 링크·오류 0**. 기존 문서의 길이 알림 12건은 별도 구조·회의 원본에 관한 것으로 이 변경에서 분할하지 않았다. 새 전송 안내와 기존 입력 안내는 길이 기준 아래다.
- 일반 sandbox에서는 Node의 자식 프로세스 실행이 제한돼 CLI 시험·Git 기반 문서 검색이 실패했다. 승인된 동일 명령으로 전체 시험과 문서 검사를 다시 실행한 결과가 위 수치다.
- 독립 코드 검토에서 중요한 결함은 발견되지 않았다. 팀의 비작성자 MR 리뷰·병합과 PC 담당자의 실제 입력 경계 합의는 남아 있으며, 이 결과만으로 Jira를 완료하지 않는다.
