# 원본 바이트와 수신 청크 기록

관련 작업: S15P31C105-51. [50번 시험 준비 세션](README.md) 아래에 원본 바이트·청크 경계·수신 시각을 함께 저장하고 다시 검사한다. **현재 구현은 파일 입력, 비동기 바이트 스트림, 기존 수신기가 제공할 디코딩 전 입력 경계**다. 새 시리얼 포트·제품 CSV 파서·행 버퍼·공통 메시지 생산자는 구현하지 않는다.

Node.js 24 이상과 내장 모듈만 사용한다. 모의/파일 입력의 저장 성공은 실물 수신·제품 파싱·지연 성능의 검증 결과가 아니다. 바이트를 문자열·CSV 행으로 바꾸지 않으므로 CRLF·불완전 행·숫자가 아닌 필드·UTF-8이 아닌 바이트도 그대로 보존한다.

## 파일 입력으로 실행

저장소 루트에서 50번 설정으로 먼저 **진행 중인** 시험 세션을 만든다. 출력은 기존 Git 제외 위치인 `dashboard/recordings/test-sessions/`를 권장한다.

```bash
node tools/capture/session-cli.mjs create --config tests/fixtures/capture/session-synthetic-1ch.json --out dashboard/recordings/test-sessions
node tools/capture/raw-capture-cli.mjs capture-file --session "생성된-시험-세션-directory" --input tests/fixtures/sensor-csv/normal-1ch.csv --device fixture-1ch --chunk-bytes 7
node tools/capture/raw-capture-cli.mjs read --recording "수집-결과의-directory"
```

첫 응답의 `directory`를 `--session`, 수집 응답의 `directory`를 `--recording`에 넣는다. 4채널 예제는 새 세션의 설정을 `session-synthetic-4ch.json`, 입력을 `normal-4ch.csv`, 장치를 `fixture-4ch`로 함께 바꾼다. 예제는 고정 합성 파일을 복사하는 시험이며 장비를 연결하지 않는다.

- `capture-file`의 `--chunk-bytes` 기본값은 **4096**이며 허용 범위는 1~16,777,216 정수다. 파일 스트림의 청크 크기를 정할 뿐 제품의 수신 크기를 측정한 값이 아니다.
- 한 녹화는 세션에 선언된 **장치 하나**를 선택한다. 선택한 장치의 `source,source_profile`이 `null`이면 그대로 저장하며 파일 내용으로 추정하지 않는다.
- 성공 시 표준 출력은 `{scope: test-raw-capture,status: completed,...}`이고, `read`는 `status: verified`, `verified: true`다. 둘 다 `directory,manifest,rawPath,indexPath`를 포함하며 종료 코드는 `0`이다.
- 52번부터 정상 수집 반환에 `captureResult,resultPath`를 추가한다. 별도 `read-result --recording <directory>`는 수집 결과·파일 크기 관측치를 조회하며 정상 원본 해시 검증과 구분한다.
- 실패 시 표준 오류 JSON의 `error`에 `code,message`와 해당하면 `directory,recordingSaved,cleanupErrors,captureResult,resultPath,resultSaved,recordingCompleted,resultSaveError`를 담고 종료 코드 `2`로 끝낸다. 원본 전체나 청크 목록을 응답에 넣지 않는다.

## 파일과 식별자

```text
시험 세션 디렉터리/
  metadata.json
  recordings/
    <recording_id UUID>/
      recording.json
      raw.bin
      chunks.ndjson
      capture-result.json
```

50번의 `metadata.json`은 변경하지 않는다. `test_session_id`는 부모 시험 세션에서, 확인된 `core_session`은 부모의 값 또는 `null`에서 가져온다. 원본 저장 구간의 `recording_id`는 별도의 UUID v4이며 디렉터리 이름과 일치해야 한다. 이 시험용 저장 구조가 제품의 코어 `session`·제품 기록기·공통 메시지를 재정의하지 않는다.

| 파일·주요 필드 | 의미 |
| --- | --- |
| `raw.bin` | 받은 바이트를 도착 순서대로 연결한 원본. 개행·디코딩·열 보정 없음 |
| `chunks.ndjson` | 전달 한 번당 JSON 한 행. `recording_id,test_session_id,clock_domain,chunk_index,byte_offset,byte_length,received_at,received_monotonic_us,elapsed_us` |
| [capture-result.json 안내](capture-result.md) | 52번의 수집 상태·오류·관측 통계. 원본 manifest의 완료·무결성 판정을 대신하지 않음 |
| `recording.json` | `schemaVersion: 1`, `scope: test-raw-capture`, `status`, 세션/녹화 식별자와 아래 조건·무결성 정보 |
| `device` | 부모 세션에서 고른 `device_key,source,source_profile` |
| `input` | `kind: file/mock-stream/receiver-adapter`, `reference`. 파일 기본 참조는 입력의 절대 경로 |
| `clock` | `domain,description,unit: us,timing_point` |
| `recording_started_at`, `recording_started_monotonic_us` | raw/index writer를 모두 연 뒤 기록한 실제 저장 시작 경계 |
| `recording_ended_at`, `recording_ended_monotonic_us` | 두 writer를 정상적으로 닫은 뒤의 종료 경계 |
| `files` | `raw: raw.bin`, `index: chunks.ndjson` |
| `integrity` | `byte_length,chunk_count,sha256,index_sha256`. 원본과 index의 해시를 별도 기록 |
| `writers_closed` | 정상 종료 때만 `true`. 종료 경계·최종 무결성 정보를 갖춘 `completed` 상태와 함께 확인 |

처음에는 `status: recording`, 종료 시각·해시는 `null`, `writers_closed: false`다. 정상 EOF 뒤 두 writer를 닫고 최종 manifest를 임시 파일에서 rename으로 교체한 뒤에만 `completed`로 반환한다. 입력이 처음부터 EOF면 바이트·청크 수 0으로 완료할 수 있다. **0바이트 전달은 EOF가 아니며** 바이트 수는 늘리지 않아도 청크 index 한 행과 시각·순서는 남긴다.

녹화가 끝난 시험 세션에는 새 녹화를 추가할 수 있다. 시험 전체를 마칠 때는 50번 `session-cli.mjs finish --session "시험-세션-directory"`를 별도로 실행하며, 그 뒤에도 완료 녹화의 읽기 검증은 가능하다.

## 시각의 의미

- `received_at`과 시작/종료의 `*_at`은 UTC 오프셋을 포함한 ISO 8601 벽시계 시각이다. 기본은 UTC `Z`이며 OS 시각 조정에 따른 역행을 허용한다.
- `received_monotonic_us`와 시작/종료 단조 시각은 동일한 `clock.domain` 안의 **μs 안전한 정수**다. 수신 단조 시각은 시작 이후 비감소 순서여야 하고 종료는 마지막 수신보다 이르면 안 된다. `elapsed_us`는 수신 단조 시각에서 해당 녹화의 시작 단조 시각을 뺀 값이다.
- 기본 시계는 `process.hrtime.bigint()/1000`을 사용하며 절대 원점은 의미가 없다. 다른 domain·프로세스·장치 시각과 직접 빼지 않는다. 벽시계 역행도 단조 경과와 별도로 보존한다.
- 파일·모의 스트림은 `timing_point: collector-observed`다. 수집기가 각 바이트 전달을 받아 처리하는 시각이며 파일의 과거 실물 도착 시각이 아니다. 파일 읽기·대기·쓰기 속도의 영향을 받으므로 실제 시리얼 지연으로 해석하지 않는다.
- 기존 수신기 연결은 `timing_point: adapter-received`다. 수신기가 **디코딩 전 바이트와 원래 수신 시각**을 제공해야 한다. 녹화 시작/종료에 사용하는 `clock.now()`도 같은 domain이어야 한다. 이미 시작 전 도착한 버퍼의 시각을 새 시각으로 꾸며 넣지 않는다.

청크가 CSV 프레임 한 개와 일치한다는 보장은 없다. 이 시각을 제품 메시지의 완성 프레임 `t_host_us`나 장치 `time_ms/t_device_ms`로 복사하지 않는다. 시간 경계의 정본은 데이터 형식과 합의한 수신 API다.

## 라이브러리 연결

공개 함수는 [raw-capture.mjs](raw-capture.mjs)에서 가져온다. `captureRawStream(sessionDirectory, input, options)`, `captureRawFile(sessionDirectory, inputPath, options)`, `readRawCapture(recordingDirectory)`는 모두 비동기다. 파일·스트림 수집은 `{directory,manifest,rawPath,indexPath}`와 52번의 `{captureResult,resultPath}`를 반환한다. 기존 원본 읽기 검증은 원본 경로·manifest와 `verified: true`를 반환하며 결과 파일 조회는 별도 `readCaptureResult(recordingDirectory)`로 수행한다.

`input`은 `Buffer` 또는 `Uint8Array`를 전달하는 async iterable이다. 디코딩한 문자열은 거부한다. 최소 `options.deviceKey`가 필요하며 `inputKind` 기본값은 `mock-stream`, `inputReference` 기본값은 `null`이다. 전체 입력을 배열로 모으지 않고 한 전달씩 복사·기록하며, 메모리는 입력의 최대 청크 크기에 영향을 받는다.

```javascript
import { Buffer } from 'node:buffer'
import { captureRawStream } from './tools/capture/raw-capture.mjs'

async function* mockBytes() {
  yield Buffer.from('time_ms,dx\n1000,')
  yield Buffer.from([0x33, 0x0d, 0x0a, 0xff])
  yield Buffer.alloc(0)
}
await captureRawStream(sessionDirectory, mockBytes(), {
  deviceKey: 'fixture-1ch', inputKind: 'mock-stream',
  inputReference: 'synthetic byte example'
})
```

위 `sessionDirectory`에는 앞에서 만든 시험 세션 경로를 넣는다. 다음 `stampedInput`과 `sameDomainClock`은 실제 수신 API가 제공해야 하는 값의 자리다. 새 포트나 수신 대역을 만드는 예제가 아니다.

```javascript
// stampedInput의 각 전달: {bytes, received_at, received_monotonic_us}
// sameDomainClock: {domain, description, now: () => 같은 구조의 시각 객체}
await captureRawStream(sessionDirectory, stampedInput, {
  deviceKey: 'fixture-1ch', inputKind: 'receiver-adapter',
  timingPoint: 'adapter-received', clock: sameDomainClock
})
```

`clock.now()`는 동기 함수이며 `{received_at,received_monotonic_us}`를 반환한다. `adapter-received`에서는 명시적 같은 domain 시계가 필수다. `inputKind`와 `timingPoint` 조합이 맞지 않으면 거부한다. `recordingId` 옵션으로 UUID를 지정할 수 있지만 기존 녹화 디렉터리는 덮어쓰지 않는다.

## 읽기 검증과 실패 경계

[readRawCapture](raw-capture-read.mjs)는 완료·writer 종료, 디렉터리 UUID, 부모 시험/코어 식별자와 장치 대응을 확인한다. 원본·index의 SHA-256과 총계, index의 순번·연속 바이트 오프셋·시계 domain·단조 시각 범위·마지막 LF까지 스트림으로 대조한다. 원본/청크 전체 배열을 만들지 않고 64KiB 단위로 읽으며 index 한 행은 최대 64KiB로 제한한다. `verified`는 저장 파일의 자기 일관성 검증이며 실제 입력 출처와 CSV 내용의 유효성은 별도로 확인한다.

- 세션의 `.metadata.lock`을 50번 `finish`와 공유한다. 수집 중의 세션 종료·다른 수집은 `session_busy`로 거부하고 완료 뒤 잠금을 해제한다. 이미 끝난 시험 세션에는 녹화하지 않는다.
- 녹화 디렉터리와 raw/index는 배타적으로 만든다. 기존 완료·부분 기록 모두 덮어쓰지 않는다. 입력·쓰기·닫기·시계 검사 오류가 나면 수집을 중단하고, 소유한 핸들만 정리한다.
- 이미 생긴 부분 파일·manifest·디렉터리는 남겨 두며 이전 상태로 복원하거나 자동 재개하지 않는다. `recording` 상태나 해시·길이·index가 맞지 않는 자료를 정상 읽기 완료로 반환하지 않는다. 52번은 별도 결과 파일로 중단 원인·쓰기 실패와 바이트/조각/공백 통계를 연결한다. 자동 재연결·재개·부분 파일 복구는 구현하지 않는다.
- 완료 저장 뒤 잠금 정리만 실패하면 `capture_cleanup_failed`, `recordingSaved: true`, `directory,cleanupErrors`를 반환한다. 50번의 `metadataSaved`와 구분한다. 다시 읽어 완료 여부를 확인한 뒤 진행 중인 작업과 잠금을 수동 점검한다. 최초 실패와 정리 실패가 함께 있으면 최초 오류와 `cleanupErrors`를 함께 보존한다.
- 파일 닫힘과 rename은 전원 차단에서 디스크 영구 저장까지 보장하지 않는다. 실물 수신·제품 파서 연결·장비·실측 지연 검증은 별도로 수행한다.

수집 중 전달받은 오류는 원본 객체를 수정하지 않는 새 `Error`로 전달한다. 라이브러리 호출자는 `error.cause`에서 원래 오류 또는 throw 값을 확인한다. 원본 Error의 `name,message,stack,code`를 보존하고 `directory,cleanupErrors` 등 수집 진단은 새 객체에만 추가한다. CLI는 기존 오류 코드·메시지·수집 진단 JSON을 유지하며 원본 `cause` 전체를 직렬화하지 않는다.

## 검증과 작업 기준

```bash
node --test tools/capture/raw-capture.test.mjs
node tools/verify-harness.mjs
```

2026-10-25, Linux·Node.js v24.22.1, 합성 자료만 사용한 로컬 검증에서 원본 수집 회귀 **23개 통과, 실패·건너뜀 0**을 확인했다. 1·4·8채널 원본 바이트·청크 오프셋, CRLF·비 UTF-8·잘린 행, 빈 입력·0바이트 전달, 여러 세션·녹화, 벽시계 역행·동일 domain 수신 시각, 세션 잠금과 종료 후 재조회, 원본·index 변조 검출, CLI, 입력·파일 열기/닫기 오류 시 완료 오판 방지를 포함한다.

수신 시계의 `null/undefined` 허용과 파일 소비 전 open 오류의 비정상 종료는 재현 후 수정하고 회귀 통과를 확인했다. manifest rename 성공 뒤 불필요한 temp 정리로 실패를 오판할 경로도 제거하고 회귀를 추가했다. 5개 신규 JavaScript의 구문·ESLint, 변경 8개 파일의 공백 검사를 통과했다. 전체 문서 검사는 **91개 문서·805개 상대 링크·오류 0개**였으며, 기존의 길이 검토 알림 12개는 이번 변경 대상 밖이어서 유지한다. 기존 합성 CSV/설정 17개 파일은 기준 커밋과 바이트가 같다.

최종 확인에서는 `node --test tools/capture/raw-capture.test.mjs tools/capture/session-metadata.test.mjs`로 51번 23개와 50번 23개, **총 46개 통과·실패/건너뜀 0**을 확인했다. 수신 어댑터 필드 누락 시험이 실제 필드 검사까지 도달하도록 입력 종류·오류 확인을 보강한 뒤 51번 23개도 다시 통과했다.

기존 50번 메타데이터 검증 이력은 해당 README에 보존하며 원본 수집 시험으로 바꿔 쓰지 않는다. 현재 작업은 선행 50번 `2762732` 위에서 진행한다. MR !59 병합 뒤 최신 `develop`에 맞춰 51번 고유 변경만 남도록 브랜치 기준을 정리해야 한다. 비작성자의 GitLab 검토·MR 병합은 남아 있다.

## 2026-10-26 오류 전달 보강 검증

51번 worktree의 `8d1102a` 위 미커밋 변경에서 원본 수집·세션 시험 **56개 통과·실패 0·건너뜀 0**을 확인했다. 일반·동결·봉인·읽기 전용 진단 속성이 있는 Error와 비 Error throw 값을 사용했다. 코드·메시지·이름·stack·중첩 cause, 원본 속성 불변, 부분 바이트 보존·완료 오판 방지·잠금 해제·다음 수집을 확인했다. 실제 장비·제품 수신 API는 호출하지 않았다.
