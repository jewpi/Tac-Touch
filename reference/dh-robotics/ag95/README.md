# DH Robotics AG95 공식 모델 원본

형상과 GUI 재사용을 검토할 때 참고한 제조사 모델의 출처를 기록한다.

- 출처: [DH-Robotics/dh_gripper_ros](https://github.com/DH-Robotics/dh_gripper_ros).
- 고정 커밋: `f59f9c2f4bc8eb116448b1d798791424bf64e337`, 수집일 2026-10-27.
- 원본 경로: `dh_robotics_ag95_gripper/dh_robotics_ag95_description/`. 해당 패키지의 모델 관련 10개 파일만 받았으며 전체 ROS 패키지 설치본이 아니다.
- [출처·크기·Git blob SHA-1 목록](source-manifest.json)에 대조해 목록의 10개 파일을 확인했다.

## 제조사 패키지 구성

| 파일 | 역할 |
| --- | --- |
| `package.xml` | 제조사 패키지 메타데이터, 버전 0.0.1, BSD 선언 |
| `dh_robotics_ag95.urdf` | 이번 렌더링 기준인 전개된 URDF |
| `dh_robotics_ag95_gripper.urdf.xacro` | 링크·관절·mimic 매크로 |
| `dh_robotics_ag95_gripper.xacro` | 지지대·세계 좌표와 매크로 호출 |
| `dh_robotics_ag95_gripper.transmission.xacro` | 시뮬레이션 transmission·mimic 플러그인 설정 |
| `base_link.STL` | 본체 |
| `crank_Link.STL` | 좌우 구동 링크에 재사용 |
| `rod_Link.STL` | 좌우 연결봉에 재사용 |
| `proximal_phalanx_Link.STL` | 좌우 근위 링크에 재사용 |
| `distal_phalanx_Link.STL` | 좌우 끝단·접촉면에 재사용 |

## 재사용 조건과 경계

- package.xml에는 `BSD`가 선언되어 있으나, 확인한 공식 저장소 트리에 독립 LICENSE 파일이 없어 조항·저작권 고지 전문은 확보하지 못했다. 앱에 포함해 외부 배포할 때는 해당 고지와 자산 적용 조건을 확인해야 한다. 이 조사본을 프로젝트 전체의 MIT 자산으로 재표기하지 않는다.
- STL에는 센서·브래킷·배선이 없다. 모델 파일 확인과 렌더링은 실제 장비의 치수·센서 위치·파지 성능 검증과 구분한다.
