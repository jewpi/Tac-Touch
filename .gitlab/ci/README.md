# CI 작업 공간

상태: 구성 준비. 현재 실행할 CI job과 루트 `.gitlab-ci.yml`은 아직 작성하지 않았다.

## 배치 기준

- 루트 `.gitlab-ci.yml`: 파이프라인 진입점과 이 디렉터리의 job 설정 연결.
- 이 디렉터리: 문서 검사, PC 앱 검사·빌드, 펌웨어 빌드 등 책임별 job 설정. 실제 job을 구현할 때 필요한 YAML만 추가한다.
- [tools/](../../tools/): 로컬과 CI에서 함께 사용하는 저장소 공통 검사 도구.
- 모듈 전용 검사·빌드 명령은 해당 모듈에서 관리하고 CI에서 호출한다.

## 구현 시 확인

- [검증 안내](../../docs/workflows/개발-검사.md)와 각 모듈 README의 실행 명령을 기준으로 runner OS·런타임·의존성·캐시·산출물 보관 조건을 정한다.
- 문서 검사는 공통 도구, 현행 [tactile-gui](../../dashboard/tactile-gui/README.md)는 `check`(타입 검사·단위 테스트)와 `build`, 보관본 [Tactile-Touch-GUI](../../dashboard/legacy2/Tactile-Touch-GUI/README.md)는 `check`(구문·회귀 테스트)와 `pack`·`dist`, [legacy 앱](../../dashboard/legacy/app/README.md)은 기존 `check`·`build` 명령을 기준으로 job을 구분한다. Tactile-Touch-GUI 보관본의 `test`는 회귀 테스트만 수행한다. 검사·패키징 통과와 앱 실행·실물 연동 검증을 구분한다.
- [펌웨어](../../firmware/README.md)는 보드·코어·라이브러리 버전과 빌드 방법을 확정한 뒤 job을 작성한다.
- 장비 연결·구동·펌웨어 업로드는 일반 검사 파이프라인에 포함하지 않는다. 필요한 경우 [장비 가드레일](../../docs/workflows/장비-작업-가드레일.md)에 따른 별도 실행 조건을 설계한다.
- 인증값·개인 설정은 저장소에 넣지 않는다. 배포 패키지·로그는 CI 산출물로 관리하고 소스에 커밋하지 않는다.
