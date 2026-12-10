import { describe, expect, it } from 'vitest';

import { isAppError, PROFILE_NAME_RE } from './types';

describe('ipc types', () => {
  it('validates profile names like the backend', () => {
    expect(PROFILE_NAME_RE.test('work-2_x')).toBe(true);
    expect(PROFILE_NAME_RE.test('')).toBe(false);
    expect(PROFILE_NAME_RE.test('has space')).toBe(false);
    expect(PROFILE_NAME_RE.test('x'.repeat(33))).toBe(false);
  });

  it('recognizes AppError values', () => {
    expect(isAppError({ code: 'io', message: 'disk full' })).toBe(true);
    expect(isAppError(new Error('x'))).toBe(false);
  });
});
