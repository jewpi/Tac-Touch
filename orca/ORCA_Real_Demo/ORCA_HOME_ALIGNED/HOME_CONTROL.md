# ORCA 실물 제어 준비

## 읽기 전용 점검

시뮬레이션과 실물 제어 환경을 분리한다. 대상 장비, 연결 주소, 배선, 전원 차단 수단을 확인한다. 로컬에서 검증된 장비 설정을 제공한 뒤 포트와 장비 응답을 읽는다. 모든 대상 축에서 토크 해제가 관측될 때까지 실물 실행을 보류한다.

## D2XX 설정

로컬 JSON의 `d2xx_adapters` 객체에 사용하는 역할의 설정을 제공한다. 여러 어댑터를 검사하는 도구에는 세 역할 모두를 설정한다.

| 구조 | 필드 |
| --- | --- |
| 역할 | `wrist`, `finger_primary`, `finger_secondary` |
| 연결 | `logical_port`, `serial`, `vcp_serial` |
| 통신 설정 | `baudrate`, `latency_ms`, `read_timeout_ms`, `write_timeout_ms`, `drain_timeout_ms` |
| 교차 확인 | `vcp_serial`은 `bus_routing`에서 같은 `logical_port`의 `adapter_serial`과 일치해야 한다. |

로컬에서 확인한 일련번호, 포트와 통신 설정을 사용한다. 설정이 빠지거나 일치하지 않으면 제어기가 연결을 시작하기 전에 실패한다.

## 결과 확인

실물 시연에는 검증된 좌표 설정, 경로와 교정 자료가 별도로 필요하다. 장비의 관측 위치와 안전 상태를 확인하고, 실물 로그는 로컬에서 관리한다.
