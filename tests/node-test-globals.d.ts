// The Node APIs the tests use beyond src/node-globals.d.ts, so they build without @types/node.

interface NodeProcess {
  execPath: string;
}

interface NodeRequire {
  resolve(id: string): string;
}
declare var __dirname: string;
declare function setImmediate(callback: (...args: any[]) => void): unknown;

declare namespace Buffer {
  function concat(chunks: Uint8Array[]): Buffer;
}

declare module 'node:test' {
  function test(name: string, fn: test.Fn): Promise<void>;
  function test(name: string, options: { skip?: boolean | string; timeout?: number }, fn: test.Fn): Promise<void>;
  namespace test {
    interface TestContext {
      title: string;
      after(fn: () => unknown): void;
      mock: {
        method<T extends object, K extends keyof T>(object: T, name: K, implementation?: (...args: any[]) => unknown): { mock: { calls: { arguments: any[] }[]; callCount(): number } };
        timers: { enable(options?: { apis?: string[]; now?: number }): void; tick(ms: number): void };
      };
    }
    type Fn = (t: TestContext) => unknown;
    function before(fn: () => unknown): void;
    function after(fn: () => unknown): void;
    function beforeEach(fn: () => unknown): void;
    function afterEach(fn: () => unknown): void;
    function describe(name: string, fn: () => unknown): Promise<void>;
  }
  export = test;
}

declare module 'node:assert/strict' {
  type Expected = RegExp | ((err: any) => boolean) | Error | object;
  interface Assert {
    (value: unknown, message?: string | Error): asserts value;
    ok(value: unknown, message?: string | Error): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    match(value: unknown, regexp: RegExp, message?: string | Error): void;
    doesNotMatch(value: unknown, regexp: RegExp, message?: string | Error): void;
    throws(fn: () => unknown, expected?: Expected, message?: string | Error): void;
    fail(message?: string | Error): never;
    rejects(block: Promise<unknown> | (() => Promise<unknown>), expected?: Expected, message?: string | Error): Promise<void>;
  }
  const assert: Assert;
  export = assert;
}

declare module 'node:path' {
  export function join(...parts: string[]): string;
}

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function existsSync(path: string): boolean;
  export interface Stats {
    mode: number;
  }
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function readdirSync(path: string): string[];
  export function symlinkSync(target: string, path: string): void;
}

declare module 'node:http' {
  import type { EventEmitter } from 'node:events';
  export interface Socket extends EventEmitter {
    destroy(): void;
  }
  export interface IncomingMessage extends EventEmitter {
    url?: string;
    method?: string;
    headers: Record<string, string | string[] | undefined>;
  }
  export interface ServerResponse {
    destroyed: boolean;
    writeHead(status: number, headers?: Record<string, string>): void;
    end(body?: string): void;
  }
  export interface Server extends EventEmitter {
    listen(port: number, host: string, callback: () => void): void;
    close(callback?: () => void): void;
    address(): unknown;
  }
  export function createServer(handler?: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

declare module 'node:events' {
  export class EventEmitter {
    on(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
    listenerCount(event: string): number;
  }
}

declare module 'node:stream' {
  import { EventEmitter } from 'node:events';
  export class Readable extends EventEmitter {
    static from(items: Iterable<unknown>): Readable;
    isTTY?: boolean;
  }
  export class PassThrough extends Readable {
    write(chunk: string): boolean;
    end(chunk?: string): void;
  }
}

declare module 'node:util' {
  export function inspect(value: unknown, options?: { depth?: number }): string;
}

declare module 'node:child_process' {
  import type { EventEmitter } from 'node:events';
  export interface ChildProcess extends EventEmitter {
    stdout: EventEmitter;
    stderr: EventEmitter;
  }
  export function spawn(command: string, args: string[], options?: { env?: Record<string, string | undefined>; cwd?: string }): ChildProcess;
  export function spawnSync(
    command: string,
    args: string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; encoding: 'utf8' }
  ): { status: number | null; stdout: string; stderr: string };
}
