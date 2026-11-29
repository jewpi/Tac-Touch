# 센서 CSV 시험 입력

정상 입력은 S15P31C105-47, [오류 입력](error-csv.md)은 S15P31C105-48, [모의 전송](csv-transfer.md)은 S15P31C105-49다. 제공 1·4채널 CSV와 초기 구성인 8채널 CSV의 합성 입력을 만들고, 전송 도구로 LF·CRLF·분할·묶음·가상 수신 공백을 재현한다. 시각·채널·원시 값을 반복 비교하는 자료이며, 장비 없이 사용할 수 있다.

- 기준: 단일 채널 펌웨어의 `printCsvHeader/printCsvRow`, 4채널 펌웨어의 `printCsvHeader/printSensorFields/printCsvRow`.
- 8채널 기준: 데이터 형식 1·2·6.2절. 2026-10-23 회의의 MCU 1대·MUX 2개·총 8채널 합의를 반영한다. `csv`는 `time_ms` 뒤에 채널별 5필드를 반복하므로 8채널은 41열이다. 8채널 펌웨어의 실제 출력·배선·스캔 속도는 미검증이다.
- 호환성 참조: [legacy parseLine](../../dashboard/legacy/app/src/shared/protocol.ts). 현재 GUI 입력기·향후 Python 코어와 구분한다. 이 도구는 제품 파서·시리얼 수신·GUI 시연 코드를 변경하지 않는다.
- 출처: 모든 동봉 CSV는 **합성 데이터**다. 여기서 정상은 제공 CSV 형식에 맞고 읽기 실패 대체값이 없다는 뜻이다. IQA 품질 임계값, 실제 미끄러짐·재질·보정량의 정답이나 실물 성능을 뜻하지 않는다.
- 실행 환경: 저장소 PC 앱과 같은 Node.js 24 이상. 생성기는 Node 내장 모듈만 사용한다. 생성만 할 때는 앱 의존성 설치가 필요 없다.

## 생성

아래 명령은 저장소 루트에서 실행한다. 출력은 지정한 접두사의 `.csv`, `.expected.json` 두 파일이다. 같은 경로의 기존 출력은 덮어쓰므로 비교할 두 실행에는 서로 다른 접두사를 지정한다.

두 파일을 임시 저장한 뒤 교체한다. 쓰기·교체가 실패하면 기존 파일을 복원하고 오류로 종료한다. 복원도 실패하면 백업 디렉터리를 보존하고 오류에 그 경로를 남긴다. 출력 대상의 디렉터리·심볼릭 링크와 입력 설정을 덮어쓰는 경로는 교체 전에 거부한다. 이 복원은 처리 가능한 파일 오류에 대한 동작이며 프로세스 강제 종료·전원 차단 시 두 파일의 동시 교체를 보장하지 않는다.

```powershell
node tools/test-input/generate-normal-csv.mjs --config tests/fixtures/sensor-csv/normal-1ch.config.json --out dashboard/recordings/test-input/run-1/normal-1ch
node tools/test-input/generate-normal-csv.mjs --config tests/fixtures/sensor-csv/normal-4ch.config.json --out dashboard/recordings/test-input/run-1/normal-4ch
node tools/test-input/generate-normal-csv.mjs --config tests/fixtures/sensor-csv/normal-8ch.config.json --out dashboard/recordings/test-input/run-1/normal-8ch
```

`dashboard/recordings/`는 기존 Git 제외 출력 위치다. 검토·공유할 작은 고정 예제는 [tests/fixtures/sensor-csv](../../tests/fixtures/sensor-csv/)에 따로 보관한다.

| 파일 | 용도 |
| --- | --- |
| `normal-1ch.config.json`, `normal-4ch.config.json` | 생성 설정. 기존 예제 모두 8행·1000ms 시작·10ms 간격 |
| `normal-1ch.csv`, `normal-4ch.csv`와 각각의 `.expected.json` | 기존 6열·21열 예제와 기대값. 기존 파일의 바이트를 보존 |
| `normal-8ch.config.json` | 11행·1000ms 시작·10ms 간격. CH0~CH7 단독 변화까지 포함 |
| [normal-8ch.csv](../../tests/fixtures/sensor-csv/normal-8ch.csv) · [기대값](../../tests/fixtures/sensor-csv/normal-8ch.expected.json) | 41열 헤더·숫자 행, 합성 출처·설정·시각·전체 채널 기대값 |

동봉 예제를 재생성하려면 `--out`에 해당 예제의 접두사 `tests/fixtures/sensor-csv/normal-1ch`, `normal-4ch` 또는 `normal-8ch`를 지정한다. 설정을 바꾸면 변경된 CSV·기대 결과를 함께 검토한다.

## 설정과 패턴

설정 파일은 아래 네 숫자 필드를 모두 가진 JSON 객체다. 알 수 없는 필드·지원하지 않는 값은 오류로 종료한다.

| 필드 | 허용 값·의미 |
| --- | --- |
| `channelCount` | `1`~`8`의 정수. N채널 `csv` 형식으로 생성. 이 도구의 초기 시험 범위이며 전송 규격의 최대 채널 수가 아님 |
| `frames` | `1`~`10000`의 정수. 헤더를 제외한 숫자 행 수 |
| `startTimeMs` | `0`~`4294967295`의 정수. 첫 행의 장치 시각 |
| `intervalMs` | `1`~`4294967295`의 정수. 숫자 행 사이 장치 시각 증가량 |

마지막 시각이 uint32 범위를 넘는 설정은 거부한다. 이 정상 입력에는 시간 역행·랩어라운드·수신 공백을 넣지 않는다. 예제의 10ms는 생성 간격 설정이며 실측 수집 주기나 성능 합격 기준이 아니다.

한 주기는 N+3행이다. 단일·4·8채널은 각각 4·7·11행을 주기로 반복하며 `frames`에서 자른다. 전체 채널의 단독 변화를 확인할 때는 `frames`를 N+3 이상으로 지정한다.

1. 모든 채널의 `dx=0, dy=0`.
2. 모든 채널이 양수 이동. 채널 인덱스를 `c`라 하면 `dx=3(c+1)`, `dy=5(c+1)`.
3. 모든 채널이 음수 이동. `dx=-7(c+1)`, `dy=-11(c+1)`.
4. 채널 0부터 하나씩 단독 변화. 해당 채널만 `dx=13(c+1)`, `dy=-17(c+1)`이며 나머지는 이동량 0.

모든 행에서 채널별 `frame_avg=140+c`, `shutter=36+c`, `iqa=120+c`다. 이는 열·채널 혼동을 확인하기 위한 합성 상수다. 정상적인 이동량 0도 품질 필드는 유지해 읽기 실패 패턴 `0,0,0,0,255`와 구분한다.

8채널의 출력 순서는 CH0~CH7이다. 데이터 형식 문서의 CH0~3 왼쪽·CH4~7 오른쪽은 배치안이며 실제 위치·MUX 주소·축 부호는 확인 전이다. CSV와 기대값은 원시 `dx/dy`를 그대로 보존한다. 좌우 배치·축 변환은 코어의 배치 정보와 센서 어댑터가 담당한다.

시각은 `startTimeMs + 행 인덱스 × intervalMs`로만 계산한다. 난수·PC 현재 시각·실행 속도를 사용하지 않으므로 같은 설정이면 CSV와 기대 결과의 바이트가 동일하다. 정상 생성기의 출력 파일은 UTF-8·LF·마지막 개행을 사용한다. 개행 변환·청크 분할·가상 도착 시각 재현은 별도 [모의 전송 도구](csv-transfer.md)가 담당한다. 실제 직렬 송수신은 두 도구의 범위가 아니다.

## 기대 결과와 기존 파서에 연결하기

기대 결과 JSON의 `schemaVersion: 1`은 이 시험 자료의 버전이며 장비 통신 규격이 아니다. `source`는 `synthetic`, `config`는 생성 설정, `frames`는 `{ timeMs, channels }` 배열이다. 각 채널은 `dx`, `dy`, `frameAvg`, `shutter`, `iqa`, `ok`를 가진다. 기존 1·4채널과 같은 구조를 8채널에서도 유지한다.

`ok: true`는 **legacy 파서에서 실패 의심 조합이 아니라는 뜻**이다. 장치가 읽기 성공을 보고했거나 품질이 양호하다는 뜻이 아니다. 데이터 형식의 `csv` 프로필은 읽기 상태를 전송하지 않아 `read_ok: null`이고, `(0,0,0,0,255)` 조합만 `suspect_fail: true`로 표시한다. 품질 기준이 없으면 `quality_state: not_evaluated`다. 이 기대값 JSON은 코어의 `sensor/frame` 메시지와 별도 형식이다.

CSV에는 센서 연결 식별자나 기대값 열을 추가하지 않는다. `A/B`는 기존 API처럼 수신 경로에서 전달한다. 시험에서는 파일의 완성 행을 `parseLine('A', row)` 또는 `parseLine('B', row)`에 넣고 다음을 확인한다.

1. 헤더는 `null`로 무시한다.
2. 각 숫자 행은 `type: 'frame'`이며, 연결 식별자와 해당 행의 기대 시각·채널 배열이 일치한다.
3. 모든 채널의 다섯 원시 필드·순서·읽기 실패 여부를 비교한다.

이는 legacy 파서의 호환성 검사다. 새 센서 어댑터의 헤더·프로필 판별이나 GUI 표시·코어 연동을 검증한 결과가 아니다. 새 코어는 헤더에서 N과 프로필을 확인해야 한다. 예를 들어 `csv` 5채널과 `ext1` 4채널은 모두 26열이므로 열 수만으로 구분할 수 없다. Python 코어에서도 같은 CSV·원시 기대값을 재사용하는 회귀시험은 후속 작업에서 연결한다.

생성기는 제품 파서를 가져오지 않고, 합성 시나리오의 명명된 필드로 기대 결과를 만든다. 검증 시험에는 펌웨어 헤더 대조와 별도로 직접 작성한 CSV 행·기대 객체도 넣어 생성기와 기대 결과가 같은 실수를 공유하는 경우를 점검한다.

## 검증 명령과 범위

저장소 루트에서:

```powershell
node --check tools/test-input/generate-normal-csv.mjs
node --test tools/test-input/generate-normal-csv.test.mjs
npm --prefix dashboard/legacy/app test -- tests/normalCsv.test.mjs
npm --prefix dashboard/legacy/app run check
node dashboard/legacy/app/node_modules/eslint/bin/eslint.js --config dashboard/legacy/app/eslint.config.mjs --global process --global console tools/test-input/generate-normal-csv.mjs tools/test-input/generate-normal-csv.test.mjs dashboard/legacy/app/tests/normalCsv.test.mjs
git diff --check
```

파서 시험은 기존 Vitest를 사용하며 [normalCsv.test.mjs](../../dashboard/legacy/app/tests/normalCsv.test.mjs)에 있다. 1·4·8채널의 동봉 자료 재생성 일치, 별도 CLI 2회 바이트 비교, 공백이 있는 출력 경로, 헤더·열 수·시각·부호·채널 격리와 legacy 파서의 전체 필드를 확인한다. 1·4채널은 제공 펌웨어 헤더와 대조하고, 8채널은 문서의 필드 순서와 직접 작성한 독립 기대값으로 CH7의 마지막 단독 변화까지 대조한다. 2·3·5·6·7채널도 설정에 따라 생성되는지 확인한다.

[CLI 파일 저장 회귀시험](generate-normal-csv.test.mjs)은 Node 내장 시험 도구로 따로 실행한다. 기존 파일 교체, 디렉터리·심볼릭 링크 거부, 입력 설정 보호, 쓰기·교체 실패 복원과 복원 실패 시 백업 보존을 확인하며 legacy 앱 의존성이 필요 없다.

오류 입력은 [오류 CSV 안내](error-csv.md)에서 생성한다. [모의 전송 안내](csv-transfer.md)는 `S15P31C105-49`의 CLI·API·설정·전송 바이트·가상 시각과 제품 미연결 범위를 설명한다. 제품 입력 경계와 같은 입력을 대조하는 범용 회귀시험 실행기는 `S15P31C105-53`에서 연결한다. 실제 장비 연동·감지 성능·보정 동작은 실물 데이터와 별도 근거로 검증한다.

리뷰 후속 배분: -48의 [오류 모음](error-csv.md)은 이동량 -2048/2047·품질 필드 0/255와 N채널 오류·복구를 포함한다. -49의 [전송 도구](csv-transfer.md)는 CRLF를 포함한 모의 전달을, -53은 Python 코어의 실제 시험 주입 경계 합의와 동일 입력 회귀시험을 다룬다. 오류 모음의 미합의 정책은 별도로 표시하며 고정 예제는 LF로 유지한다.

## 로컬 검증 기록

2026-10-19, Windows·Node.js v24.21.0·npm 11.19.0, 기준 `origin/develop cbf8cdd`에서 확인했다.

- `npm run check`: 타입 검사·기존 `src` lint 통과, Vitest 4개 파일·40개 시험 통과. 이 중 정상 CSV 시험은 20개다.
- 위 별도 ESLint 명령으로 기본 `src` 검사 범위 밖의 생성기와 새 시험 파일도 확인했다. 생성기 `node --check` 통과.
- 두 CLI 실행의 CSV·기대 결과 바이트 일치와 동봉 예제 재생성 일치는 정상 CSV 시험에 포함한다.
- 하드웨어·직렬 포트·실제 미끄러짐 정답·보정 동작은 실행하지 않았다. 이 기록은 정상 입력·기존 파서의 로컬 검증 근거다.

2026-10-23, Linux·Node.js v24.22.1·npm 11.19.1, MR !30의 `1b500be`에 `origin/develop 36b2c8c`를 통합한 별도 워크트리에서 8채널 확장을 확인했다.

- `npm --prefix dashboard/legacy/app run check`: 타입 검사·src lint 통과, Vitest 5파일·64개 통과. 정상 CSV 시험은 37개이며 8채널의 11행·41열·전체 단독 변화와 A/B 입력, CLI 2회 바이트 비교를 포함한다.
- 생성기·시험 파일의 `node --check`와 별도 ESLint 통과. 잠금 파일이 동일한 기존 검사용 의존성을 재사용했다.
- 별도 Python 자료 대조로 1·4·8채널의 모든 숫자 셀·값 범위·장치 시각·LF와 기대값 일치를 확인했다. 기존 1·4채널 설정·CSV·기대값 6파일은 SHA-256이 변경 전과 같다. Python 코어를 실행한 검사는 아니다.
- 전체 문서 검사: 79문서·630상대 링크·오류 0. 기존 상위 문서의 길이 알림 8건은 이 작업의 생성기·시험 안내와 책임이 달라 유지했다.
- 실기기 출력 대조, 시리얼·CRLF·분할 수신, Python 코어 연동과 Electron 실행은 미검증이다.

2026-10-23 추가 검토: 기존 47번 워크트리의 `aa491d0`을 MR !30 리뷰와 데이터 형식 문서에 대조했다. 최신 원격 `develop be6fb18`의 데이터 형식도 로컬 문서와 동일했다.

- 8채널 41열·11행·CH7 단독 변화, 기존 1·4채널 자료 보존과 legacy `ok` 의미 설명을 확인했다. 경계값·CRLF·Python 연동은 위 후속 배분을 유지한다.
- JSON 저장 실패 때 기존 CSV만 덮어쓰는 문제를 재현하고 두 파일 준비·교체·실패 복원으로 수정했다. 설정 파일과 출력 경로가 겹치는 경우도 교체 전에 거부한다.
- Node CLI 회귀시험 12개 통과(건너뜀 0). 별도로 legacy 타입 검사·src lint·Vitest 64개, 생성기·새 시험의 구문 검사·ESLint 통과. 고정 자료 파일은 변경하지 않았다.
- 전체 문서 검사: 79문서·631상대 링크·오류 0, 기존 길이 알림 8건. 장비·Python 코어 실행이나 전송 성능을 검증한 결과는 아니다.
