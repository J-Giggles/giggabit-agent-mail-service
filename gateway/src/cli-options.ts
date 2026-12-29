import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function commandOption(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  const value = index < 0 ? undefined : argv[index + 1];
  return value?.trim() || undefined;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True when this file was started directly, including through a symlink such as an npm bin link. */
export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
  return Boolean(argv1) && canonicalPath(argv1!) === canonicalPath(fileURLToPath(metaUrl));
}
