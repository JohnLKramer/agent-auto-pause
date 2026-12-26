// Everything core/ needs from the outside. An adapter (Claude in-process, Codex per hook) implements it.
// git, exists, read, write and stat absorb their own failures, as their return types say; get, set, now and notify may reject.
export type Stat = { kind: string; isLink?: boolean; realPath?: string }
export type Io = {
  git(args: string[]): Promise<string> // trimmed stdout, '' on failure
  exists(path: string): Promise<boolean>
  read(path: string): Promise<string | undefined>
  write(path: string, text: string): Promise<boolean>
  stat(path: string, resolve?: boolean): Promise<Stat | undefined>
  get(key: string): Promise<unknown> // shared store: 'calibration', `last:<root>`
  set(key: string, value: unknown): Promise<void>
  now(): Promise<number>
  notify(message: string): Promise<void>
}
