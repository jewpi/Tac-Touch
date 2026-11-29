# Uno R3 Motion v1 모의 시험

Uno R3에서 앱의 Motion v1 수신과 센서 표시를 검증하는 **테스트 전용 스케치**다. ATmega328P 기반 Uno R3에서 센서·MUX 없이 실행한다. 모든 채널에 변화하는 합성 이동량과 IQA를 보내며 유효 상태를 `7`로 표시한다. 921600 설정에서 지원하는 명령은 `START`, `HEADER`, `STOP`이며 ASCII LF 행으로 받는다. 송신 목표는 20Hz다.

| | 왼쪽 | 오른쪽 |
| --- | --- | --- |
| 위 | ch0 · ch2 | ch4 · ch6 |
| 아래 | ch1 · ch3 | ch5 · ch7 |

## 테스트 이미지 직접 업로드

Arduino IDE 또는 Arduino CLI로 스케치를 직접 올린다. CLI를 사용한다면 Arduino AVR Boards 1.8.8을 준비하고 저장소 루트에서 다음 명령으로 스케치 `.hex`를 생성한다.

```bash
demo_dir=$(mktemp -d)
arduino-cli compile --fqbn arduino:avr:uno --output-dir "$demo_dir" firmware/tests/uno_r3_motion_v1_demo
```

연결한 Uno R3를 `arduino-cli board list`에서 확인하고, 해당 포트를 사용 중인 시리얼 모니터나 앱 연결을 닫는다. 아래의 포트를 확인한 값으로 바꾸면 현재 스케치를 교체한다.

```bash
uno_port='<확인한 Uno R3 포트>'
arduino-cli upload --fqbn arduino:avr:uno --port "$uno_port" \
  --input-file "$demo_dir/uno_r3_motion_v1_demo.ino.hex" --verify
```

## 앱에서 확인

일반 장치 연결에서 Uno R3 USB 포트와 `Motion` 수신 형식을 선택한다. 센서 화면에서 `ch0`부터 `ch7`까지 변하는 합성 값을 확인한다. 배치를 시험할 때는 표에 따라 왼쪽과 오른쪽에 네 채널씩 지정한다.

호스트에서 스케치 출력과 Motion v1 파서를 대조했다. 2026-11-11에 사용하던 테스트 업로더로 센서 없는 Uno R3 실물의 HEX 업로드, 8개 유효 채널의 연속 프레임 12개, `센서 보기` 모니터와 2×4 배치를 확인했다. 유효 표시는 합성 데이터의 수신 상태다.
