// The few Node APIs this package uses, so it builds without @types/node.
// Never emitted: public types must not refer to anything declared here.

interface NodeProcess {
  env: Record<string, string | undefined>;
  argv: string[];
  exitCode?: number;
  exit(code?: number): never;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
  stdin: { isTTY?: boolean };
  on(event: string, listener: () => void): NodeProcess;
  removeListener(event: string, listener: () => void): NodeProcess;
}
declare var process: NodeProcess;

interface NodeRequire {
  (id: string): any;
}
declare var require: NodeRequire;

declare module 'node:crypto' {
  export function randomUUID(): string;
}

declare module 'node:util' {
  export function parseArgs<O extends Record<string, { type: 'string' | 'boolean'; short?: string }>>(config: {
    args: string[];
    allowPositionals?: boolean;
    options: O;
  }): { values: { [K in keyof O]?: O[K]['type'] extends 'boolean' ? boolean : string }; positionals: string[] };
}

declare module 'node:readline' {
  export interface Interface {
    on(event: string, listener: () => void): this;
    question(query: string, callback: (answer: string) => void): void;
    close(): void;
  }
  export function createInterface(options: { input: unknown; output: unknown }): Interface;
}
