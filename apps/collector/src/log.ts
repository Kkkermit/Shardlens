import { hostname } from 'node:os';

/** What the collector logs through: Fastify's pino logger, or `jsonLog` in a bot that serves no dashboard. */
export interface Log {
  error(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
}

const LEVELS: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

/**
 * Lines as pino writes them (a JSON object per line, on standard output), at `level` and above: pino comes with
 * Fastify, which a collector that serves no dashboard doesn't load. `silent` writes nothing.
 */
export function jsonLog(level: string, write: (line: string) => void = (line) => process.stdout.write(line)): Log {
  const least = LEVELS[level] ?? Number.POSITIVE_INFINITY;
  const host = hostname();
  const at =
    (value: number) =>
    (obj: object, msg?: string): void => {
      if (value < least) return;
      const { err } = obj as { err?: unknown };
      const fields =
        err instanceof Error ? { ...obj, err: { type: err.name, message: err.message, stack: err.stack } } : obj;
      try {
        write(
          `${JSON.stringify({ level: value, time: Date.now(), pid: process.pid, hostname: host, ...fields, msg })}\n`,
        );
      } catch {
        // A value JSON can't hold (a BigInt) costs its line, never the work that logged it.
      }
    };
  return { error: at(50), warn: at(40), info: at(30) };
}
