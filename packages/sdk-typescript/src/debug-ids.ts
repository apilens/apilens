/**
 * Debug IDs of the files in an exception stack. Bundlers and injectors register
 * `globalThis._sentryDebugIds[<stack of the file's first line>] = "<uuid>"`
 * (and `_debugIds`, which wins for the same file). Each key is a stack text
 * whose top frame names the file; the id of a frame file lets the server find
 * the file's source map, whatever the file is called where it was uploaded.
 */

const FRAME_FILE = /^\s*at (?:.+? \()?(.+?):\d+(?::\d+)?\)?\s*$/;

/** File of a stack frame line as APILens matches it: no `file://`, no position. */
function frameFile(line: string): string | undefined {
  const file = FRAME_FILE.exec(line)?.[1];
  return file?.replace(/^file:\/\//, "");
}

function topFile(stack: string): string | undefined {
  for (const line of stack.split("\n")) {
    const file = frameFile(line);
    if (file !== undefined) {
      return file;
    }
  }
  return undefined;
}

function filesToIds(): Map<string, string> {
  const out = new Map<string, string>();
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["_sentryDebugIds", "_debugIds"]) {
    const registry = globals[name];
    if (typeof registry !== "object" || registry === null) {
      continue;
    }
    for (const [stack, id] of Object.entries(registry)) {
      const file = topFile(stack);
      if (file !== undefined && typeof id === "string") {
        out.set(file, id);
      }
    }
  }
  return out;
}

/** Debug ID by file for every file named in `stack`; empty when there are none. */
export function debugIdsForStack(stack: string): Record<string, string> {
  const known = filesToIds();
  const out: Record<string, string> = {};
  if (known.size === 0) {
    return out;
  }
  for (const line of stack.split("\n")) {
    const file = frameFile(line);
    const id = file === undefined ? undefined : known.get(file);
    if (file !== undefined && id !== undefined) {
      out[file] = id;
    }
  }
  return out;
}
