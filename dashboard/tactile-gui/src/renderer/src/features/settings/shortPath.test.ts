import { describe, expect, it } from 'vitest'
import { shortPath } from './AppSettingsDialog'

describe('앱 설정 › 기록 저장 path', () => {
  it('keeps the drive and the folder itself, and leaves short paths alone', () => {
    expect(shortPath('C:\\Users\\SSAFY\\AppData\\Local\\Temp\\core-data\\recordings')).toBe('C:\\Users\\…\\core-data\\recordings')
    expect(shortPath('/home/example/.local/share/tactile-app/recordings')).toBe('/home/…/tactile-app/recordings')
    expect(shortPath('D:\\data\\recordings')).toBe('D:\\data\\recordings')
  })
})
