import { describe, expect, it } from 'vitest';
import {
  ago,
  agoHour,
  commandLabel,
  date,
  dateTime,
  day,
  decimal,
  firstCharacters,
  initials,
  label,
  money,
  ms,
  num,
  number,
  pct,
  quoted,
} from '../src/format';

describe('format', () => {
  it('formats numbers, percentages and durations, with a dash for missing values', () => {
    expect(num(null)).toBe('—');
    expect(pct(0.0423)).toBe('4.2%');
    expect(ms(412)).toBe('412 ms');
    expect(ms(3_250)).toBe('3.3 s');
    expect(ms(undefined)).toBe('—');
    expect(num(Number.NaN)).toBe('—');
    expect(pct(Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('formats dates in the given time zone, with a dash for missing or unreadable ones', () => {
    expect(date('2026-11-13T23:30:00Z', 'Asia/Tokyo')).toBe(date('2026-11-14T12:00:00Z', 'UTC'));
    expect(dateTime(null)).toBe('—');
    expect(date('not a date')).toBe('—');
    expect(ago(null)).toBe('never');
    expect(ago('not a date')).toBe('—');
    expect(ago(new Date(Date.now() - 90 * 60_000))).toBe('2h ago');
  });

  it('formats calendar days, thresholds and money in the locale', () => {
    expect(day('2026-11-01', 'en-GB')).toBe('1 Nov 2026');
    expect(day('2026-11-01', 'de-DE')).toBe('01.11.2026');
    expect(day('not a day')).toBe('not a day');
    expect(day(null)).toBe('—');
    expect(number(0.25, 'de-DE')).toBe('0,25');
    expect(number(1_500, 'en-US')).toBe('1,500');
    expect(money(4.99, 'EUR', 'en-GB')).toBe('€4.99');
    // A code Intl refuses is written out rather than breaking the page.
    expect(money(4.99, 'E1', 'en-GB')).toBe('4.99 E1');
  });

  it('labels coded dimensions in plain words', () => {
    expect(label('outcome', 'timeout')).toBe('Missed 3 s deadline');
    expect(label('context', '1')).toBe('Bot DM');
    expect(label('channel', '11')).toBe('Public thread or forum post');
    expect(label('locale', 'en-GB')).toBe('en-GB');
    expect(label('install', null)).toBe('(none)');
  });

  it('writes a slash only in front of slash commands', () => {
    expect(commandLabel('ping', ['chat_input'])).toBe('/ping');
    expect(commandLabel('ban', ['chat_input', 'message_command'])).toBe('/ban');
    expect(commandLabel('roll', ['message_command'])).toBe('roll');
    expect(commandLabel('Profile', ['user_context'])).toBe('Profile');
  });
});

describe('agoHour', () => {
  it('says "this hour" for the current hour bucket, and falls back to ago otherwise', () => {
    const hourStart = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
    expect(agoHour(hourStart)).toBe('this hour');
    expect(agoHour(new Date(Date.now() - 3 * 3_600_000))).toBe('3h ago');
    expect(agoHour(null)).toBe('never');
  });
});

describe('numbers in one locale', () => {
  it('uses the same separators for counts, shares and durations', () => {
    expect(num(13_750, 'de-DE')).toBe('13.750');
    expect(pct(0.059, 1, 'de-DE')).toMatch(/^5,9\s%$/u);
    expect(ms(3_600, 'de-DE')).toBe('3,6 s');
    expect(decimal(2.5, 2, 'de-DE')).toBe('2,50');
    expect(pct(0.059)).toBe('5.9%');
    expect(ms(12_400)).toBe('12 s');
  });
});

describe('initials', () => {
  it('never splits an emoji', () => {
    expect(initials('🎮 Pixel Party', 3)).toBe('🎮PP');
    expect(initials('  ', 3)).toBe('');
    expect(firstCharacters('🇬🇧abc', 2)).toBe('🇬🇧a');
    expect(initials('ünïcode server', 3)).toBe('ÜS');
  });
});

describe('names inside plain-text messages', () => {
  it('are quoted and isolated, so a right-to-left override cannot reorder the sentence', () => {
    expect(quoted('Missed deadlines')).toBe('“\u2068Missed deadlines\u2069”');
    expect(`${quoted('\u202Eevil')} deleted.`.indexOf('\u2069')).toBeLessThan(
      `${quoted('\u202Eevil')} deleted.`.indexOf('deleted'),
    );
  });
});
