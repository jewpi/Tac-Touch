# 저장소 공통 개발 도구

| 도구 | 실행 | 역할 |
| --- | --- | --- |
| [문서·하네스 검사](verify-harness.mjs) | 루트에서 `node tools/verify-harness.mjs` | Git 관리 문서·신규 문서 검색, 상대 링크·지도 연결·진입 파일 검사, 길이 검토 알림·펌웨어 중앙 배치 확인 |
| [검사기 회귀 사례](verify-harness.test.mjs) | `node --test tools/verify-harness.test.mjs` | 격리된 임시 Git 저장소에서 문법 입력을 묶어 파일별 결과 대조. Git 검색·지도·길이·중앙 배치·진입점 경계는 독립 검증 |
| [센서 CSV 시험 입력](test-input/README.md) | 정상·오류 생성 명령은 안내 참조. 오류 자료 자체 검증: `node --test tools/test-input/generate-error-csv.test.mjs` | 1·4·8채널 합성 CSV·경계값·실패 의심·오류 위치와 미합의 정책 사례. 제품 수신 회귀시험·실물 시험은 후속 범위 |
| [시험 준비 세션 메타데이터](capture/README.md) | `node tools/capture/session-cli.mjs --help` | 시험 식별자·시작/종료·출처·장비·버전과 명시적 미확인을 생성·조회·저장. 원본 수집은 다음 별도 도구로 연결 |
| [원본 바이트·수신 청크 기록](capture/raw-stream.md) | `node tools/capture/raw-capture-cli.mjs --help` | 시험 세션 아래 원본·청크 경계·수신 시각·해시 저장과 스트림 읽기 검증. 제품 포트·파서는 별도 연결 |
| [수집 결과·중단·저장 통계](capture/capture-result.md) | `node tools/capture/raw-capture-cli.mjs read-result --recording <directory>` | 수집 상태·최초/정리 오류·수신/쓰기/파일 크기·수신 공백을 구분. 정상 원본 해시 검증과 별개 |
| [센서 수신 회귀시험 준비](regression/README.md) | `node tools/regression/run-sensor-regression.mjs --prepare` | 정상·오류 6개 입력과 66개 전송 사례 준비. 현재 제품 API 부재로 실제 실행은 차단하며 제품 통과로 집계하지 않음 |
| [회귀시험 결과 출력](regression/reporting.md) | `node tools/regression/report-sensor-regression.mjs --input <53-result.json>` | 준비·차단 결과와 별도 합성 비교의 집계·실패 위치·건너뜀 사유를 터미널과 파일로 출력. 제품 실행·판정을 추가하지 않음 |
| [슬립 점수 재생·채점](slip-replay/README.md) | `python3 tools/slip-replay/score.py --help` | Motion v1 기록을 펌웨어 SlipEstimator로 재생해 임계값·연속 행 수별 오탐·미탐·판정 지연 집계. 합성 기록 테스트: `python3 -m unittest tools/slip-replay/test_score.py` |
| [AG95 모델 개구폭 재현](ag95_model_gap.py) | `python3 tools/ag95_model_gap.py` (numpy 필요) | 그리퍼 위치 원시값별 AG95 URDF 기준 모델 개구폭 계산(GUI 기구 보기와 같은 방법). 실측이 아니며 장비에 연결하지 않음 |
| [Nano·GIGA 센서 전달 ZIP](package-mot6010.py) | `python3 tools/package-mot6010.py --output /tmp/MOT6010_Nano_GIGA.zip --date 2026-10-30` | 기본 internal과 외부 mentor 프로필로 clean HEAD를 선별 포장. 중앙 전달 문서에서 최상위 README 생성, 프로필별 자료·메타데이터와 SHA256 manifest·ZIP 무결성 검사 |

- Node 도구는 Node.js 24 이상과 Git이 필요하다. 최초 사용·잠금 파일 변경 시 루트에서 `npm ci --prefix tools --ignore-scripts --no-audit --no-fund`를 실행한다. 검사는 파일을 수정하지 않는다.
- 지정 문서만 확인할 때는 `node tools/verify-harness.mjs 경로.md`를 사용한다. 전체 지도·진입 파일 검사는 기본 실행에서 수행한다.
- 공통 도구는 이곳, 모듈 전용 도구는 대상 모듈, CI job 설정은 .gitlab/ci에 둔다.
- 상세 검사 범위·제외·한계와 실행 전 출력 제한은 [개발 검사](../docs/workflows/개발-검사.md)를 따른다. 문서 의미·에이전트 행동·실물 안전성을 자동 판정하지 않는다.

Markdown 해석은 [mdast-util-from-markdown](https://github.com/syntax-tree/mdast-util-from-markdown)의 CommonMark 구문 트리에 맡기고 검사기는 프로젝트 규칙만 적용한다. 직접 의존성은 [package.json](package.json), 설치 버전은 [package-lock.json](package-lock.json)으로 관리하며 앱 의존성과 분리한다.

센서 전달 ZIP 도구는 **Python 3.10 이상·Git**만 사용하며 장비에 연결하지 않는다. 두 보드의 실행 범위와 후속 슬립 통합은 전달 안내를 따른다. 두 프로필 모두 기본값은 clean HEAD의 Git blob을 읽으며, 미커밋 검사에는 `--allow-dirty`를 명시해야 한다. 미커밋 ZIP과 VERSION은 PREVIEW로 표시하고 정식 커밋 배포와 구분한다. internal 프로필의 기존 `WORKTREE_DIRTY_PREVIEW` 추적 정보도 유지한다. 출력은 저장소 밖의 새 `.zip` 경로만 허용하며 기존 ZIP·동명 `.sha256`을 덮어쓰지 않는다.

재현 날짜를 생략하면 HEAD 커밋 날짜를 사용한다. 같은 커밋·날짜·도구 환경의 정식 묶음은 같은 바이트를 생성한다. ZIP에는 개별 파일 해시의 `MANIFEST.json`과 코드·출력 규격·검증 범위의 `VERSION.txt`가 들어가며, 옆의 `.zip.sha256`은 ZIP 전체 해시다. `python3 tools/package-mot6010.py --verify /tmp/MOT6010_Nano_GIGA.zip`으로 CRC·파일 목록·개별 해시를 다시 확인할 수 있다. 해시 일치는 자료의 동일성을 확인하며 실물 동작이나 배포자 인증을 뜻하지 않는다.

두 보드의 49필드 헤더와 프로토콜 버전이 일치해야 한다. 패키저는 기존 v2와 현재 v3를 지원하며, 실제 스키마 버전에 맞는 `VERSION.txt`를 생성한다. v3는 무효 그룹을 0으로 채우고 status로 유효성을 구분한다. v2의 기존 표시값을 사용하는 묶음과 서로 다른 버전의 보드 폴더를 섞지 않는다.

격리된 임시 Git 저장소를 사용하는 회귀 검사는 `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tools -p test_package_mot6010.py -v`로 실행한다. 실제 스케치 컴파일·장비 수집·USB 성능은 이 도구 시험에 포함되지 않는다.


## 센서 전달 ZIP 프로필

기본 `--profile internal`은 기존 개발 인계 구성을 유지한다. 두 스케치의 검사 소스와 패키징 도구, 원본 검증 기록·고정 커밋 링크를 포함하며 내부 추적용 메타데이터를 남긴다. 저장소의 `tests/`·`tools/`는 외부 전달 여부와 관계없이 보존한다.

`--profile mentor`는 스케치·필수 헤더·스키마·CSV 예제·설명 문서·사진을 제공한다. 내부 협업 정보와 검사/도구 폴더, 해당 폴더의 이름·제외 이력이 외부 문서나 메타데이터에 남지 않도록 검사한다. 포함하지 않은 문서를 GitLab 링크로 바꾸지 않고 오류로 처리하므로, 압축 해제본만으로 설명 문서를 따라갈 수 있어야 한다. 외부 manifest도 개별 파일 크기·해시를 검증하지만 저장소 URL·커밋·브랜치 정보를 싣지 않는다. 생성 결과의 커밋 추적 정보는 MR·인계 기록에서 관리한다.

```bash
# 확정 커밋에서 외부 전달본 생성
python3 tools/package-mot6010.py --profile mentor --output /tmp/MOT6010_mentor.zip --date 2026-10-30
# 미커밋 문서를 확인하는 PREVIEW이며 정식 전달본이 아님
python3 tools/package-mot6010.py --profile mentor --allow-dirty --output /tmp/MOT6010_mentor_preview.zip --date 2026-10-30
# 프로필에 맞는 메타데이터와 CRC·목록·해시 검사
python3 tools/package-mot6010.py --verify /tmp/MOT6010_mentor.zip
```

공통 설명은 출처 Markdown에 한 번 작성한다. 내부 전용 설명은 `mot6010:internal:start/end`, 멘토 전용 설명은 `mot6010:mentor:start/end` HTML 주석 마커 사이에 둔다. 마커는 각각 단독 줄에 쓰고 중첩하지 않는다. 패키저는 선택한 프로필의 본문만 남기고 마커를 제거하며, 불균형·중첩 마커와 외부본의 내부 정보 잔여를 거부한다. 최상위 README는 중앙 전달 안내에서 상대 링크를 바꿔 생성한다. 프로젝트 루트 README를 외부 전달 안내로 덮어쓰지 않는다.

미커밋 mentor 산출물도 PREVIEW로 명시한다. 정식 ZIP 생성의 clean HEAD 조건·출력 경로 제한·기존 출력 덮기 금지·필수 헤더와 로컬 include 검사·CRC/manifest 검증은 두 프로필에 공통 적용한다. 프로필 추가는 펌웨어 동작이나 초기 검증 생략 기능을 구현하는 변경이 아니다.
