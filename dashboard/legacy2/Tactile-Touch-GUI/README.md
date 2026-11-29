# Tactile-Touch-GUI

2026-11-11에 기준 커밋 `bb93d55`에서 2세대 보관본으로 이동했다. [S15P31C105-144](https://example.invalid/internal)와 [기존 앱 등록 MR !20](https://example.invalid/internal)의 보관 규칙을 적용했다. 당시 실행 조건은 Node.js 24 이상, Electron 및 아래의 설치·실행 절차를 따른다. 현행 앱은 [tactile-gui](../../tactile-gui/README.md)다.

상태: 사용자 제공 Electron 시각화 시제품(v2.4.0)에 센서 수신 전용·PC 노이즈 필터·Linux 패키징을 추가했다. 현재 4채널 구성의 탐색 수신 기록은 있으나 실제 미끄러짐·그리퍼·ORCAHAND 제어와 성능 검증은 별도다.

- 구성: Electron + HTML/Canvas/JavaScript. 기존 React 기반 앱은 [legacy 앱](../../legacy/app/README.md)에 보관한다.
- 표시: GRIPPER·HAND 화면, 센서 배열·벡터·상태, 드래그 시연, CSV 기록·재생.
- AG-160-95·ORCA v2는 화면 모델이다. 실제 장비 확보·채널 매핑·제어 지원을 확인한 결과가 아니다.
- `dx/dy`는 counts 기준이며 `COUNTS_SCALE=18`은 내부 표시 배율이다. 힘(N)·실제 변위로 환산한 값이 아니다.

## 공식 그리퍼 모델 테스트

- 중앙 기본 보기는 공식 AG95 URDF·STL 모델이다. `주관절 q` 슬라이더(0–0.6524 rad)로 화면 개폐를 조절하면 나머지 7개 관절이 URDF의 mimic 관계를 따라 움직인다. 드래그·휠은 회전·확대, 상단 FRONT–TOP은 시점 조절이다.
- `보기 → 센서 단면`으로 기존 Canvas 표시를 사용할 수 있다. 좌우 히트맵·HAND 화면·센서 수신 기능은 유지한다.
- `링크 강조`에서 실제 표시되는 URDF 링크 9개 중 하나를 선택하면 해당 링크만 불투명하게, 나머지는 불투명도 20%로 표시한다. `전체 보기`는 모두 불투명하게 복구한다. 선택은 관절 개폐·보기 전환 후에도 유지하며, 센서 단면/로딩 실패 상태에서는 선택을 비활성화한다.
- 링크를 선택한 뒤 해당 부품의 면을 클릭하면 링크 로컬 ±X·±Y·±Z 중 가까운 방향을 정면에서 보도록 약 0.7초 동안 부드럽게 카메라가 이동한다. 링크가 회전한 자세도 반영하고 모델 자세·관찰 거리는 유지한다. 이동 중 드래그·휠·시점/관절 조절·링크/보기 변경을 하면 애니메이션을 중단하고 수동 조작으로 이어진다. OS의 동작 줄이기 요청이 있으면 즉시 전환한다. 드래그·빈 배경·다른 링크·전체 보기 상태에서는 면 맞춤을 실행하지 않는다.
- GRIPPER·HAND 모델 좌하단의 뷰 큐브는 카메라 방향과 함께 회전한다. 면 6개, 깎인 모서리 12개, 삼각형 꼭짓점 8개를 클릭해 총 26방향으로 이동한다. 꼭짓점은 맞닿은 세 면을 함께 보는 방향이다. 가리킨 영역과 선택 방향을 강조하며 키보드 Tab·Enter·Space로도 선택할 수 있다. 전체 모델 중심을 보며 관찰 거리·관절값·링크 강조를 유지하고, 위와 같은 부드러운 전환·중단 방식을 사용한다. 센서 보기에서는 큐브를 숨긴다.
- 모델 자세는 참고용이며 실제 그리퍼 회신·센서·파지력 %와 연결하지 않았다. 슬라이더는 장비 명령·센서 데이터를 생성하지 않는다. 공식 메시에는 센서·장착 브래킷이 없다.
- [모델 코드](src/gripper-model.mjs)는 Three.js 0.186.1·URDFLoader 0.13.1을 사용한다. esbuild 0.28.2로 로컬 번들을 만들며 `start`·`test:model`·패키징 명령에서 자동 수행한다. 외부 CDN·런타임 ROS가 필요하지 않다.
- 원본 보관본에서 바이트를 보존해 복사한 URDF와 STL 5종을 src/assets에 포함했다. 출처·조건 고지, Three.js 라이선스, URDFLoader 라이선스를 함께 보관한다. 모델 자산을 앱 MIT로 재표기하지 않는다.
- Electron main의 고정 파일 읽기 IPC를 사용하며 renderer에서 임의 경로를 지정할 수 없다. 모델 로드 실패는 문구로 표시하고 관절 슬라이더를 비활성화한다. 센서 단면 보기는 사용할 수 있다.
- 실제 Electron 검사와 화면의 실행 명령은 `npm run test:model`이다. 창을 열어 모델·관절·오류 복구를 검사하고 종료하며 장비에 연결하지 않는다.

## ORCA 왼손 모델 테스트

- `HAND` 탭에서 공식 v2 왼손 URDF·STL을 표시한다. 기본 뷰는 사진을 참고해 상단·좌측·정면이 보이도록 위에서 35°, 옆에서 45°로 맞췄다. 엄지를 기본 선택하며 초기 q1–q4는 −0.7854, 0.9598, 0.3087, 0.1268 rad다(URDF 범위로 제한). 다른 관절은 0에서 시작한다. 기존 센서 도식은 `보기 → 센서 도식`으로 사용할 수 있다.
- `관절 선택`은 손목·엄지·검지·중지·약지·소지 6개 부위다. `관절 q`에 선택 부위의 모든 슬라이더를 표시한다(손목 1개, 엄지 4개, 나머지 손가락 각 3개). q 번호는 뿌리에서 손끝 순서이며 각 관절은 URDF의 rad 범위로 독립 조절한다. 부위를 바꿔도 모든 관절값을 유지한다. `링크 강조`는 19개 시각 링크에 적용하고, 선택 링크의 면 클릭 시 기존과 같은 0.7초 정면 전환을 사용한다.
- HAND 첫 선택 때만 파일을 읽고 한 번 생성한다. 고유 STL 16종은 반복 부품 간 형상을 공유한다. 약 22.4 MiB의 공식 메시를 변환 없이 앱에 한 벌 보관하며 외부 네트워크·ROS 없이 표시한다. 기존 GRIPPER 모델·센서 데이터와 독립된 화면 시험이다.
- [공식 URDF](src/assets/orca-v2-left/orcahand_left.urdf) · [출처·파일 해시](src/assets/orca-v2-left/source-manifest.json) · [MIT 원문](src/assets/orca-v2-left/LICENSE) · 실제 화면과 검증 결과. `npm run test:model`은 양쪽 모델을 함께 검사한다. 실물 제작 버전과 일치 대조하거나 장비를 제어한 결과가 아니다.

## 설치·실행

저장소 루트에서 앱 디렉터리로 이동한다. Node.js 24 이상·npm과 Electron 런타임 다운로드가 필요하다. Linux에서도 같은 npm 명령을 사용한다.

```powershell
Set-Location dashboard/legacy2/Tactile-Touch-GUI
npm ci
npm start
```

- [실행 배치 파일](Launch_Tactile_Touch_GUI.bat)을 더블클릭할 수도 있다. Electron 의존성 폴더가 없으면 npm install을 실행하므로 잠금 파일 기준 준비에는 npm ci를 먼저 사용한다.
- package.json과 package-lock.json을 함께 사용한다. 검사 환경은 [개발 검사](../../../docs/workflows/개발-검사.md)를 따른다.
- 실행 화면의 시연과 실제 포트 연결은 구분한다. 아래 장비 조건을 확인한 범위에서 연결한다.

## Windows 패키징

앱 디렉터리에서 실행한다.

```powershell
npm run pack
npm run dist
```

| 명령 | package.json에 정의된 역할 |
| --- | --- |
| npm start | electron . 개발 실행 |
| npm run pack | electron-builder --dir 패키지 디렉터리 구성 |
| npm run dist | Windows NSIS 설치형·portable 실행 파일 생성 |

- 산출물 위치는 dist/다. node_modules/·dist/는 Git 제외다.
- 설치·실행·패키징 성공 여부는 실제 실행 결과로 별도 기록한다. 명령 존재 확인이 패키징 성공을 뜻하지 않는다.

## Linux 빌드·실행 (Ubuntu / Debian, x86-64)

Linux에서 다음 명령을 실행한다. Windows의 node_modules를 복사해 재사용하지 않고 Linux에서 npm ci를 수행한다. 다시 Windows에서 빌드할 때도 해당 OS에서 npm ci를 실행한다.

```bash
sudo apt-get update
sudo apt-get install --no-install-recommends libopenjp2-tools
cd dashboard/legacy2/Tactile-Touch-GUI
npm ci
npm run dist:linux
```

`dist:linux`는 패키지를 게시하지 않으며 dist/에 아래 파일을 생성한다. 기본 대상은 Intel / AMD 64비트이고 ARM64는 별도 빌드·검증이 필요하다.

- tactile-touch-gui-2.4.1-x86_64.AppImage
- tactile-touch-gui-2.4.1-amd64.deb

앱 디렉터리에서 일반 사용자로 실행하거나 Debian 패키지를 설치한다.

```bash
chmod +x dist/tactile-touch-gui-2.4.1-x86_64.AppImage
./dist/tactile-touch-gui-2.4.1-x86_64.AppImage
# 또는 설치 후 애플리케이션 메뉴에서 실행
sudo apt install ./dist/tactile-touch-gui-2.4.1-amd64.deb
```

- `libfuse.so.2` 오류에는 Ubuntu 22.04의 libfuse2 또는 Ubuntu 24.04의 libfuse2t64 설치를 확인한다. FUSE가 없는 환경에서는 AppImage에 `--appimage-extract-and-run`을 붙일 수 있다.
- WSLg의 GPU 오류에는 `--disable-gpu` 옵션으로 화면 로딩을 확인했다. 샌드박스 오류는 메시지와 배포판 설정을 확인한다.
- package.json의 homepage와 Linux maintainer는 example.com 예시값이다. 외부 릴리스 전에 실제 프로젝트 URL·관리자 이메일로 바꾼다. 기본 Electron 아이콘을 사용한다.
- Ubuntu 22.04 WSL2에서 패키징·AppImage 화면 로딩을 확인했다. 일반 Linux 데스크톱 설치, Debian 설치·제거와 실제 USB 센서 접근 권한·수신은 별도 검증 대상이다.

## 코드와 입력·출력

| 위치 | 책임 |
| --- | --- |
| [main.js](main.js) | Electron 창, Web Serial 권한·포트 선택, 전체 화면 IPC |
| [preload.js](preload.js) | renderer에 노출하는 desktopAPI |
| [index.html](src/index.html) · [styles.css](src/styles.css) | 화면·스타일 |
| [app.js](src/app.js) | Canvas 표시, 시연·입력 변환, 시리얼 송수신, 기록·재생 |
| [app.test.cjs](src/app.test.cjs) | 합성 센서 입력·모의 DOM/Canvas·시리얼 스트림을 이용한 회귀 테스트 |
| [signal-filter.js](src/signal-filter.js) · [회귀 테스트](src/signal-filter.test.cjs) | 원시값 보존, 채널별 노이즈 문턱·연속 후보·시간 유효성 |
| [main.test.cjs](main.test.cjs) | 포트 확인·취소, 포트 추가·제거, 요청·IPC 검증과 종료 검사 |
| [src/serial-port-picker.js](src/serial-port-picker.js) | 세로 목록 모달, 선택 후 연결·취소, 포트 목록 갱신 |
| [src/serial-port-picker.test.cjs](src/serial-port-picker.test.cjs) | 모달 선택·확인·취소, 포트 제거·빈 목록 회귀 검사 |

- Web Serial 수신은 기본 921600 baud이며 실제 연결에서는 정수 필드의 6열·21열 CSV만 처리한다. `time_ms` 뒤에 채널별 `dx,dy,frame_avg,shutter,iqa` 5열이 이어진다. 연결하지 않은 예제 입력 경로는 CSV·JSON을 지원한다.
- 입력기는 [legacy CSV 파서](../../legacy/app/src/shared/protocol.ts)와 별도 구현이다. CSV의 빈 필드·숫자 변환 실패·비유한 수치·불완전한 채널 묶음은 프레임 전체를 거부해 채널 위치를 유지한다. JSON 품질값의 0은 그대로 보존한다. 두 앱의 모든 정상·오류 입력이 같은 공통 계약을 따른다고 가정하지 않는다.
- 읽기 실패는 기존 (0,0,0,0,255) 조합에서 추론한다. 실제 펌웨어의 읽기 상태·품질 판정을 전송받은 것으로 해석하지 않는다.
- 시리얼 연결·수신·쓰기·정리 오류는 콘솔에 기록하고, 연결 해제 상태에는 마지막 오류를 표시한다. JSON·파일 처리 오류도 콘솔에 기록한다.
- 실제 연결에서는 4채널을 LEFT 2×2의 좌상·우상·좌하·우하에 표시하며 RIGHT는 미연결이다. 실제 물리적 방향은 별도로 확인한다. 좌우 복제·드래그·자동 그립은 오프라인 합성 시연 기능이다.
- 현재 CSV 기록은 좌우 그리퍼 배열을 저장한다. 가져오기는 0ms·0%와 유효한 JSON 배열의 전체 기록 채널을 보존한다. HAND 전체 채널의 실물 기록으로 소개하지 않는다. 내보내기는 `tactile_slip_log_<시각>.csv` 다운로드이며 고정 저장 경로는 코드에서 지정하지 않는다.
- 애니메이션은 requestAnimationFrame 기반이다. 화면·주석의 100 Hz·10 ms 미만·6,000프레임=60초 표기는 계측한 수집·제어 성능이 아니다.

## 실제 장비 연결 전

- [장비 가드레일](../../../docs/workflows/장비-작업-가드레일.md)에 따라 대상 보드·포트·지원 명령·권한·정지/복구 조건을 확인한다.
- Arduino 시리얼 모니터 등 같은 포트를 점유한 프로그램을 닫고 SETUP에서 921600 baud → PORT CONNECT → 세로 목록에서 대상 USB 포트 선택 → 하단 `연결`을 누른다. 단일 포트여도 자동 선택하지 않으며 선택 전에는 `연결`이 비활성화된다. `취소`·닫기·Esc는 연결 없이 모달을 닫는다.
- 포트 모달은 폭 480px 이내이며 긴 장치명은 줄바꿈한다. 목록이 길면 내부에서 스크롤하고 하단 버튼은 유지한다. USB 포트 추가·제거가 목록에 반영되며 선택한 포트가 제거되면 다시 선택해야 한다. 포트가 없으면 USB 연결 안내를 표시한다.
- 실제 연결은 수신 전용이며 writer를 획득하지 않는다. `GRIP:<pct>`·`ESTOP`·`TARE` 송신과 합성 시연·파지·기록/재생 조작을 차단한다. 화면 파지력은 N/A이며 PC의 후보 표시를 실제 구동·긴급 정지로 해석하지 않는다.
- 연결 직후 WAITING, 유효 프레임 수신 중 LIVE, 1초 이상 공백은 STALE이다. 수신 정체를 합성 데이터로 대체하지 않는다. LIVE는 CSV 수신 상태이며 READ ERROR와 채널 값으로 센서 읽기를 확인한다.
- 연결 해제는 DISCONNECT로 수행한다. 접근 거부에는 다른 시리얼 프로그램의 점유와 Linux 장치 권한을 확인한다. 읽기 실패 지속 후 USB 재연결로 회복한 사례의 조건·한계는 [측정 기록](../../../docs/validation/results/2026-10-23-센서-노이즈-필터.md)에 남겼다.
- 모의 표시·명령 송신·응답·실제 움직임·힘 계측을 각각 구분한다. 제어 조건과 센서 단위의 합의가 필요하다.

## 개발 검사

공식 AG95 모델의 원본·렌더·현재 GUI 재사용 후보는 모델 조사 결과에 정리했다. [Blender 조사 도구](tools/inspect_ag95.py)는 오프라인 렌더·원본 대조용이며 앱 런타임·실물 제어에 연결되지 않는다.

앱 디렉터리에서 구문과 합성 입력의 회귀 테스트를 검사한다. Electron 창이나 포트를 열지 않는다.

```powershell
npm run check
```

- `check`는 main.js·preload.js·src/signal-filter.js·src/serial-port-picker.js·src/app.js·src/gripper-model.mjs의 `node --check` 뒤 `npm test`를 실행한다. `npm test`는 main.test.cjs·src/app.test.cjs·src/signal-filter.test.cjs·src/serial-port-picker.test.cjs를 실행한다. 실제 WebGL·슬라이더 검사는 `npm run test:model`로 별도 실행한다.
- 테스트는 합성 센서 프레임, DOM/Canvas 대체 객체, 모의 시리얼 스트림을 사용한다. 검사 통과는 Electron 실행·실제 화면·패키징·실물 센서·제어·성능 검증과 구분한다.
- legacy 앱의 `npm run check`는 타입 검사·lint·Vitest를 포함하는 별도 명령이다. `npm run build`는 legacy 앱에만 적용한다.

## 센싱 노이즈와 후보 카운트

원시 CSV 값은 보존하고 영점 편차·반경형 노이즈 문턱을 적용한 이동량 `sqrt(dx²+dy²)` counts/scan으로 화면 후보를 계산한다. 연속 횟수는 기준을 연속 초과한 스캔 수이며 후보 이벤트는 연속 조건을 만족해 새로 진입한 횟수다. 실제 물체 미끄러짐의 정답과 구분한다.

- 기본값은 미보정 채널별 2 counts 문턱, 진입 12 / 해제 7 counts, 진입 3회 / 해제 2회다. 다른 장비에서 검증한 설정이 아니다.
- SETUP의 SENSOR SIGNAL에서 원시·처리 최대값, 후보 연속/이벤트와 보드 시각 기준 수신 주기를 확인한다. Noise filter를 끄면 원시값을 비교하며 프로필은 유지한다.
- `3초 정지 보정`은 센서를 움직이지 않고 실행한다. 4채널 모두 정상 샘플 100개 이상·정상 비율 95% 이상일 때만 적용한다. 읽기 실패·시간 단절·움직임 등으로 실패하면 이전 프로필을 유지한다.
- 높은 문턱은 HIGH NOISE와 작은 움직임 누락 가능성을 표시한다. 프로필은 재연결 때 유지하며 앱 종료 시 초기화된다. 보드·센서·접촉면·배선·수집 조건이 바뀌면 재보정한다.
- 읽기 실패·범위 오류를 정상 움직임으로 쓰지 않는다. IQA 품질 방향이 미정이어서 IQA 단독 제외를 하지 않는다. 수신 정체·보드 시각 역행·큰 시간 공백에는 연속 증거를 초기화한다.
- [현재 구성의 측정 범위와 필터 확인](../../../docs/validation/results/2026-10-23-센서-노이즈-필터.md)에 탐색 조건·설정·한계를 기록했다. [Linux 패키징·통합 검사](../../../docs/validation/results/2026-10-27-gui-linux-통합.md)는 현재 통합 결과를 다룬다.
