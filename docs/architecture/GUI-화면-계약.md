# PC 수신·설정·제어 요청의 GUI 화면 계약

- 작업: [S15P31C105-35](https://example.invalid/internal), 2026-10-28. MR 리뷰용 계약. 초기 GUI는 보드가 보내는 채널에서 관찰 대상을 고른다. 실제 MCU 수집 목록 변경은 확장이다.
- 흐름·책임·리뷰 범위는 [GUI 연동 설계](GUI-연동-설계.md)에 둔다. PC 정본의 전송 필드와 GUI 소비를 연결하고 실제 구현 상태는 6절에서 구분한다.

## 1. 대조 기준

| 기준 | 범위·상태 |
| --- | --- |
| 기존 정본 34a404b | 데이터 형식·코어 인터페이스의 공통 토픽·req/res·시간·기록 경계 |
| [MR !66](https://example.invalid/internal), `d8c7fd28ebc51f86644671a5944ebfe4ad547df9` | 열린 MR. 시간 열을 포함한 열 이름·미지 열 무시·비연속 channel_id 처리 |
| [MR !74](https://example.invalid/internal), `4025a41efb086f2c3c28d7cd1047dc85f1fa678e` | 열린 MR. 통신 구조·코어 인터페이스의 그리퍼 CAN 확정 반영. 이 CAN 확정은 11/05 ROS 경유 Modbus RTU로 정정됨(D-32) |

작업 기준은 최신 develop `311cbe94f2c0d4bb8c8bc12b61e2dec8873a6f97`이다. 위 소스 버전과 사용자 전달 리뷰를 대조했으며 MR 병합 후 기준 커밋을 갱신한다. 아래 null tip 계약은 리뷰 반영 설계이며 !66 CSV 파서가 배치 변환까지 구현했다는 뜻은 아니다.

## 2. PC 필드 → 화면 표시

`—`는 표시할 값 없음이며 숫자 0과 다르다. 값의 존재, 읽기 결과, 품질, 판정, 최신 여부를 각각 표시하고 하나의 정상 배지로 합치지 않는다.

최신 정본의 **초기 최소 토픽**은 `sensor/frame`, `sensor/link`, `config/layout`, `detect/result`, `control/mode`다. `gripper/command`·`gripper/state`는 -121 연동 시점이며 초기 센서 표시의 선행 조건으로 두지 않는다. 확장 항목을 모든 초기 메시지의 필수 필드로 검사하지 않는다.

| PC 필드·출처 | 화면 항목 | 단위·시각·유효성 |
| --- | --- | --- |
| 공통 `source`; `sensor/link.port` | 출처·연결 상세 | 사용자가 포트를 고르고 설정의 device_key=mcu0를 source=sensor:mcu0로 사용. 현재 csv에는 장치 ID가 없으며 역할·실물 동일성을 자동 판별하지 않음 |
| `config/layout`의 `source,channel_id,sensor_id,mux,mux_channel` | 센서·출력 채널·MUX 상세 | channel_id는 헤더 chN의 N을 보존하며 배열 순번이 아님. MUX/물리 CH는 연결 상세. 출력 ch4와 오른쪽 MUX ch0을 구분 |
| 배치의 `tip,row,col,layout_version,estimated` | 좌우 배열·배치 버전·추정 표시 | 미등록 키는 위치 미확인. 추정 배치는 `배치 추정` 표시. 새 배치 수신 전 이전 위치로 새 값을 배정하지 않음 |
| `sensor/frame.payload.source_profile,sequence`; 공통 `seq,session,msg_ver` | 입력 형식·연속성 상세 | 장치 `sequence`와 출처·토픽별 코어 `seq`를 구분. 미제공 순번은 `—`, 손실 0으로 대체하지 않음 |
| `sensor/link.state,port,lost,invalid_lines,profile_unknown` | 연결·손실·무효 행·프로필 상세 | 최신 최소 payload. 순번 없는 CSV의 손실은 추정이며 정확한 손실 0을 보장하지 않음. `profile_unknown`은 bool이고 새 연결 state가 아님 |
| 채널 `dx,dy` | 원시 X/Y 상세 | signed12 counts. 0도 실제 전달값으로 보존. mm·N·속도·절대 위치로 환산하지 않음 |
| 채널 `tip_dx,tip_dy` | 배치된 센서 벡터 | counts, 어댑터에서 축 부호 1회 적용. 배치 없는 채널은 둘 다 null이며 raw는 유지. null은 오류나 0이 아니고 감지·관찰 평균에서 제외 |
| 채널 `frame_avg,shutter,iqa` | 품질 원시값 상세 | 0~255 raw. shutter를 ms, IQA를 %·신뢰도로 표기하지 않음. 숫자 0은 유지 |
| 채널 `read_ok,suspect_fail` | 읽기 상태 | `true/false/null`: 성공 보고/실패 보고/미확인. 명시적 성공은 대체값 조합과 같아도 실패로 덮어쓰지 않음(센서 출력 규격 Q6). 실패 의심·품질·접촉·미끄러짐은 별도 상태 |
| `sensor/frame.t_device_ms` | 장치 스캔 시작 시각 | MCU 기준 ms. 전체 순차 스캔 시작이며 채널별 동시 측정 시각·벽시계가 아님 |
| 토픽별 `t_host_us` | 센서 수신 / 판정 생성 / 그리퍼 응답의 시각 | PC 단조 시계 μs, 각 토픽을 독립 갱신. 장치 시각과 차감해 전송 지연으로 쓰지 않음 |
| `detect/result`의 `tip,state` | 손가락 판정 | `normal`: 정상, `suspect`: 의심, `slip`: 미끄러짐, `undetermined`: 판정 불가. 의심을 전조, 결과 미수신을 정상으로 표시하지 않음 |
| `peak_v,peak_channel,over_channels,dir_dx,dir_dy,valid_channels` | 대표 이동량·근거 채널·방향·유효 수 | `peak_v`는 대표 이동량 counts, 방향은 **기준을 넘은 채널의 평균** `tip_dx,tip_dy`. 전체 채널 합·평균이나 mm/s가 아님. 참조는 `{source,channel_id}`. 유효 수 0과 결측 `—`를 구분하고 미제공 방향을 `(0,0)`으로 채우지 않음 |
| `config_version,src_source,src_seq` | 판정 설정 버전·원본 추적 | 원본 **sensor/frame 봉투**의 출처·코어 순번. detect 봉투의 `source/seq`나 장치 순번과 혼동하지 않음. 원본을 찾지 못하면 근거 미확인 |
| `onset_src_source,onset_src_seq` | 연속 의심·미끄러짐 구간의 최초 근거 | 확정에 사용한 연속 구간의 첫 원본 프레임. 정상·판정 불가는 `null`. 현재 원본 참조와 구분하며 GUI 수신 시각을 대신 넣지 않음 |
| `actionable,suppress_reason`; `control/mode.mode,since_t_host_us` | 판정 옆 보정 허용·억제 이유 / 현재 모드·시작 시각 | 현행 감지는 매 스캔 결과와 `not_gripping/settling/manual`·허용 시 null을 생성. 시작 시각은 PC 단조 μs 그대로 표시. 허용은 판정과 분리되며 명령 전송·보정 완료가 아님 |
| `gripper/state`(-121 연동 시) | `gripper_node` 상태 조회 결과 | 필드는 데이터 형식의 `/gripper_get_state` 대응(초기화·파지 상태, 실제·목표 위치 0~1000 장치 단위, 힘 설정 %). 장치 오류 코드는 미확인. 조회 주기는 실물 응답 확인 뒤 정하며 직접 Modbus 시제품 값으로 대체하지 않음 |

확장은 데이터 형식 7절에서 관리한다. 품질 기준이 정해지기 전 `quality_state`는 **전송하지 않고**, 감지 코드의 기본 처리는 `not_evaluated`다. `link_epoch,lost_estimated,dropped`와 **채널의** `init_state,recovery_state`, `system/event`도 초기 필수가 아니다. 이들의 값 목록·표시·오류 우선순위는 채택 시 확인하며 GUI에서 추정 생성하지 않는다.

## 3. 연결·데이터 상태의 기대 표시

아래는 **화면 표시 규칙**이다. `오래됨/오류/미지원`은 화면 상태이며 `sensor/link.state`의 새 전송 enum이 아니다. 코어 연결과 센서 연결, 센서와 그리퍼의 갱신을 분리한다. 색만으로 상태를 전달하지 않고 문구·원인을 함께 둔다.

| 입력·상황 | 기대 표시 | 값 처리 |
| --- | --- | --- |
| GUI 접속·재접속, 배치 동기화 전 | `코어 동기화 중 / 배치 미확인` | 헤더가 확인된 raw는 출처·채널별 관찰 가능. 동기화 전 tip·위치·변경 조작을 확정하지 않음. 이전 세션 값과 구분 |
| `sensor/link.state=connecting` | `센서 연결 중` | 수신·판정은 `—` |
| `connected`, 헤더·배치 확인, 첫 유효 프레임 전 | `센서 연결됨 / 데이터 대기` | 연결 성공만으로 센서값·판정을 정상 처리하지 않음 |
| `no_data` 또는 기대 채널 누락 | `데이터 없음` 또는 해당 채널 `데이터 없음` | 없는 값·벡터는 `—`. 다른 채널·그리퍼의 새 값은 독립 표시 |
| 마지막 유효 프레임 이후, 코어의 최신성 기준을 벗어남 | `오래된 데이터 / 마지막 수신 …` | 보존값은 마지막 값으로 명시. 새 정상값·현재 판정으로 갱신하지 않음 |
| `disconnected` 또는 GUI↔코어 단절 | 각각 `센서 연결 끊김` / `코어 연결 끊김` | 마지막 값과 시각을 분리. GUI 단절을 장치 정지 완료로 표현하지 않음 |
| `read_ok=false` | 해당 채널 `읽기 실패` | 전달된 대체 raw는 진단에서만 식별. 현재 벡터·판정용 정상 0으로 사용하지 않음 |
| `read_ok=null,suspect_fail=true` | `읽기 실패 의심 / 읽기 미확인` | CSV 대체값 조합은 확정 실패·정상 0과 구분. IQA=255 단독 판정 금지 |
| 형식·필수 필드·타입 오류 | `수신 데이터 오류`와 대상 출처 | PC 데이터 형식 2절은 무효 CSV 행을 버리고 sensor/frame을 만들지 않는 안. 수신 공백은 no_data로 처리하며 잘못된 숫자를 0으로 채우지 않음 |
| `profile_unknown=true` 또는 미지원 버전 | `헤더 대기 / 프로필 미확인` 또는 미지원 원인 | 현재 스케치는 부팅 때 헤더를 한 번만 보내 미수신 가능. 헤더 확인 전 열 수 추정·프레임 판정 없음 |
| 헤더 변경으로 저장된 키가 사라짐 | `현재 입력 없음` | 저장된 대응은 보존하고 새 채널로 자동 대체하지 않음. 마지막 값은 현재값과 분리 |
| 미등록 `(source,channel_id)` | `배치 미확인` | 같은 sensor/frame의 raw는 관찰하고 null tip은 —로 표시. 임의 손가락·축을 배정하거나 감지·평균에 넣지 않음 |

코어 정본 3.3절의 최신성 기준은 **원본 센서 프레임 수신 `t_host_us`**다. 새 판정 생성 시각으로 원본의 오래됨을 지우지 않는다. 최신성은 코어의 상태·운영 설정을 사용하며 무효 프레임으로 유효 수신 시각을 갱신하지 않는다. GUI의 `performance.now()`와 코어 시각을 직접 빼지 않는다. 아래 예제는 수치 임계값 대신 조건을 주입한다. 오류·오래됨은 데이터 상태로 표시하고 감지 판정과 분리한다.

현행 GUI만의 수신 예: 포트 연결 직후 WAITING, 유효한 6/21열 CSV 수신 시 LIVE, 마지막 수신 후 로컬 performance.now() 기준 1000ms 이상은 STALE이다. 대체값 조합만 담긴 CSV도 수신 자체는 LIVE일 수 있으므로 READ ERROR·채널 상태를 함께 본다. 이 1초를 코어 유효 기한으로 채택하지 않는다. 필터의 SLIP CANDIDATE도 코어 detect/result의 slip이나 실제 미끄러짐 확정과 다르다.

## 4. 합성 입력과 기대 표시

E1·E4·E5는 합성 봉투, E2·E3는 E1의 오류 변형이다. 실제 시리얼 형식은 [센서 출력 예제](../firmware/센서-출력-예제.md)를 따른다. 현행 직접 시리얼 GUI에 아래 JSON을 넣는 지원 시험은 아니다.

시험 세션은 example-35, layout_version=layout-example-1, estimated=true다. 배치는 ch0→left, ch4→right(x_sign=-1,y_sign=1)이며 ch5는 배치에 없다. 전체 스캔을 뜻하지 않는 발췌 예제다.

### E1. 정상 0·배치 없는 채널

```json
{
  "type":"msg", "topic":"sensor/frame", "source":"sensor:mcu0", "session":"example-35",
  "seq":811, "t_host_us":5038110021, "t_device_ms":123456, "msg_ver":"0.1",
  "payload":{"source_profile":"csv", "channels":[
    {"channel_id":0,"read_ok":null,"suspect_fail":false,"dx":0,"dy":0,"tip_dx":0,"tip_dy":0,"frame_avg":142,"shutter":37,"iqa":91},
    {"channel_id":4,"read_ok":null,"suspect_fail":false,"dx":4,"dy":-1,"tip_dx":-4,"tip_dy":-1,"frame_avg":138,"shutter":35,"iqa":88},
    {"channel_id":5,"read_ok":null,"suspect_fail":false,"dx":2,"dy":3,"tip_dx":null,"tip_dy":null,"frame_avg":138,"shutter":35,"iqa":88}
  ]}
}
```

ch0은 `0,0 counts`를 보존하고 ch4는 변환값 `-4,-1`과 raw `4,-1`을 구분한다. ch5는 같은 프레임의 raw `2,3`을 표시하며 tip은 `— / 배치 미확인`이다. 읽기 미확인·품질 미평가를 성공·정상 판정으로 바꾸지 않는다. null tip을 0으로 채우거나 raw로 대체하지 않는다.

### E2·E3. 경계 오류

| 변형 | 기대 처리 |
| --- | --- |
| E2: E1의 payload.channels를 빈 배열로 변경 | 프레임 거부. 마지막 확인값·유효 수신 기준 시각 유지. 정상 CSV 파서는 무효 행에 frame을 발행하지 않음 |
| E3: E1의 ch0 raw dx를 문자열 "bad"로 변경 | 타입 오류로 거부. 문자열을 0으로 바꾸지 않음. E1 ch5의 정상 null tip과 구분 |

SensorFrame.from_message()만으로 raw dx를 검사하지 못하는 현행 한계는 6절에서 관리한다. 빈 프레임의 내부 감지 결과와 GUI 경계 거부도 별개다.

### E4. 미지원·프로필 불명

```json
{
  "type":"msg", "topic":"sensor/link", "source":"sensor:mcu0", "session":"example-35",
  "seq":5, "t_host_us":5038140021, "t_device_ms":null, "msg_ver":"0.1",
  "payload":{"state":"connected","port":"<sensor-port>","lost":0,"invalid_lines":0,"profile_unknown":true}
}
```

기대 표시: `센서 연결됨 / 프로필 미확인`. 연결과 데이터 지원 여부를 나눠 표시하며 원문을 진단에 표시해도 센서 벡터·판정값으로 쓰지 않는다. lost·invalid_lines의 0은 합성 카운터이며 실제 입력 무손실 증거가 아니다. 부팅 시 한 번만 오는 헤더를 놓쳤을 수 있음을 표시한다. 헤더 전에는 열 수로 형식을 정하지 않는다. ext1은 현재 스케치가 보내지 않는 확장이다. 지원 msg_ver 목록과 거부·호환 규칙은 데이터 형식 4.1절의 버전 전환을 따른다.

### 추가 상태 대조

다음은 E1·E4의 시험 조건·필드만 바꾸는 조작표이며 실제 차분 메시지 형식이 아니다.

| 합성 입력·조건 | 기대 표시 |
| --- | --- |
| E4에서 `state=connecting,profile_unknown=false`, 프레임 없음 | `센서 연결 중`, 값 `—` |
| E4에서 `profile_unknown=false`, 지원 csv 확인, 첫 프레임 전 | `연결됨 / 데이터 대기` |
| E4에서 `state=no_data,profile_unknown=false` | `데이터 없음`. 연결 끊김·정상 0과 구분 |
| E1 이후, 코어의 최신성 기준을 벗어났다고 시험자가 지정 | `오래된 데이터`와 E1의 마지막 수신 시각. 근거 없는 100ms 등을 임계값으로 쓰지 않음 |
| E4에서 `state=disconnected,profile_unknown=false` | `센서 연결 끊김`. 별도로 오는 그리퍼 상태는 갱신 가능 |
| E1의 ch0을 `read_ok=null,suspect_fail=true,dx=dy=frame_avg=shutter=0,iqa=255`로 변경 | `읽기 실패 의심`. raw는 보존하고 정상 정지·확정 실패로 만들지 않음 |
| 같은 조합이지만 장치의 명시적 `read_ok=true` 보고(센서 출력 규격 Q6) | `읽기 성공 보고 / 품질 상태 별도`. 현행 감지는 suspect_fail만으로 명시적 성공을 실패 처리하지 않음. CSV 추정값을 true로 만든 사례가 아님 |
| 현재 미지원 ext1의 합성 조건: E1의 `source_profile=ext1,sequence=42`, ch0의 `read_ok=false`, ch4의 `read_ok=true` | ch0은 `읽기 실패`, ch4는 읽기 성공 보고. 실패 raw를 새 정상 측정값으로 쓰지 않음. 기존 csv가 읽기 상태를 보고한 예제가 아님 |
| E1의 ch0에서 `iqa=255`만 변경 | 255 raw 표시. 이것만으로 실패 확정하지 않음 |
| 품질 정책이 아직 없는 E1 | `quality_state` 생략을 수신 오류로 만들지 않음. 향후 평가값·enum은 확장 채택 뒤 확인 |
| E1 봉투의 `source=sensor:mcu1`로 변경, 그 장치의 ch0을 현재 배치에 등록하지 않음 | 번호가 같아도 L0에 쓰지 않고 `배치에 없는 채널` |

### E5. 감지 결과·부족한 유효 채널·수동 억제

E1의 명시된 배치로 읽는 합성 시험이다. DetectionConfig(config_version="detect-example-1")의 설계용 최소 유효 수는 손가락당 2다. 오른쪽 유효 채널은 ch4 한 개이며 미배치 ch5는 제외한다. manual 모드의 시작 시각은 5038000000이다. 운영 임계값·최소 수 확정을 뜻하지 않는다.

```json
{
  "type":"msg", "topic":"detect/result", "source":"core", "session":"example-35",
  "seq":21, "t_host_us":5038111021, "t_device_ms":null, "msg_ver":"0.1",
  "payload":{"tip":"right","state":"undetermined","actionable":false,"suppress_reason":"manual","peak_v":4.123105625617661,"peak_channel":{"source":"sensor:mcu0","channel_id":4},"over_channels":[],"dir_dx":null,"dir_dy":null,"valid_channels":1,"config_version":"detect-example-1","src_source":"sensor:mcu0","src_seq":811,"onset_src_source":null,"onset_src_seq":null}
}
```

기대 표시: `오른쪽 / 판정 불가 / 자동 보정 억제: 수동`, 유효 1채널, 대표량 약 4.123 counts, 근거 `sensor:mcu0/ch4`, 방향 `—`. 원본은 sensor:mcu0/811이고 최초 연속 구간 참조는 둘 다 null이다. 감지 객체의 시각은 원본 수신 시각이며 위 봉투의 생성 시각은 별도 연동 계층이 붙인 합성 값이다. 모드 시작 시각을 판정 생성 시각으로 덮어쓰지 않는다. 정상·의심·미끄러짐 표시는 수신 state에 따르고 새로 계산하지 않는다.

## 5. 지원 요청·결과 → GUI 소비

코어 정본 4~6절에 따라 요청을 처리한다. **요청 기능을 구현할 때의 확장 계약**이며 초기 센서 수신에 config/state·record/state·request/result를 모두 요구하지 않는다. 요청의 전송 형식은 PC 정본, 지원 값은 담당 구현의 schema에서 가져온다. GUI에서 별도 상태 코드·허용값을 만들지 않는다.

### 5.1 편집값·요청 당시 값·확인값

| 정본 필드·이벤트 | GUI 모델·표시 의미 | GUI 처리 |
| --- | --- | --- |
| 아직 전송하지 않은 사용자 입력 | 편집값(draft). GUI 내부 구분이며 전송 필드가 아님 | 입력 형식·단위·허용값 근거가 있는 지원 항목만 편집 가능. 지원 메타데이터가 없는 항목은 편집·적용 비활성 |
| `req.kind,body`와 `session,req_id` | 전송 시점의 요청값과 요청 식별 | 전송 후 draft를 더 바꿔도 과거 요청값은 그대로 표시. 결과는 `(session,req_id)`로 해당 요청과 연결 |
| `res.status=accepted` | `접수 / 처리 대기` | 전송 성공과 구분. 현재 적용값·장치 실제값을 요청값으로 바꾸지 않음 |
| `config/state`의 실제 적용값·버전·적용 시각, 같은 요청의 `res: applied` | 코어 확인값·적용 확인 | 요청값과 다르면 실제 확인값을 표시. 응답·상태 중 누락된 값은 확인 대기. 실행 적용을 설정 파일 영구 저장으로 표시하지 않음 |
| `gripper/state`와 그리퍼 명령의 `res: applied` | 장치 피드백 / 발행 확인 | applied는 `gripper_cmd` 발행 완료이며 장치 반영·목표 도달과 별개(`gripper_node`의 명령별 ACK는 미확인). 별도 시제품의 ok:true·ACK를 이 상태로 임의 변환하지 않음. 실제 반영은 `gripper/state`로 표시 |
| `res.status=rejected/timeout/unknown`, 오류·불완전 기록 상태 | 각각 거절 / 응답 대기 시간 초과 / 결과 미확인, 별도 오류 | 거절은 실행 전 사유를 표시. timeout은 취소·실패 확정이 아님. unknown은 적용 여부를 모름. 오류를 성공·정상으로 채우지 않음 |

`전송됨`은 GUI의 전송 관찰이며 새 `res.status`가 아니다. ACK·접수·정상 장치 응답·실제 기계 완료를 분리하고, 응답 없이 확인값을 낙관적으로 확정하지 않는다.

### 5.2 조작과 초기 지원 범위

| 조작 | 처리·표시 |
| --- | --- |
| 보드 연결·해제 | 사용자가 포트와 설정 장치 키를 지정. 코어가 포트를 소유. 연결·헤더 식별·해제를 구분 |
| 센서 추가·제거·대응 변경 | 헤더로 확인한 채널에서 GUI 관찰 대상을 선택·해제하고 프로젝트에 저장. MCU 명령·수집 목록 변경·적용 ACK 없음 |
| 기구 배정·해제 | GUI의 부착 정보만 변경. 기구 없이 raw 관찰 가능. 감지 배치·축·수집을 자동 변경하지 않음 |
| 감지·제어 설정 | config/request→실제 적용값/버전/시각. 편집/전송/확인값 분리. 지원 schema와 허용 모드는 코어 기준 |
| 파지·놓기·수동 제어 | 코어 정책 경유. `gripper_node` 실물 지원·상태 계약 확인 뒤 활성화. 직접 Modbus 시제품 IPC를 계약으로 사용하지 않음 |
| 기록 시작·종료 | record/request→파일 준비/닫힘·record/state·res. 화면 선택으로 기록 채널을 줄이지 않음. 기록 중 코어 감지 배치 변경 거절 |
| 재생·종료 | 실물 명령 자동 재실행 차단. GUI 단절·코어 종료·파일 닫힘·실물 정지를 구분 |

실제 MCU 수집 목록 변경은 -82·-76·-118 후속이다. 초기 화면의 ‘센서 추가/제거’를 ‘MCU 수집 설정 적용’으로 표시하지 않는다. 관찰 평균은 같은 스캔·좌표계의 유효하고 배치된 tip 벡터만 표시용으로 평균하며 null tip을 제외한다. 상세 소유권과 S1~S3는 [GUI 연동 설계](GUI-연동-설계.md)를 따른다.

### 5.3 요청·결과 합성 예제

정본 4절의 CSV 시작 요청을 재사용한 확장 검토 예제다. 아래 JSONL은 **요청 1개와 대체 결과 5개**이며 순서대로 모두 발생한 실행 로그가 아니다. `detail`은 설명용 합성 문자열로 오류 코드가 아니다. 기록·설정·그리퍼 전송 스키마는 코어 정본에서 관리한다. 초기 GUI의 관찰 대상 선택에는 이 요청이나 MCU 적용 결과를 사용하지 않는다.

```jsonl
{"type":"req","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","kind":"record/request","body":{"action":"start"}}
{"type":"res","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","status":"accepted","detail":"기록 시작 접수(합성)"}
{"type":"res","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","status":"applied","detail":"기록 파일 준비 완료(합성)"}
{"type":"res","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","status":"rejected","detail":"기록 시작 요청 미지원(합성 가정)"}
{"type":"res","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","status":"timeout","detail":"결과 대기 시간 초과(합성)"}
{"type":"res","req_id":"68a33b58-f099-4ae7-b3b7-e42f3cb1aa6d","session":"example-35","status":"unknown","detail":"전송 후 실제 결과 확인 불가(합성)"}
```

accepted는 접수, applied는 해당 완료 기준 충족이다. timeout은 실패·취소 확정이 아니며 같은 session/req_id의 늦은 결과로 갱신한다. 다른 session의 결과는 현재 확인값을 덮지 않는다. 결과 미확인 상태에서 자동 재전송하지 않는다. 기록 시작 ID·시각·위치는 실제 상태가 제공한 값만 표시한다.

설정 A를 보낸 뒤 B로 편집해도 B를 유지하고, A의 실제 확인값 C·버전·시각을 따로 표시한다. 중복·기록 오류·종료 경계는 코어 인터페이스 4~6절을 따른다.

### 5.4 그리퍼 연결 경계

그리퍼 경로는 앱 그리퍼 명령 모듈 → ROS `gripper_cmd` → 기업 `gripper_node`(Modbus RTU, USB-RS485) → 그리퍼다(D-32). MR !74가 반영한 10/28 CAN 확정은 대체했다. 실제 장비의 ID·baudrate·명령 응답·단위·상태 조회 주기·정지 지원은 -121에서 확인한다. 보류한 직접 Modbus 시제품(`ag16095`)의 NDJSON IPC·수치·단위·부분 적용 예제를 이 계약으로 옮기지 않는다.

GUI는 확인된 코어 상태만 소비하고 미확인값은 —로 표시한다. 정상 응답·목표 도달·실측 피드백은 구분한다. `gripper_cmd` 발행 성공은 물리 정지·목표 도달을 뜻하지 않으며 상태는 `/gripper_get_state` 조회 응답으로만 갱신된다.

## 6. 현재 구현과의 차이

- 보관본 Tactile-Touch-GUI는 직접 6/21열 CSV 수신 전용이며 이 문서의 코어 WebSocket·req/res와 별도다.
- !66은 헤더 기반 csv→raw payload 파서다. 시리얼 수신·공통 봉투·배치 변환·null tip·GUI 경계 검증 전체의 구현 완료가 아니다. 현행 from_message는 raw 검증을 대신하지 않는다.
- 현재 MCU는 고정 채널을 송신하고 PC 명령을 읽지 않는다. GUI의 관찰 선택은 MCU 수집 변경이 아니다.
- dashboard/gripper-control의 `ag16095`는 ROS 없는 환경이 필요할 때까지 보류한 직접 Modbus 시제품이다. 최종 드라이버·IPC·GUI 피드백으로 간주하지 않는다.

## 7. MR 리뷰 인계

[GUI 연동 설계](GUI-연동-설계.md)의 초기 변경 범위(Q2·Q4·Q5·Q7)와 S1~S3를 먼저 리뷰한다. 기존 채택 가능 항목은 공통 유지 계약으로 묶고, 실제 MCU 수집 변경은 확장, 그리퍼 상세는 `gripper_node` 실물 확인 후속으로 분리한다. 동기화 완료 신호·시간 수치·시계 대응도 잔여 계약으로 유지한다.

[요청 문구 양식](GUI-연동-설계.md#5-mr-재리뷰-요청-문구)과 실제 [MR !75 리뷰 요청 이력](https://example.invalid/internal)을 연결한다. !66·!74가 병합되면 기준 커밋을 갱신한다. 이번 변경은 문서·합성 예제이며 실제 통신·장비·지연 성능 검증을 포함하지 않는다.
