import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

interface Roots {
  project: string;
  work: string;
  home: string;
}

let roots: Roots = { project: PROJECT_ROOT, work: path.join(PROJECT_ROOT, "work"), home: os.homedir() };

/** The redaction follows the run's own work folder. */
export function configurePaths(workDir: string): void {
  roots = { project: PROJECT_ROOT, work: path.resolve(workDir), home: os.homedir() };
}

/** The folder as given and as the file system really names it (/tmp may be /private/tmp). */
function forms(root: string): string[] {
  const list = [path.resolve(root)];
  try {
    const real = realpathSync(root);
    if (!list.includes(real)) list.push(real);
  } catch {
    // a missing folder has no real path
  }
  return list.filter((form) => form.length > 1);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces this project, the work folder and the home folder with placeholders. */
export function redactPaths(text: string): string {
  const pairs: Array<[string, string]> = [];
  for (const [root, name] of [
    [roots.work, "<work>"],
    [roots.project, "<repro-crew>"],
    [roots.home, "~"],
  ] as const) {
    for (const form of forms(root)) pairs.push([form, name]);
  }
  // Longest first: a folder inside another must win, or the outer one hides it.
  pairs.sort((a, b) => b[0].length - a[0].length);
  let result = text;
  for (const [from, to] of pairs) {
    // A name must end at a path boundary, or "/Users/me" would also hit "/Users/meow".
    result = result.replace(new RegExp(`${escape(from)}(?![\\w.-])`, "g"), to);
  }
  return result;
}

/** The test content, the patch and their hashes are proof; they are saved as they are. */
const UNCHANGED = new Set(["content", "patch", "sha256", "patchSha256", "testSha256"]);

/** The copy that is saved under runs/: paths become placeholders, old output is cut short. */
export function forSave(value: unknown): unknown {
  if (typeof value === "string") return redactPaths(value);
  if (Array.isArray(value)) return value.map(forSave);
  if (typeof value !== "object" || value === null) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === "string" && UNCHANGED.has(key)) copy[key] = inner;
    else if (typeof inner === "string" && key === "output") copy[key] = redactPaths(inner.slice(-2000));
    else copy[key] = forSave(inner);
  }
  return copy;
}

/** A target inside the project is saved relative to it, so no home path is published. */
export function savedTarget(file: string): string {
  const abs = path.resolve(file);
  const rel = path.relative(PROJECT_ROOT, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return redactPaths(abs);
  return rel.split(path.sep).join("/");
}

/** The saved form again, wherever the project sits now. */
export function resolveSavedTarget(file: string): string {
  for (const [name, root] of [
    ["<work>", roots.work],
    ["<repro-crew>", PROJECT_ROOT],
  ] as const) {
    if (file === name || file.startsWith(`${name}/`)) return path.join(root, file.slice(name.length));
  }
  if (file === "~" || file.startsWith("~/")) return path.join(os.homedir(), file.slice(1));
  return path.resolve(PROJECT_ROOT, file);
}
