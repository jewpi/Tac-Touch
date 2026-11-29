import { describe, expect, it } from 'vitest'
import { errorText } from './status'

describe('errorText', () => {
  it('IPC 포장과 Error: 머리를 떼고, 빈 값은 대체 문구', () => {
    expect(errorText(new Error("Error invoking remote method 'recordings': Error: 파일이 없습니다"))).toBe('파일이 없습니다')
    expect(errorText(new SyntaxError('Unexpected token'))).toBe('Unexpected token')
    expect(errorText('TypeError: x')).toBe('x')
    expect(errorText(undefined, '대체')).toBe('대체')
  })
})
