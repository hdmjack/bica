import { describe, expect, it } from 'vitest';

import { parseArgs } from './cliArgs';

describe('parseArgs — globals', () => {
  it('defaults to the single-workspace run', () => {
    const p = parseArgs(['run', 'pnpm', 'test']);
    expect(p.returnFlow).toBe(false);
    expect(p.rest).toEqual(['run', 'pnpm', 'test']);
  });

  it('strips globals from the remote argv', () => {
    // Everything after "run" becomes argv on the remote, so a global that leaked through would be
    // handed to pnpm.
    const p = parseArgs(['--yes', 'run', '--return-flow', 'pnpm', 'validate']);
    expect(p.rest).toEqual(['run', 'pnpm', 'validate']);
    expect(p.returnFlow).toBe(true);
    expect(p.autoYes).toBe(true);
  });

  it('reads --reconnect and keeps it out of the remote argv', () => {
    const p = parseArgs(['run', '--reconnect', 'cargo', 'build']);
    expect(p.reconnect).toBe(true);
    expect(p.detach).toBe(false);
    expect(p.rest).toEqual(['run', 'cargo', 'build']);
    expect(parseArgs(['run', 'cargo']).reconnect).toBe(false);
  });

  it('requires a value for each value-taking flag', () => {
    expect(() => parseArgs(['--pm'])).toThrow(/--pm requires/);
  });

  it('rejects a following flag as a value', () => {
    expect(() => parseArgs(['--pm', '--yes'])).toThrow(/--pm requires/);
  });

  it('leaves an unrelated flag for the remote', () => {
    const p = parseArgs(['run', 'pnpm', 'test', '--changed']);
    expect(p.rest).toEqual(['run', 'pnpm', 'test', '--changed']);
  });

  it('reads --host before the subcommand', () => {
    const p = parseArgs(['--host', 'pc', 'run', 'cargo', 'bench']);
    expect(p.host).toBe('pc');
    expect(p.rest).toEqual(['run', 'cargo', 'bench']);
    expect(parseArgs(['--host=pc', '--yes', 'doctor'])).toMatchObject({ host: 'pc', rest: ['doctor'] });
    expect(parseArgs(['run', 'cargo']).host).toBeUndefined();
  });

  it('leaves --host alone after the subcommand, where it is the program’s', () => {
    // Every other global is taken from the whole command line. This one cannot be: dev servers take
    // `--host`, and stripping it would start them bound to the wrong address without a word.
    const p = parseArgs(['run', 'pnpm', 'dev', '--host', '0.0.0.0']);
    expect(p.host).toBeUndefined();
    expect(p.rest).toEqual(['run', 'pnpm', 'dev', '--host', '0.0.0.0']);
    expect(parseArgs(['tunnel', '--host=x', 'vite']).rest).toEqual(['tunnel', '--host=x', 'vite']);
  });

  it('requires a name for --host', () => {
    expect(() => parseArgs(['--host'])).toThrow(/--host requires/);
    expect(() => parseArgs(['--host', '--yes', 'run'])).toThrow(/--host requires/);
    expect(() => parseArgs(['--host=', 'run'])).toThrow(/--host requires/);
  });
});
