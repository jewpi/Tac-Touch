# Motion 전체 재검사 통신 계약

Epic S15P31C105-337의 341·342 작업본이다. 기준 develop은 `bb93d55`이며 호스트 모의 검증까지 적용했다.

대상은 새 Motion 펌웨어를 사용하는 Nano 33 IoT와 GIGA R1 WiFi CM7이다. 센서 보기 중 사용자가 전체 재검사를 한 번 요청하면 MCU가 전체 채널을 선별하고, Core가 일치하는 결과와 새 입력을 확인한다. 새 Motion과 기존 49열 일반 CSV를 별도 입력 계약으로 다룬다. [기존 점검 통신](../firmware/센서-점검-통신.md)과 기존 데이터 형식은 호환 기준이다. S15P31C105-373의 기본 부팅 변경과 선택 열 인계는 [펌웨어 인계](Motion-v1-펌웨어-인계.md)를 참고한다.

## 펌웨어 동작

| 명령 | 동작 |
| --- | --- |
| `START` | 측정 송신 의사를 켠다. 부팅 중에도 이 의사를 기억한다. 반복 START는 센서 초기화, FULL, 순번 초기화를 발생시키지 않는다. |
| `HEADER` | 부팅 확인 종료 뒤 현재 식별행과 헤더를 한 쌍으로 보낸다. 부팅 중 요청은 하나로 합쳐 둔다. 0 qualified에서도 보낸다. Core는 최초 유효 쌍까지 START/HEADER를 재요청할 수 있다. 유효 쌍 수신 뒤에는 첫 측정행이 없어도 재요청을 종료한다. |
| `STOP` | 측정 송신 의사를 끈다. 진행 중인 FULL의 종료와 결과 전송은 계속한다. END 뒤의 측정 송신은 STOP 상태에 맞춘다. |
| `FULL <id>` | 현재 송신 상태에서 설정된 모든 채널을 채널별 기본 5초 동안 검사한다. 보드가 부팅 중이거나 검사·보고·불완전 상태면 새 실행을 거절한다. 앱은 센서 보기 상태, 대상 권한, 실행·예약 충돌을 검사한 뒤 한 번만 전송한다. |

물리 포트 설정은 현행 Motion과 같은 921600을 사용한다. ASCII LF 행을 사용하고, 명령 이름과 공백 수는 고정한다. LF 앞 본문의 상한은 명령 64B, 식별행·제어 응답 255B, 헤더·측정행 4096B다. 채널은 1~8개, ID는 0~31의 중복 없는 십진 정수로 제한한다. USB CDC 전송 가능 조건은 기존 보드 어댑터를 사용한다.

새 송신 구간의 첫 측정행은 식별행과 헤더를 완전히 보낸 뒤에만 전송한다. 헤더 전송은 완성 행 경계에서 이루어진다. ACK·채널 결과·END를 먼저 처리하고 검사 중 들어온 HEADER는 결과 뒤로 미룬다. 시작 전에 아직 송신하지 않은 이전 측정행을 버리고, 이미 시작한 행은 LF까지 보낸다. MCU는 ACK의 완전 송신 뒤에만 검사 I/O를 시작한다.

FULL은 기존 QualificationTask로 설정된 모든 채널을 검사한다. 최종 버스 격리가 성공한 뒤에만 활성 채널 목록을 바꾼다. 결과 행은 각 설정 채널마다 한 개씩 채널 ID 순으로 보낸다. 실패·시간 초과·커밋 전 단절은 유한 정리와 불완전 상태로 끝난다. 부분 변경을 원래 목록에 대한 정상 수집으로 복원하지 않는다. 커밋 뒤 단절은 반영한 목록을 유지한다. MCU의 검사 기한과 정리는 앱의 응답 기한과 별개다.

## 헤더와 값

HEADER의 응답은 식별행과 CSV 열 이름 행이다. `v`는 아래 명령·응답과 필수 열의 계약 버전이다. `layout`·`layout_rev`는 프로필에서 사용하는 채널/설치 위치/축 매핑을, `algo`·`algo_rev`는 슬립 결과의 의미와 단위를 식별한다. `channels`는 **설정된 채널 ID 목록**이다. `algo=none algo_rev=0`은 슬립 미계산이다. `status_v`는 채널 상태 비트의 버전이다. 키와 값은 ASCII이며 식별자에는 공백을 쓰지 않는다.

| 필수 열 | 의미 |
| --- | --- |
| `time_ms` | MCU 측정 순회 시작 시각. uint32 ms. |
| `frame_seq` | 수집 프레임 순번. uint32. 부팅 때 초기화하고 START·HEADER·FULL에서는 유지한다. 시각과 순번의 정상 uint32 래핑을 허용한다. |
| `chN_raw_dx`, `chN_raw_dy` | 센서 원시축의 signed 12-bit 이동량(counts). 프로필 축 변환은 앱에서 한 번만 적용한다. |
| `chN_iqa` | 센서 원시 IQA 0~255. IQA 읽기 유효성은 상태로 판단한다. |
| `chN_status` | 상태 v1의 uint16. bit0 이동량 유효, bit1 IQA 유효, bit2 현재 수집 자격, bit3 overflow. S15P31C105-373에서는 부팅 단일 확인 또는 최근 FULL 통과로 수집 자격을 부여한다. 명시적 FULL의 채널별 결과는 `#FULL event=CH`와 `#FULL event=END`에서 확인한다. 나머지는 0이다. bit0/1이 0이면 대응하는 값은 빈 칸이다. 제외 채널은 bit0/1/2가 0이다. |

앱은 열 이름으로 위치를 찾는다. 이름은 중복될 수 없고 선언된 채널마다 필수 열 한 묶음이 있어야 한다. 행 길이와 헤더 열 개수는 일치해야 한다. 같은 계약 버전에서 선택 열을 추가하거나 열 순서를 바꿀 수 있다. 필수 열 의미·단위 또는 명령 문법의 비호환 변경은 `v`를 올린다. 채널 수·설치 위치·축 매핑 변경은 배치 버전을 올린다. 알고리즘 계산 및 점수 의미 변경은 알고리즘 버전으로 구분한다.

한 수집 구간의 식별 정보와 헤더는 고정한다. 같은 구간에서 동일한 HEADER 응답을 다시 받으면 입력 순서나 수집 세대를 바꾸지 않는다. 다른 식별 정보/헤더나 실제 시각·순번 초기화가 관측되면 이전 입력을 무효화하고 새 연결·헤더 확인으로 들어간다. FULL로 선별 통과 채널이 바뀌어도 동일한 열과 채널 ID를 유지한다.

기본 화면은 알고리즘을 모르는 경우에도 위 필드로 원시 센서값을 표시할 수 있다. 앱이 지원하는 알고리즘·배치와 해당 보정의 필수 필드, 유효성 및 새 표본을 모두 확인한 뒤에만 그 결과를 Hold에 전달한다. 슬립·fit 등 선택 필드는 알고리즘 계약에서 정의하며 미계산 값을 정상 0으로 합성하지 않는다. 기존 213/221열 요구와 기존 센서 출력 규격은 이 새 헤더의 필수 열을 결정하지 않는다.

## FULL 응답과 수집 경계

요청 ID는 소문자 hex 32자리다. 동일 물리 MCU에 한 건만 실행 중일 수 있다. MCU는 진행 중과 최근 수락 ID의 중복을 거절한다. Core transport는 자동 재전송을 하지 않고 동일 연결에서 최근 요청 ID의 재사용을 거절한다. 공개 Core 요청의 ID 생성 및 GUI 요청 중복 처리는 343에서 연결한다. MCU는 과거 결과를 재생하지 않는다.

`#FULL` 행의 `id`는 수신한 유효 요청 ID를 그대로 사용한다. 접수 거절은 같은 ID의 `ERROR`로 보내고 검사 I/O를 시작하지 않는다. `reason`은 `booting`, `duplicate`, `busy`, `incomplete`, `not_streaming`, `tx_busy` 중 하나다. 문법이 잘못된 명령은 무시한다. 수락은 `ACK`에 `deadline_ms`를 담아 알린다. 이미 수락한 ID에 대한 중복 요청 응답은 그 실행을 종료시키지 않는다. 이어서 설정 채널별 `CH`와 최종 `END`가 온다. CH의 판정은 `pass`, `fail`, `not_tested`다. END는 `result`, `committed`, `incomplete`와 세 판정 합계를 담는다. END의 `result`는 `complete`, `timeout`, `bus_error`, `disconnected`, `transport_error`로 시작한다. complete는 committed=1 및 incomplete=0이고 pass 0을 허용한다. 나머지는 committed=0 및 incomplete=1이다.

Core는 같은 물리 연결 세대·ID의 ACK, 정확한 채널 집합과 판정 합계, END를 확인한다. ACK 이전의 이전 입력을 무효화하고, END 이후의 새 유효 행부터 수집 복귀를 표시한다. END를 받았지만 통과 채널이 0개면 검사 완료 및 수집 가능 채널 없음으로 표시한다. MCU는 END 전송 뒤 송신 의사가 켜져 있고 incomplete=0이면 새 측정으로 돌아간다.

Core의 즉시 응답 기한은 2초, 결과 기한은 ACK의 deadline_ms와 보고 여유 5초다. 기한 초과·단절·응답 누락 시 transport가 해당 실행을 미확인으로 끝내고 입력을 보류한다. 장치별 미확인 상태는 재시작 뒤에도 유지한다. 운영자가 전원 재인가를 확인하고 Core가 같은 USB 장치의 새 연결과 Motion v1 헤더를 확인하면 보호를 해제한다. 기존 결과는 미확인으로 남는다. 단일 FULL 경로의 명령은 위 표의 네 가지다.

## 합성 메시지 예제

채널 0과 3이 설정된 모의 보드다. 식별행과 헤더는 HEADER에 대한 연속 두 행이다. FULL 성공으로 채널 3이 제외되어도 후속 측정행의 열 순서는 같다. `104317`은 현재 341의 기본 예산을 사용한 예시다.

```text
#MOTION v=1 layout=demo_gripper layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,3
time_ms,frame_seq,ch0_raw_dx,ch0_raw_dy,ch0_iqa,ch0_status,ch3_raw_dx,ch3_raw_dy,ch3_iqa,ch3_status
1000,40,12,-3,137,7,0,0,101,7
#FULL event=ACK id=0123456789abcdef0123456789abcdef deadline_ms=104317
#FULL event=CH id=0123456789abcdef0123456789abcdef ch=0 verdict=pass
#FULL event=CH id=0123456789abcdef0123456789abcdef ch=3 verdict=fail
#FULL event=END id=0123456789abcdef0123456789abcdef result=complete committed=1 incomplete=0 pass=1 fail=1 not_tested=0
2500,41,1,0,139,7,,,,0
```

위 응답을 유발하는 요청은 START, HEADER, 그리고 `FULL 0123456789abcdef0123456789abcdef` 순이다. 수락 전에 다른 검사가 실행 중인 예에서는 MCU가 같은 ID로 `#FULL event=ERROR id=0123456789abcdef0123456789abcdef reason=busy`를 보낸다. 검사 중 버스 격리 실패로 모든 채널 결과를 받았더라도 END가 incomplete=1이면 측정과 보정 준비를 막는다.

최종 격리 실패 예시에서는 두 채널의 선별 결과가 pass여도 목록을 반영하지 않는다. END 이후에 새 측정행을 보내지 않는다.

```text
#FULL event=ACK id=0123456789abcdef0123456789abcdee deadline_ms=104317
#FULL event=CH id=0123456789abcdef0123456789abcdee ch=0 verdict=pass
#FULL event=CH id=0123456789abcdef0123456789abcdee ch=3 verdict=pass
#FULL event=END id=0123456789abcdef0123456789abcdee result=bus_error committed=0 incomplete=1 pass=2 fail=0 not_tested=0
```

## 구현과 검증

| 작업 | 검증할 결과 |
| --- | --- |
| 341 펌웨어 | Nano·GIGA의 기본 빌드는 새 Motion이다. `MOT_MOTION_FULL=0`으로 기존 일반 49열 CSV와 기존 점검 통신을 선택할 수 있다. 두 빌드는 기존 선별과 보드별 USB/I²C 어댑터를 공유한다. |
| 373 펌웨어 인계 초안 | 기본 Motion은 부팅 시 채널별 초기화·안정화와 한 번의 완전한 모션·품질 읽기 및 격리를 확인한다. 요청한 FULL과 49열 빌드의 부팅은 채널별 기본 5초 선별을 사용한다. |
| 342 PC | Motion으로 연결하면 식별행에 따라 이름 기반 v1 파서를 선택한다. 동일 포트의 단일 reader/writer에서 측정행과 FULL 결과를 분리한다. 기업 Motion과 일반 CSV도 기존 선택으로 연결한다. |
| 343 Core | 명시적으로 주입한 모의 Motion 연결에서 앱 요청을 FULL 한 건에 연결한다. 송신 전에 요청을 저장하고 동일 요청은 기존 작업 상태를 반환한다. 단절·재시작 시 미확인 상태를 유지한다. |
| 344 Core | 라이브 FULL은 확인된 USB 장치·관리 권한·센서 보기 상태에서만 허용한다. 실행 제한과 명시적 복구는 호스트 모의 환경에서 검증한다. |
| 346 앱 | 장치 설정에서 전체 재검사, 경과 시간, 채널 결과와 새 데이터 복귀를 표시한다. GUI와 관리형 MCP에 같은 Core 실행 제한을 적용하며 MCP 시작·복구는 일회성 운영자 승인을 사용한다. Nano·GIGA 실물 인수는 호스트 모의 검증과 구분한다. |

양보드 스케치의 생산 코드와 Core를 파이프로 연결해 각 보드에서 FULL 성공, 통과 채널 0개, 최종 버스 격리 실패를 모의 검증한다. 펌웨어 송신은 1바이트 단위이며 Core의 송신과 수신도 분할한다. 성공 시에만 END 이후 유효한 새 프레임과 수집 구간 전환을 확인한다. 실제 USB 및 센서 성능은 실물 검증 범위다.

```sh
MOTION_FULL_FIRMWARE_ROOT="$PWD" PYTHONPATH=pc \
  python3 -m unittest core.tests.test_motion_firmware_e2e core.tests.test_motion_full_admission -v
```
