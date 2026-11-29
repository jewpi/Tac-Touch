# 전시용 MY 기구

로보월드 기업 전시에서 쓸 MY 기구를 저장소에 둔 폴더다. MY 기구는 원래 각 PC의 앱 데이터 폴더에만 저장되므로, 전시 PC와 팀원이 같은 모델을 쓰도록 여기에 둔다. 관련 Jira: [S15P31C105-238](https://example.invalid/internal).

## roboworld

Dobot Nova 2 `Link6`에 센서판 2개를 붙인 AG-160-95(DH AG95 모델)를 단 MY 기구다.

| 파일 | 내용 |
| --- | --- |
| `robot.urdf` | Nova 2와 AG95, 센서판 2개를 합친 URDF. 링크 18개·관절 17개, 뿌리 링크 `base_link` |
| `manifest.json` | 저장 자세(`pose`)와 센서 자리(`sensors`). URDF에 담을 수 없는 배열 크기·부착 위치·보드·채널이 들어 있다 |
| `meshes/nova2/`, `meshes/ag95/` | 앱이 복사한 공식 모델 STL. 저장소의 `dashboard/legacy2/Tactile-Touch-GUI/src/assets/`의 같은 파일과 바이트가 같다 |
| `licenses/nova2/`, `licenses/ag95/` | 각 모델의 출처·라이선스 고지. Nova 2는 Dobot 공식 ROS 2 패키지(MIT), AG95는 DH Robotics 패키지(package.xml에 BSD 표기, 별도 라이선스 본문 없음). 배포 전 고지를 다시 확인한다 |

센서 자리

| 센서 | 붙은 링크 | 보드 | 채널(칸 순서) |
| --- | --- | --- | --- |
| S1 | `my_AG_160_95_2x2_gripper_finger1_finger_tip_link` | `mcu0` | 윗줄 CH0·CH2 / 아랫줄 CH1·CH3 |
| S2 | `my_AG_160_95_2x2_gripper_finger2_finger_tip_link` | `mcu0` | 윗줄 CH4·CH6 / 아랫줄 CH5·CH7 |

- 칸 순서는 기업 CSV의 물리 채널 배치([센서 표시 계약](https://example.invalid/internal), `demo/roboworld` 문서)에 맞췄다. S1·S2와 기업 왼쪽(L)·오른쪽(R) 손가락의 대응은 실물로 확인하지 않았다.
- 센서판 위치·방향은 화면 표시용 배치이며 실측 전이다. 실장 위치로 쓰지 않는다.
- 저장 자세는 Nova 2 `joint3` −90°, `joint5` 90°, 나머지 0이다.

만든 과정

- 2026-10-30 15:35 KST, -221 작업 중인 앱(브랜치 마지막 커밋 `d820b0c` 이후)의 「URDF로 저장」으로 `robot_world`라는 이름으로 저장했다.
- 저장소로 옮기며 이름을 `roboworld`로 바꾸고(폴더·`manifest.json`의 `name`·URDF의 `robot name`), 센서 칸 순서를 위 표처럼 바꿨다. 나머지 파일은 저장 결과 그대로이며 `createdAt`도 저장 시각 그대로다.
- -232 반영 앱으로 다시 저장하지는 않았다. 링크·관절 이름 중복, 관절이 가리키는 링크, 메시 참조, 센서 link/parent와 고정 관절, 채널 중복은 정적으로 확인했다.

## 앱에서 쓰는 방법

1. 앱을 끈 상태에서 `roboworld` 폴더를 앱 데이터의 `my-mechanisms` 폴더에 복사한다.
   - Windows: `%APPDATA%\Tactile-Touch-GUI\my-mechanisms\roboworld\`
   - Linux: `~/.config/Tactile-Touch-GUI/my-mechanisms/roboworld/`(Electron 기본 경로 기준, 실제 전시 PC에서는 확인 전)
2. 앱을 켜고 기구 추가 › MY 기구…에서 `roboworld`를 추가한다.
3. 수집 보드 `mcu0`를 연결하고 보드 채널 목록이 들어오면 센서 자리가 채워진다. 이 자리 연동은 [S15P31C105-232](https://example.invalid/internal)가 반영된 앱이 필요하다.

같은 이름의 MY 기구가 이미 있으면 덮어쓰게 되므로 먼저 확인한다. 앱 안에서 이 폴더를 가져오는 기능, 실측 센서 위치 반영, 실제 장비 연결은 이 폴더의 범위 밖이다.
