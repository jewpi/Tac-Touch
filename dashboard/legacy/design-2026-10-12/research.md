# 촉각 센서 PC GUI 조사 근거

- 2026-10-12 · 기업 자료 파생 비공개 문서.

- **현재 제공 신호에 맞는 기본 화면은 A 관측 콘솔을 추천한다.** B 실험 비교와 C 시연 뷰는 같은 신호 계약을 사용하는 보조 화면 제안이다. 최종 디자인·프레임워크는 미정이다. 조사와 정적 시안 제작만 수행했고 앱 구현·실장비 연결·사용자 관찰 실험은 수행하지 않았다.

## 입력과 기존 분석

| 근거 | 확인 범위 | 이번 설계에 쓰는 사실 |
| --- | --- | --- |
| `firmware/dxdy_value_iqa_GIGA/dxdy_value_iqa_GIGA.ino` | 제공 단일 코드, CSV 헤더·출력·읽기 실패 처리 확인 | 6열; 상대 이동량과 raw 3개; 명령/ACK 없음 |
| `firmware/dxdy_value_iqa_GIGA_4MOT/dxdy_value_iqa_GIGA_4MOT.ino` | 제공 4채널 코드, L196–256·262–292·368 이후 확인 | 21열; CH0→CH3 순차 읽기; 공통 스캔 시작 시각; 내부 ok는 CSV에 없음 |
| `reference/2026-10-12/tactile-sensor-ssafy.pdf` | 4페이지 문서; 이번 실행에서 p.4 텍스트 재확인 | counts/raw, 6/21열, 오류 대체값, Z축 이동 때 노이즈 언급 |
| 제공 자료 분석 | 기존 정적 분석 전체 확인 | 실효 주기·물리 채널·축·품질 기준·그리퍼 연동은 미확정 |
| `dashboard/legacy/gui-concept-2026-10-12.md` 및 기존 PNG | 설치형 PC 앱, 기존 배치·빈 상태 확인 | 관측·검토·설정·시연 구분. 기존 2×2 임시 배치 대신 논리 채널 목록 제안 |
| 요구사항명세서, `docs/records/meetings/2026-10-06-mentor.md` | 내부 연구·테스트 우선, PoC 시연 후순위 확인 | 기본 작업은 연결 진단과 원시 신호 관측; 이후 반복 비교·발표 |

- 제공 자료만으로 미끄러짐 정답·힘·압력·mm·온도·접촉 상태·품질 백분율·그리퍼 실제 상태를 표시할 수 없다. 기존 목표 기능과 현재 제공 코드의 기능을 구분한다. 원본은 수정하지 않았다.

## 공식 문헌과 설계 판단을 구분한 근거표

- 접근일은 모두 2026-10-12다. 문헌은 일반 계측·데스크톱 기술 근거이며 이 장비의 성능이나 사용자의 선호를 입증하지 않는다. 아래 설계 판단은 검토용 제안이다.

| 공식 출처와 확인한 내용 | 설계 판단 / 적용 | 확인하지 않은 것 |
| --- | --- | --- |
| [NI LabVIEW: Graphs and Charts](https://www.ni.com/docs/en-US/bundle/labview/page/graphs-and-charts.html) — 새 값이 이전 값과 함께 보이는 이력 표시와 배열을 그리는 그래프의 갱신 차이를 설명한다. | A는 최근 관측 맥락을 유지하는 시간 창, B는 저장 기록의 같은 축 비교로 구분한다. 기록을 화면 이력 버퍼에 의존하지 않게 한다. | NI 차트가 이 장비의 100 scans/s를 보장한다는 의미가 아니다. LabVIEW 채택 제안도 아니다. |
| [pyqtgraph PlotDataItem](https://pyqtgraph.readthedocs.io/en/latest/api_reference/graphicsItems/plotdataitem.html) — finite 연결의 비유한 값 결측 처리와 표시 downsampling 옵션을 설명한다. | 오류 의심 샘플은 분석 배열의 결측/구간 단절로 표현한다. 화면 축약과 원문 기록·분석 데이터를 분리한다. | 문서 latest는 개발 버전 표시다. 실제 도입 시 버전을 고정하고 동작·성능을 검증한다. |
| [Qt QSerialPort](https://doc.qt.io/qt-6/qserialport.html) — 포트 독점 접근, 오류 알림, 부분 읽기 버퍼, GUI 스레드에서 blocking 사용을 피하는 지침이 있다. [QSerialPortInfo](https://doc.qt.io/qt-6/qserialportinfo.html)는 사용 가능한 포트 정보를 제공한다. | COM 포트 선택·새로고침·설정·연결 실패 원문을 둔다. 다른 앱 점유·장치 분리·불완전 행을 독립 상태로 다룬다. | 포트가 열렸다는 사실만으로 센서가 정상임을 판단하지 않는다. 실제 COM 설정은 장비에서 검증해야 한다. |
| [Microsoft Keyboard accessibility](https://learn.microsoft.com/en-us/windows/apps/design/accessibility/keyboard-accessibility) — 읽기 순서와 Tab 순서를 맞추고, 주요 영역 간 F6 이동·가시적 포커스를 제공한다. | 연결 → 수집/기록 → 채널 → 그래프 → 진단 순으로 탐색을 제안한다. 구동 비활성 이유를 옆의 텍스트로 읽을 수 있게 한다. | 현재 PNG에 실제 키보드 동작·UI Automation은 없다. |
| [Microsoft Text scaling](https://learn.microsoft.com/en-us/windows/apps/develop/input/text-scaling) — 글자가 커지면 컨테이너와 제어도 커지고 재배치되어야 한다. [Windows app best practices](https://learn.microsoft.com/en-us/windows/apps/get-started/best-practices)는 창 크기·DPI·키보드 접근 검증을 권고한다. | 1600×1000 상세안과 1024×768 재배치안을 제시한다. 축소 창에서는 연결·설정 패널을 접고 제어 이름을 유지한다. | PNG 축소는 DPI·텍스트 배율 작동 검증이 아니다. |
| [Microsoft Accessibility overview](https://learn.microsoft.com/en-us/windows/apps/design/accessibility/accessibility-overview) — 키보드, 보조공학, 문자 배율, 고대비 지원과 색 외 단서가 필요하다. | dx 실선/dy 점선, 상태 문구·결측 음영, 독립 수집/기록 상태, 표 형태의 원시값 접근을 제안한다. | 화면낭독기·고대비 테마·실사용 접근성 적합 판정은 수행하지 않았다. |

## 사용 흐름 조사에서 도출한 시나리오

- 아래는 기존 내부 요구와 문헌을 조합한 **작업 가설**이다. 연구자를 직접 관찰하거나 인터뷰해 확정한 사용 패턴이 아니다.

| 상황 | 사용자의 질문 | 제안 흐름 | 관측 가능한 증거 |
| --- | --- | --- | --- |
| 첫 연결·배선 확인 | PC가 받고 있는가? 어느 채널이 멈췄는가? | COM 선택 → 헤더/프로필 확인 → 수집 → 논리 채널 선택 → 원문·dx/dy·raw 확인 | 포트 결과, 수신 행·시각, 채널별 대체값, 행 형식 |
| 반복 실험 | 조건을 바꿨을 때 파형이 어떻게 달라졌는가? | 조건 메모 → 로컬 기록 → 두 기록 열기 → 채널·필드·같은 축 선택 → 시작/수동 이벤트 기준 정렬 → 커서와 raw 비교 | 원문 신호·시간 구간·수동 메모. 감지 성능 개선 수치나 힘 추정값은 없음 |
| PoC/발표 | 현재 보여주는 것은 무엇이고 어떤 기능이 연동됐는가? | 합성/기록/실시간 출처 표시 → 한 채널 파형 확대 → 관측·판정·제어 상태 구분 → 상세 콘솔로 복귀 | counts 파형·채널 상태·미연동 여부. 제어 성공·미끄러짐 감지 성과는 보여주지 않음 |

- 시연 뷰는 데이터 출처와 미연동 상태를 읽기 쉽게 하는 용도다. 공개 시연 허가를 의미하지 않으며 모든 산출물은 비공개 폴더와 내부 결과 문서에만 보존한다.

## 프레임워크 조사 — 최종 선택 미정

| 후보 | 공식 근거 | 적합성 판단과 후속 확인 |
| --- | --- | --- |
| PySide6 + pyqtgraph | [Qt for Python QSerialPort](https://doc.qt.io/qtforpython-6/PySide6/QtSerialPort/QSerialPort.html), 위 PlotDataItem 문서 | 기존 제안과 일치하고 시리얼·배열 기반 그래프를 조합할 수 있다. 연구팀 Python 사용 역량·설치 패키징·배율·보조공학·그래프 성능을 검증해야 한다. 실제 속도·용량·라이선스 검토 결과를 주장하지 않는다. |
| WPF + .NET SerialPort + 선정할 그래프 도구 | [WPF overview](https://learn.microsoft.com/en-us/dotnet/desktop/wpf/overview/), [System.IO.Ports.SerialPort](https://learn.microsoft.com/en-us/dotnet/api/system.io.ports.serialport) | Windows 데스크톱 UI와 포트 API를 제공하는 후보다. 팀 C# 역량·그래프 도구·배율 처리·패키징을 확인해야 한다. 그래프 구현·도구 선정은 별도다. |

- 이 두 후보의 실측 비교나 앱 시제품은 없다. 프레임워크를 확정하지 않고 이번 시안의 상태·단위·데이터 의미를 독립적인 전달 계약으로 남긴다.
