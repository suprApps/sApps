/**
 * Consumer route boundary (TASK-UI-030): the path rule that keeps the consumer side apart from the
 * Hub operator side. Run by tests/consumerBoundary.test.ts, so CI fails on a violation.
 *
 * Every file under src/routes/(consumer)/ may import only:
 *   - svelte, svelte/*, @sveltejs/kit, $app/*, zod, @sapps/shared-schemas
 *   - other files under src/routes/(consumer)/
 *   - files under src/lib/consumer/ (and the same rule applies to them, transitively)
 * Anything else is a violation: $stores/* (hub, auth, agent stores), the Hub services
 * (hubApi, tenancyApi, domainApi), the shell, nav, guards, any (operator) or (hub) route.
 * It is an allowlist: a new kind of import has to be added here on purpose.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type Violation = { file: string; specifier: string; reason: string };

const PACKAGES = [/^svelte(\/.*)?$/, /^@sveltejs\/kit$/, /^\$app\/.+$/, /^zod$/, /^@sapps\/shared-schemas$/];
const SOURCE = /\.(ts|js|svelte)$/;

/** Every import specifier in a source file: static, side-effect, re-export and dynamic forms. */
export function importsOf(source: string): string[] {
  const out = new Set<string>();
  for (const re of [
    /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const m of source.matchAll(re)) out.add(m[1]!);
  }
  return [...out];
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : SOURCE.test(name) ? [p] : [];
  });
}

/** The file an internal import points at (tries the extensions a bundler would), or null. */
function resolveFile(base: string): string | null {
  const stem = base.replace(/\.js$/, "");
  for (const c of [base, `${stem}.ts`, `${stem}.svelte`, `${stem}.js`, join(base, "index.ts")]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Check the consumer side of a UI package (its root holds src/). Returns every violation found. */
export function checkConsumerBoundary(uiRoot: string): Violation[] {
  const src = resolve(uiRoot, "src");
  const consumerRoutes = join(src, "routes", "(consumer)");
  const consumerLib = join(src, "lib", "consumer");
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  const allowedFile = (p: string) => inside(p, consumerRoutes) || inside(p, consumerLib);
  const rel = (p: string) => relative(uiRoot, p).split(sep).join("/");

  const violations: Violation[] = [];
  const seen = new Set<string>();
  const queue = filesUnder(consumerRoutes);
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsOf(readFileSync(file, "utf8"))) {
      if (PACKAGES.some((re) => re.test(spec))) continue;
      let target: string | null = null;
      if (spec.startsWith(".")) target = resolve(dirname(file), spec);
      else if (spec.startsWith("$lib/")) target = join(src, "lib", spec.slice(5));
      else if (spec.startsWith("$components/")) target = join(src, "lib", "components", spec.slice(12));
      else if (spec.startsWith("$stores/")) {
        violations.push({ file: rel(file), specifier: spec, reason: "stores (hub, auth, agent) are operator-only" });
        continue;
      } else {
        violations.push({ file: rel(file), specifier: spec, reason: "package not on the consumer allowlist" });
        continue;
      }
      if (!allowedFile(target)) {
        violations.push({ file: rel(file), specifier: spec, reason: "outside (consumer) routes and lib/consumer" });
        continue;
      }
      const real = resolveFile(target);
      if (real && SOURCE.test(real)) queue.push(real);
    }
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.specifier.localeCompare(b.specifier));
}
