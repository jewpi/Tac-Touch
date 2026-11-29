# 수집 중단·저장 실패와 수집 통계

관련 작업: S15P31C105-52. [51번 원본 기록](raw-stream.md)의 입력 중단·저장 실패·추가 정리 오류와 관측한 수집 통계를 별도 `capture-result.json`에 남긴다. 형식·저장·조회 구현은 [capture-result.mjs](capture-result.mjs)다. 제품 수신기·실물 시험·전원 차단 복구는 포함하지 않는다.

51번 `recording.json`의 스키마와 완료 판정은 유지한다. 실패한 부분 기록을 완료 manifest로 바꾸거나, 정상 원본 검증의 해시·오프셋 확인을 요약으로 대신하지 않는다. `raw.bin`, `chunks.ndjson`, 기존 `recording.json`은 관찰한 상태로 보존한다.

## 결과 확인

기존 `capture-file` 실행은 원본과 index 외에 결과 파일도 남긴다. 정상 반환에 `captureResult,resultPath`를 추가하며 기존 원본 경로·manifest 필드는 유지한다. 수집 실패는 기존처럼 비정상 종료하고, 가능한 경우에만 결과 파일을 보존한다.

```bash
node tools/capture/raw-capture-cli.mjs read-result --recording "수집-결과의-directory"
node tools/capture/raw-capture-cli.mjs read --recording "수집-결과의-directory"
```

| 명령 | 확인 범위 |
| --- | --- |
| `read-result` | 결과 객체와 파일 크기 스냅샷을 조회. 응답 `status: inspected`, `captureResult,filesMatch`로 요약과 현재 파일의 크기 일치를 확인 |
| 기존 `read` | 51번의 정상 완료·writer 종료·원본/index SHA-256·연속 오프셋·총계를 검증. 불완전 기록은 계속 거부 |

`read-result`의 표준 출력은 `{scope: test-raw-capture,status: inspected,directory,resultPath,captureResult,filesMatch}`이고 정상 조회의 종료 코드는 `0`이다. `filesMatch: false`나 결과의 `outcome: failed/interrupted`도 조회 자체가 유효하면 그대로 출력한다. 구조 오류·잘못된 부모 연결·읽기 실패는 기존 CLI처럼 표준 오류 JSON과 종료 코드 `2`로 보고한다.

`filesMatch`는 저장된 크기와 조회 시점의 파일 크기를 대조한 결과다. 같은 크기의 내용 변경을 검출하는 원본 해시 검증이 아니며, `inspected`를 정상 수집·제품 시험 통과로 해석하지 않는다. 부분 기록도 원인과 관측치를 확인할 수 있지만 자동으로 수선하지 않는다.

결과 파일의 구조와 부모 시험/코어 세션·녹화 UUID·장치 대응이 잘못되면 조회를 거부한다. raw/index가 없거나 접근할 수 없거나 심볼릭 링크면 따라가지 않고 `filesMatch: false`로 보고한다. 파일 크기를 확인하지 못했던 저장 시점의 관측값도 일치로 간주하지 않는다.

## 상태와 오류

- `outcome`은 정상 완료 `completed`, 입력 중단 `interrupted`, 그 밖의 수집·저장 실패 `failed`를 구분한다. 오류가 발생한 단계와 최초 오류를 남기고 핸들·잠금 정리의 추가 오류는 따로 보존한다.
- 결과의 상태와 `recording.json`이 정상 완료됐는지는 독립적으로 확인한다. 저장 완료 뒤 잠금 정리만 실패한 상황을 원본 저장 실패나 롤백으로 단정하지 않는다.
- 오류 응답의 `error`에는 가능한 경우 `resultSaved,recordingCompleted,captureResult,resultPath`를 연결한다. 결과 파일을 쓰지 못하면 `resultSaved: false`와 `{code,message}`인 `resultSaveError`로 그 한계를 드러낸다. 원본 오류를 결과 저장 오류로 덮어쓰지 않는다.
- 라이브러리는 원본 오류를 `cause`로 보존한 새 Error에 수집 진단을 연결한다. 원본이 동결·봉인됐거나 같은 이름의 읽기 전용 속성을 가져도 수정하지 않는다. 호출자는 객체 동일성 대신 `error.cause`로 원래 오류를 확인한다. CLI의 코드·메시지·결과 진단 형식은 유지한다.
- 디렉터리 생성·저장 권한·디스크 오류 때문에 결과 자체를 저장하지 못할 수 있다. 요약이 없다고 수집이 성공했다고 판단하거나, 요약 저장을 보장하기 위해 원본을 지우거나 덮어쓰지 않는다.

| 결과 필드 | 의미 |
| --- | --- |
| `schemaVersion,scope` | `1`, `test-capture-result`. 51번 원본 manifest와 다른 형식 |
| `recording_id,test_session_id,core_session,device,clock` | 녹화·부모 시험·코어·장치·시계 domain 연결. 미확인 `core_session/source/source_profile`은 `null` 유지 |
| `outcome` | 수집 과정의 `completed/interrupted/failed` |
| `termination` | `reason,stage,error`. 정상은 `eof`, 오류는 `input_error,storage_error,invalid_input,clock_error,setup_error,cleanup_error`로 구분. `error`는 `{code,message}` 또는 `null` |
| `recording_completed` | 51번 정상 완료 manifest 설치 여부. 정리 오류가 있어도 `true`일 수 있음 |
| `timing` | `started_at,started_monotonic_us,ended_at,ended_monotonic_us`. 경계별 두 시각을 함께 저장하거나 관측하지 못하면 함께 `null` |
| `statistics,confirmed,observed_files` | 아래에서 구분하는 수신·쓰기·사후 관측치 |
| `writers_closed` | raw/index를 모두 열었고 정상적으로 닫았는지. 오류 결과의 종료 시각만으로 닫힘을 추정하지 않음 |
| `cleanup_errors[]` | 추가 오류마다 `stage,code,message` |

정리만 실패하면 `outcome: failed`라도 `recording_completed: true`일 수 있다. 반대로 수집이 정상 완료된 뒤 **결과 파일 자체의 저장**이 실패하면 메모리의 `captureResult.outcome`은 `completed`여도 호출은 실패하며 `resultSaved: false`, `resultSaveError`를 반환한다. 녹화 디렉터리를 만들기 전에 거부된 요청에는 저장할 결과 경로·객체가 없을 수 있다.

## 서로 다른 바이트·조각 집계

쓰기 실패 뒤에는 다음 수치가 서로 다를 수 있다. 하나의 `저장 바이트 수`로 합쳐 손실·완전 기록을 단정하지 않는다.

| 경계 | 기록하는 의미 |
| --- | --- |
| `statistics.received_bytes,received_chunks` | 바이트 전달을 확인한 뒤, 시각 검증·쓰기 전에 센 수신량. 파일에 저장됐다는 뜻은 아님 |
| `confirmed.raw_bytes` | writer가 진행했다고 확인한 원본 바이트. 뒤의 index 쓰기는 실패할 수 있음 |
| `confirmed.index_bytes` | 실제 확인한 index 파일 바이트. 미완성 JSON 행의 일부도 포함할 수 있음 |
| `confirmed.indexed_bytes,indexed_chunks` | index 행이 끝까지 기록된 원본 바이트·조각 범위. raw 전체 크기와 별개 |
| `observed_files.raw/index` | 핸들 정리 뒤 파일별 `{bytes,error}`. 관측 실패·미생성은 `bytes: null`과 오류로 구분 |

0바이트 전달도 조각·수신 시각을 가진다. 원본 크기는 증가하지 않아도 index 행과 조각 수는 증가할 수 있다. 빈 스트림 EOF는 수신 조각 0인 정상 종료와 구분한다. 어느 통계도 CSV 파싱·유효 프레임 수·실제 장치의 총 전송량을 알아낸 결과가 아니다.

## 수신 공백의 정의

공백은 **같은 시계 domain에서 인접한 유효 수신 시각의 단조 시계 차이**다. `statistics.stamped_chunks`, `first_received_at,last_received_at,first_monotonic_us,last_monotonic_us`, `statistics.intervals`의 `count,total_us,min_us,max_us`로 기록한다. 0바이트 조각도 유효 수신 시각을 가지면 포함한다. 잘못된 시각의 바이트 전달은 수신량에 남을 수 있지만 유효 시각·간격에는 포함하지 않는다.

- 첫 수신 이전과 마지막 수신 이후 대기는 제외한다. 수집 시작부터 종료까지의 전체 기간과 공백 합계는 다르다.
- 벽시계 차이를 쓰지 않으므로 OS 시각이 역행해도 단조 시계 기준을 유지한다. 다른 domain·장치 시각과 빼지 않는다.
- 파일·모의 입력은 수집기가 전달을 관측한 간격이다. 파일 읽기·쓰기 지연의 영향을 받으므로 실제 시리얼 도착 간격이나 전송 지연으로 부르지 않는다.
- 임의의 공백 임계값으로 손실·장치 끊김·`no_data`·유효 프레임 여부를 판정하지 않는다. 제품의 해당 정책은 담당 구현과 별도로 합의해야 한다.

`count`는 `max(stamped_chunks-1,0)`이다. 유효 시각이 없으면 첫/마지막 시각은 `null`이며, 간격이 없으면 합계는 `0`, 최소·최대는 `null`이다. 정의 예로 단조 시각 `[100,100,150]μs`는 간격 2개·합계 50μs·최소 0μs·최대 50μs다. 0μs 간격도 제외하지 않는다.

## 라이브러리 API

다음 함수는 `capture-result.mjs`에서 가져온다. `readCaptureResult`는 기존 `raw-capture.mjs`에서도 내보낸다.

| API | 동작 |
| --- | --- |
| `createCaptureStatistics()` | 숫자 0·미관측 시각/극값 `null`인 통계 생성 |
| `observeBytes(statistics, length)` | 유효 바이트 전달량을 세고 같은 통계 객체를 갱신·반환 |
| `observeReceipt(statistics, stamp)` | 앞서 관측한 바이트 전달의 유효 시각·간격을 같은 통계 객체에 갱신·반환 |
| `validateCaptureResult(value)` | 형식·집계 관계를 검사하고 독립된 복제본 반환 |
| `await saveCaptureResult(directory, value)` | 부모 연결 확인 뒤 임시 파일·rename으로 결과 저장, 결과 경로 반환 |
| `await readCaptureResult(directory)` | `{directory,resultPath,captureResult,filesMatch}` 반환. 원본/index 전체 내용은 읽지 않음 |

## 보존과 후속 경계

이 결과는 수집 과정에서 관측한 증거를 읽을 수 있게 하는 기능이다. 이미 남은 부분 파일을 자르거나 재작성·자동 재연결·자동 재개하지 않는다. 50번 시험 준비 메타데이터와 제품의 공통 메시지·프레임·세션 계약도 변경하지 않는다.

```bash
node --test tools/capture/capture-result.test.mjs tools/capture/raw-capture.test.mjs
node tools/verify-harness.mjs
```

2026-10-25, Linux·Node.js v24.22.1에서 모의 수집 결과 시험 **15개 통과·실패/건너뜀 0**을 확인했다. 독립된 수신 시각의 간격·빈 입력·0바이트 전달, 입력 중단, 잘못된 입력/시각, raw/index 부분 쓰기, 닫기·manifest·요약 저장·잠금 오류와 최초 원인 보존, 진단 조회를 포함한다. 쓰기가 일부 진행된 뒤 성공 응답 없이 실패한 경우도 확인량과 실제 크기를 따로 남겼다.

독립 검토에서 발견한 사후 파일 크기 불일치의 실패 요약 누락을 수정했다. 완료 manifest 뒤 파일을 변경하는 추가 시험 1개가 통과했으며 기존 신규 시험 14개 결과를 재사용했다. 기존 50번 메타데이터·51번 원본 저장 회귀도 변경된 코드에서 **46개 통과·실패/건너뜀 0**으로, 고유 시험 합계는 61개다. 51번 시험의 디렉터리 목록 기대값 두 곳은 새 결과 파일을 포함하도록 보강했다. 이 검토·시험은 팀의 GitLab 비작성자 승인과 별개다.

최종 확인에서는 `node --test tools/capture/capture-result.test.mjs tools/capture/raw-capture.test.mjs tools/capture/session-metadata.test.mjs`로 **61개 전체 통과·실패/건너뜀 0**을 확인했다.

변경 JavaScript 5개 구문·ESLint와 변경 8개 파일의 공백 검사를 통과했다. 전체 문서 검사는 **92개 문서·809개 상대 링크·오류 0개**였으며, 기존 길이 검토 알림 12개는 변경 범위 밖이어서 유지한다. 기존 합성 CSV/설정 17개 파일은 기준 `8d1102a`와 바이트가 같다.

실물 단절·전원 차단·운영체제 장애·실측 지연·실제 제품 어댑터와 자동 복구는 별도 범위다.

2026-10-25 최초 구현 당시에는 미병합 51번 MR !61의 `8d1102a` 위에서 작업했다. 당시 선행 50번 → 51번 → 52번 순서로 최신 `develop`에 맞춰 기준을 정리하고, 최종 MR에 해당 작업 고유 변경만 남는지 확인하는 조건이 남아 있었다. 이후 반영 상태는 아래 2026-10-26 선행 병합 후 검증 기록을 따른다.

## 2026-10-26 오류 전달 보강 검증

52번 worktree의 `2080768` 위 미커밋 변경에서 원본 수집·세션·결과 시험 **75개 통과·실패 0·건너뜀 0**을 확인했다. 동결·봉인·읽기 전용 속성이 있는 오류에서도 원래 원인·부분 기록 경로·저장 결과를 반환하고, 원본 오류 객체의 속성을 바꾸지 않는지 확인했다. 동결된 쓰기 오류 `EIO`와 추가 잠금 정리 오류 `EACCES`가 함께 발생하는 CLI 시험에서도 최초 원인·정리 오류·결과 파일이 유지됐다. 기존 정상·부분 쓰기·결과 저장 실패 시험도 포함하며 실제 장비나 자동 재연결은 실행하지 않았다.

원격 `develop c5ce118`·열린 MR 9개와 로컬 51·52·53·54번 수정을 별도 검증용 합본에 반영해 입력·수집·회귀·보고 시험 **411개 통과·실패 0·건너뜀 0**, 문서 **99개·상대 링크 896개·오류 0**을 확인했다. 51·52번 오류 처리부의 가상 병합 겹침은 선행 수정과 후속 결과 처리를 모두 포함한 52번 최종 코드로 검증했다. 실제 브랜치 이력 정리·커밋·푸시·MR 병합은 수행하지 않았으며 README의 병합 충돌은 별도 처리 대상으로 남겼다.

## 2026-10-26 선행 병합 후 검증

- 기준: 52번 HEAD `1647109508f679c12fd682612454658f637701b6`와 최신 `develop 2a97472da3a847bee66c97fdaf11f030f746d986`. 선행 MR !59는 10:04 KST, !61은 10:59 KST에 병합됐다. !61은 원래 `71cd3c8`을 Squash `619fafd`로 반영했다.
- 기존 52번 worktree에서 `git merge --no-commit --no-ff origin/develop`을 실행했다. 공통 조상에 원본 기록 파일이 없어 발생한 add/add 충돌 4개와 도구 README 충돌 1개를 해소했다. 대상의 수집 파일이 이미 포함한 선행 버전과 같은지 대조한 뒤 52번 수집 코드·시험·사용법을 보존하고 도구 목록의 수집 결과 항목을 유지했다.
- Linux·Node.js v24.22.1에서 `node --test --test-reporter=spec tools/capture/capture-result.test.mjs tools/capture/raw-capture.test.mjs tools/capture/session-metadata.test.mjs`: **75개 통과·실패 0·건너뜀 0**. 정상·부분 쓰기·중단·동결 오류·추가 정리 오류·결과 저장 실패와 `read`/`read-result`의 판정 경계를 확인했다.
- 변경 JavaScript 5개는 `node --check`를 통과했고 원래 52번 HEAD와 바이트가 같다. 최초 샌드박스 실행은 CLI 자식 프로세스 생성이 `EPERM`으로 제한돼 완료하지 못했으며, 해당 제한이 없는 실행 환경에서 위 75개 전체를 확인했다.
- 11:28 KST 검증 완료 시점에는 충돌 해소 결과를 병합 커밋 전 상태로 보존했고, 커밋·푸시·MR 본문/댓글 변경·승인·MR 병합은 하지 않았다. 과거 검증 수치는 당시 조건의 결과로 유지하며, 이번에도 실제 제품 API·시리얼·장비·실측 성능은 검증하지 않았다.
