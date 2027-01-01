import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Relative paths for repository checks. Prune dependencies before opening them. */
export function* sourceFiles(root: string, dir = "", dot = true): Generator<string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === "node_modules" || (!dot && entry.name.startsWith("."))) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(root, path, dot);
    else yield path;
  }
}
