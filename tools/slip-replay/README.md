# 슬립 점수 재생·채점

Motion v1 기록을 펌웨어 [SlipEstimator](../../firmware/MOT6010_Nano_MultiRate_CSV/SlipEstimator.h)(`algo=slip_score rev 1`)에 그대로 넣어 그리퍼 팁별 점수를 다시 계산하고, 임계값·연속 행 수를 바꿔 가며 오탐·미탐·판정 지연을 센다(S15P31C105-360). 채점 규칙은 [미끄러짐 정답 기준 5절](../../docs/firmware/미끄러짐-정답-기준.md#5-채점-방법--62에-넘김)을 따른다. 장비에 연결하지 않는다.

## 실행

```bash
# 정답 시점 표로 채점
python3 tools/slip-replay/score.py --labels labels.csv rec1.csv rec2.csv
# 정답 시점 대신 원시 이동 시작·끝을 기준으로 채점(영상 정답이 아님)
python3 tools/slip-replay/score.py --auto-label --tip right --thresholds 0.05,0.1,0.2 --holds 1,3,5 rec.csv
# 합성 기록 단위 테스트
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tools/slip-replay/test_score.py -v
```

Python 3.10 이상과 g++가 필요하다. 실행할 때마다 `slip_scores.cpp`를 펌웨어 헤더와 함께 임시 폴더에 컴파일한다.

| 입력 | 내용 |
| --- | --- |
| 기록 | `#MOTION` 식별행·`time_ms,…` 헤더와 Motion v1 행. 행의 첫 칸이 헤더보다 하나 많으면(기록 도구의 PC 시각 등) 그 칸은 버린다. 채널 읽기 시각은 행의 `time_ms`로 근사한다. 같은 파일 이름의 기록을 둘 이상 주면 채점 전에 오류로 멈춘다 |
| `--labels` | CSV 열 `file,tip,kind,S_ms,E_ms[,tolerance_ms,t0_ms]`. `kind`는 `발생`·`미발생`이고 `판단 어려움` 행은 건너뛴다. 그 밖의 `kind`나 `left`·`right`가 아닌 `tip`은 오류로 멈춘다. 허용 오차 기본 300 ms. `t0_ms`를 주면 그보다 앞선 slip 시작은 채점하지 않고(정답 기준 5절의 T0), 없으면 기록 처음부터 채점한다 |
| `--auto-label` | 그 팁 채널 중 하나가 3 counts 이상 움직인 행이 3행 이어진 첫 행을 S, 마지막 행을 E로 둔다. 없으면 `미발생`. 점수와 독립인 원시 이동 기준이며 영상 정답을 대신하지 않는다 |
| `--thresholds`, `--holds`, `--release` | 점수 임계값, slip 시작에 필요한 연속 행 수, 해제에 필요한 연속 행 수(기본 5) |

출력은 `file,tip,kind,S_ms,E_ms,threshold,hold,TP,FN,FP,latency_ms` CSV다. 판정 지연은 처음 slip을 낸 행의 `time_ms − S_ms`다.

## 펌웨어와 맞춘 경계

- 추정기 초기화는 CSV에 드러나는 경계만 펌웨어와 같게 재현한다. 첫 헤더(부팅)와 `committed=1`인 `#FULL event=END`(FULL 뒤 수집 재개)에서 초기화하고, START/HEADER로 헤더가 다시 와도 초기화하지 않는다.
- `frame_seq`가 1씩 늘지 않으면(장치가 계산했지만 보내지 않은 행) 그 자리에서 모든 채널의 짝을 끊고, 빠진 행 수를 stderr에 알린다. 다음 행의 이동량을 빈 시간까지 나눠 속도를 낮게 계산하지 않기 위해서다.
- STOP/START로 스트림이 멈췄다 재개되면 장치는 STOP 중에도 계속 계산하지만, 재생은 멈춘 시간이 짝 간격 한도(30 ms)를 넘어 재개 첫 행의 짝이 없으므로 빈 칸이다. 장치는 첫 행부터 값을 내므로 채점에는 한 행(10 ms) 차이가 난다.
- 런타임 버스 복구의 `reset()`·`resetChannel()`은 CSV에 흔적이 없어 재현할 수 없다.

결과 예시와 한계는 2026-11-13 재생 채점 결과를 본다.
