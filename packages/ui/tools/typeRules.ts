/**
 * Type rules (TASK-UI-051) that `strict: true` alone does not enforce. Run by
 * tests/typeRules.test.ts, so CI fails on a violation. Under src/ (in .svelte files, only the
 * <script> blocks are read):
 *   - no `any` in code: `: any`, `as any`, `any[]`, `Record<string, any>`, `z.any()` and the rest;
 *   - no `@ts-ignore`, `@ts-nocheck` or `@ts-expect-error`;
 *   - every component's `$props()` has a type annotation (an untyped `$props()` is `any`).
 * Comments and string contents are blanked before the `any` and `$props()` checks, so prose such as
 * "anyone" or "any item" is never a hit.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type TypeViolation = { file: string; line: number; rule: "any" | "ts-directive" | "untyped-props"; text: string };

const SOURCE = /\.(ts|svelte)$/;

/** Only the code a type checker reads: the whole file for .ts, the <script> blocks for .svelte. */
export function codeOf(file: string, source: string): string {
  if (!file.endsWith(".svelte")) return source;
  // Keep line numbers: everything outside <script>...</script> becomes blank lines.
  let out = "";
  let last = 0;
  for (const m of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    const start = m.index! + m[0].indexOf(">") + 1;
    out += source.slice(last, start).replace(/[^\n]/g, " ") + m[1]!;
    last = start + m[1]!.length;
  }
  return out + source.slice(last).replace(/[^\n]/g, " ");
}

/** Comments and the inside of string and template literals become spaces; newlines stay. */
export function blankCommentsAndStrings(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g, (m) => {
    const keep = m[0] === '"' || m[0] === "'" || m[0] === "`" ? m[0] : "";
    return keep + m.slice(keep.length, keep ? -1 : undefined).replace(/[^\n]/g, " ") + (keep ? m[m.length - 1] : "");
  });
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

export function checkSource(file: string, source: string): TypeViolation[] {
  const out: TypeViolation[] = [];
  const code = codeOf(file, source);
  const lines = code.split("\n");
  const hit = (rule: TypeViolation["rule"], index: number) => {
    const line = lineAt(code, index);
    out.push({ file, line, rule, text: lines[line - 1]!.trim() });
  };
  // Directives live in comments, so look before blanking them.
  for (const m of code.matchAll(/@ts-(ignore|nocheck|expect-error)\b/g)) hit("ts-directive", m.index!);
  const bare = blankCommentsAndStrings(code);
  for (const m of bare.matchAll(/(?<![\w$.])any\b(?!\s*[:(])|\.any\s*\(/g)) hit("any", m.index!);
  for (const m of bare.matchAll(/\b(?:let|const|var)\s+([^;]*?)=\s*\$props\s*\(/g)) {
    const binding = m[1]!.trim();
    // `{ a, b }: Props` or `props: Props`; a colon inside the braces is a rename, not a type.
    const typed = binding.startsWith("{") ? /\}\s*:/.test(binding) : binding.includes(":");
    if (!typed) hit("untyped-props", m.index!);
  }
  return out;
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : SOURCE.test(name) ? [p] : [];
  });
}

/** Every violation under `<root>/src`, with paths relative to `root` and forward slashes. */
export function checkTypeRules(root: string): TypeViolation[] {
  return filesUnder(join(root, "src")).flatMap((p) =>
    checkSource(relative(root, p).split(sep).join("/"), readFileSync(p, "utf8")),
  );
}
