# PC 앱

- 현행 제품 앱 [tactile-gui](tactile-gui/README.md)는 Electron + React + TypeScript로 구성하며, GUI와 Python 백엔드를 공용 앱 API로 연결한다.
- 프레임워크 최종 채택·장치 공통 계약·실물 연동은 확인이 필요하다. 코드 추가를 실제 센서·그리퍼 제어 검증으로 해석하지 않는다.

## 현재 앱

| 위치 | 내용·상태 |
| --- | --- |
| [tactile-gui 안내](tactile-gui/README.md) | 제품 프로필·센서 설치·모니터링·기록·운영 요청을 [헤드리스 PC 앱](../pc/README.md)에 연결한다. [MCP](../docs/architecture/앱-MCP-연동.md)는 기구 미리보기·데이터 조회·모의 운영을 제공한다. 실물 제어·관측과 전체 운전 검증은 후속 |
| [AG-160-95 Python 제어 모듈](gripper-control/README.md) | Modbus RTU 드라이버·교체 가능한 보정 정책·GUI 내부 IPC 시제품. 현행 화면·센서·URDF 연결과 실물 검증은 미완료 |
| 제공 자료 분석 | 제공 INO·CSV와 장치 지원 범위를 확인하는 근거 |
| [GUI 요구사항 대비 기존 자료 대조](gui-requirements-gap-2026-10-19.md) | GUI-01~06 대비 기존 자료·실행 파일 비교 (S15P31C105-34) |
| [GUI 와이어프레임](gui-wireframe.md) | Figma 화면 골격·섹션별 흐름·결정 사항·유저플로우 검사 (S15P31C105-34, 현재 기준 초안) |
| [GUI 디자인 시스템](디자인-시스템.md) | 색(라이트·다크)·글자·모서리·아이콘 계층·공통 상태·접근성 규칙. 값의 정본은 앱 `styles.css` 토큰, 목표 값은 P2~P4 적용 전 (2026-11-12 와이어프레임에서 분리) |
| [GUI 와이어프레임 보완 초안](wireframe-2026-10-19/README.md) | 10/19 HTML 화면 흐름 초안. 당시 기록으로 보존 (S15P31C105-34) |

- 제품 앱의 실행·검사는 [tactile-gui 안내](tactile-gui/README.md), 헤드리스 기동·합성 입력 시연은 [PC 코어 안내](../pc/README.md)를 따른다. 개편의 현재 구현과 후속 설계는 [제품 앱 개편 설계](../docs/architecture/촉각센서-제품-앱-개편-설계.md)에서 구분한다.

## legacy 자료

당시 설계·실험 조건과 수치를 보존한다. 아래 앱·시안은 현재 앱 구현·최종 채택과 구분한다.

- [Tactile-Touch-GUI (legacy2)](legacy2/Tactile-Touch-GUI/README.md) · Electron + HTML/Canvas 탐색 시제품의 실행·패키징·센서 수신 안내. AG95·ORCA v2 왼손·Nova 2 모델 자산은 현행 앱에서도 참조한다.
- [기존 PC 앱 (Electron + React)](legacy/app/README.md): 기존 타입 검사·lint·Vitest·빌드와 $ 명령 가안.
- [기존 GUI 구상안](legacy/gui-concept-2026-10-12.md).
- [화면 배치 PDF](legacy/gui-wireframe-2026-10-12.pdf) · [PNG](legacy/gui-wireframe-2026-10-12.png).
- [시안 3종 비교·조사](legacy/concepts-2026-10-12/research-and-concepts.md).
- [상태·작은 창·구현 전달 설계](legacy/design-2026-10-12/README.md).

## 개발·검증 진입점

- [개발 절차](../docs/workflows/개발-작업-절차.md)와 [개발 검사](../docs/workflows/개발-검사.md)를 따른다. 새 앱과 legacy 앱의 명령·데이터 경로를 분리한다.
- 제공 단일 6열·4채널 21열 CSV는 순차 취득·원시 counts 기준이며 목표 스캔 주기와 실측 성능을 구분한다.
- 각 앱의 입력기가 같은 정상·오류·채널·명령 계약을 지원한다고 가정하지 않는다. 계약 변경은 연결되는 센서·PC·GUI 파트가 함께 검토한다.
