import { describe, expect, it } from 'vitest';
import { activityFilterError, changedFields, isSnowflake, permissionBitsError } from '../src/forms';
import { loginError } from '../src/routes/shell';

describe('form input', () => {
  it('accepts the Discord IDs the collector accepts', () => {
    expect(isSnowflake('80351110224678912')).toBe(true);
    expect(isSnowflake('9199999999999999999')).toBe(true);
    expect(isSnowflake('9223372036854775808')).toBe(false);
    expect(isSnowflake('18446744073709551615')).toBe(false);
    expect(isSnowflake(' 80351110224678912')).toBe(false);
    expect(isSnowflake('1234')).toBe(false);
  });

  it('checks activity filters and permission bits before the collector would refuse them', () => {
    expect(activityFilterError({ command: 'ticket', guild: '', user: ' 80351110224678912 ' })).toBe('');
    expect(activityFilterError({ command: '', guild: 'abc', user: '' })).toBe('A server ID is 17 to 19 digits.');
    expect(activityFilterError({ command: '', guild: '', user: '12' })).toBe('A user ID is 17 to 19 digits.');
    expect(activityFilterError({ command: 'x'.repeat(33), guild: '', user: '' })).toMatch(/32 characters/);
    expect(permissionBitsError('')).toBe('');
    expect(permissionBitsError('277025770560')).toBe('');
    expect(permissionBitsError('9223372036854775807')).toBe('');
    expect(permissionBitsError('9223372036854775808')).not.toBe('');
    expect(permissionBitsError('99999999999999999999')).not.toBe('');
    expect(permissionBitsError('12a')).not.toBe('');
  });

  it('sends only the settings that changed', () => {
    const current = { timezone: 'Asia/Calcutta', rawRetentionDays: 35, badges: ['servers'] };
    expect(changedFields(current, { timezone: 'Asia/Calcutta', rawRetentionDays: 14 })).toEqual({
      rawRetentionDays: 14,
    });
    expect(changedFields(current, { badges: ['servers'] })).toEqual({});
    expect(changedFields(current, { badges: [] })).toEqual({ badges: [] });
  });
});

describe('sign-in errors from the address', () => {
  it('shows known messages only, whatever the URL says', () => {
    expect(loginError(null)).toBe('');
    expect(loginError('invalid_state')).toBe('The sign-in link expired. Please try again.');
    expect(loginError('__proto__')).toBe('Sign-in failed.');
    expect(loginError('constructor')).toBe('Sign-in failed.');
  });
});
