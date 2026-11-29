import type { SensorGroup } from '../../state/app'

/** The legacy MY manifest stores one array plate, not a versioned product's individual sensor poses. */
export function productUrdfBlockReason(groups: SensorGroup[]): string | null {
  return groups.some((group) => group.product)
    ? '제품 센서별 위치·회전은 현재 MY 기구 저장 형식에 포함할 수 없습니다. 제품 프로필과 설치 설정으로 보존하세요.'
    : null
}
