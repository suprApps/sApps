// TASK-UI-051: the app has no `any`, no type-check escape hatch, and no untyped component props,
// and the rule catches each kind of violation without flagging prose.
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { checkSource, checkTypeRules } from "../tools/typeRules.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const rules = (file: string, source: string) => checkSource(file, source).map((v) => `${v.rule}@${v.line}`);

describe("type rules", () => {
  it("the app itself is clean", () => {
    expect(checkTypeRules(ROOT)).toEqual([]);
  });

  it("finds every form of any", () => {
    const src = [
      "let a: any = 1;", //                        1
      "const b = x as any;", //                    2
      "type C = any[];", //                        3
      "type D = Record<string, any>;", //          4
      "const e = z.any();", //                     5
      "function f(x: any): void {}", //            6
      "type G = Array<any>;", //                   7
    ].join("\n");
    expect(rules("src/a.ts", src)).toEqual(["any@1", "any@2", "any@3", "any@4", "any@5", "any@6", "any@7"]);
  });

  it("ignores any in comments, strings, names and markup prose", () => {
    const src = [
      "// any item may go here",
      "/* any */ const label = \"any item\";",
      "const t = `pick any one`;",
      "const company = anyone + many + anything;",
      "const o = { any: 1 };",
      "items.some((i) => i.ok);",
    ].join("\n");
    expect(rules("src/a.ts", src)).toEqual([]);
    const svelte = "<script lang=\"ts\">\n  let { n }: { n: number } = $props();\n</script>\n<p>Anyone can pick any item.</p>\n";
    expect(rules("src/A.svelte", svelte)).toEqual([]);
  });

  it("finds any inside a component script, with the right line", () => {
    const svelte = "<p>any</p>\n<script lang=\"ts\">\n  const x: any = 1;\n</script>\n";
    expect(rules("src/A.svelte", svelte)).toEqual(["any@3"]);
  });

  it("finds type-check escape hatches", () => {
    const src = "// @ts-ignore\nfoo();\n/* @ts-expect-error */\nbar();\n// @ts-nocheck\n";
    expect(rules("src/a.ts", src)).toEqual(["ts-directive@1", "ts-directive@3", "ts-directive@5"]);
  });

  it("finds untyped $props(), and accepts typed and renamed ones", () => {
    const bad = "<script lang=\"ts\">\n  let { data } = $props();\n  const props = $props();\n  let { c = 1 } = $props();\n</script>\n";
    expect(rules("src/A.svelte", bad)).toEqual(["untyped-props@2", "untyped-props@3", "untyped-props@4"]);
    const good = [
      "<script lang=\"ts\">",
      "  let { data }: { data: number } = $props();",
      "  let { a: b, c = 1 }: Props = $props();",
      "  const props: Props = $props();",
      "</script>",
    ].join("\n");
    expect(rules("src/B.svelte", good)).toEqual([]);
  });
});
