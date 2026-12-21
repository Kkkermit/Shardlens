import { describe, expect, it } from 'vitest';
import { jsonLog } from '../src/log.js';

describe('jsonLog', () => {
  const capture = (level: string) => {
    const lines: string[] = [];
    return { log: jsonLog(level, (line) => lines.push(line)), lines };
  };

  it('writes lines as pino does, at its level and above', () => {
    const { log, lines } = capture('warn');
    log.info({ job: 'rollups' }, 'quiet');
    log.warn({ component: 'live' }, 'heard');
    log.error({ err: new TypeError('broken') }, 'failed');
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.endsWith('}\n'))).toBe(true);
    const [warn, error] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(warn).toEqual({
      level: 40,
      time: expect.any(Number),
      pid: process.pid,
      hostname: expect.any(String),
      component: 'live',
      msg: 'heard',
    });
    expect(error).toMatchObject({
      level: 50,
      msg: 'failed',
      err: { type: 'TypeError', message: 'broken', stack: expect.stringContaining('broken') },
    });
  });

  it('writes nothing when silent, and never throws for a value JSON cannot hold', () => {
    const silent = capture('silent');
    silent.log.error({}, 'unheard');
    expect(silent.lines).toEqual([]);
    const { log, lines } = capture('info');
    expect(() => log.info({ big: 1n }, 'bigint')).not.toThrow();
    expect(lines).toEqual([]);
  });
});
