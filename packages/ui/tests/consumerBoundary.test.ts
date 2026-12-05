// TASK-UI-030: the consumer side imports nothing from the operator side, and the rule catches a violation.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { render } from "svelte/server";
import { createRawSnippet } from "svelte";
import { checkConsumerBoundary, importsOf } from "../tools/consumerBoundary.js";
import ConsumerLayout from "../src/routes/(consumer)/+layout.svelte";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sapps-boundary-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("consumer boundary", () => {
  it("the real UI has no violations", () => {
    expect(checkConsumerBoundary(resolve(__dirname, ".."))).toEqual([]);
  });

  it("blocks a test violation: stores, Hub services, operator routes, other packages, and transitive ones", () => {
    const root = fixture({
      "src/routes/(consumer)/eatout/+page.svelte": [
        `<script lang="ts">`,
        `  import { onMount } from "svelte";`,
        `  import { hubStatus } from "$stores/hub.js";`,
        `  import { connectHub } from "$lib/services/hubApi.js";`,
        `  import Shell from "../../(operator)/(hub)/+layout.svelte";`,
        `  import { listBoms } from "@sapps/erp-domain";`,
        `  import { menu } from "$lib/consumer/menu.js";`,
        `  import Local from "./Card.svelte";`,
        `</script>`,
      ].join("\n"),
      "src/routes/(consumer)/eatout/Card.svelte": `<script lang="ts">import { z } from "zod";</script>`,
      "src/lib/consumer/menu.ts": `import { agentChat } from "../stores/agent.js";\nexport const menu = [];`,
    });
    const found = checkConsumerBoundary(root);
    const expected = [
      { file: "src/lib/consumer/menu.ts", specifier: "../stores/agent.js", reason: "outside (consumer) routes and lib/consumer" },
      { file: "src/routes/(consumer)/eatout/+page.svelte", specifier: "$lib/services/hubApi.js", reason: "outside (consumer) routes and lib/consumer" },
      { file: "src/routes/(consumer)/eatout/+page.svelte", specifier: "$stores/hub.js", reason: "stores (hub, auth, agent) are operator-only" },
      { file: "src/routes/(consumer)/eatout/+page.svelte", specifier: "../../(operator)/(hub)/+layout.svelte", reason: "outside (consumer) routes and lib/consumer" },
      { file: "src/routes/(consumer)/eatout/+page.svelte", specifier: "@sapps/erp-domain", reason: "package not on the consumer allowlist" },
    ];
    expect(found).toHaveLength(expected.length); // svelte, zod, ./Card.svelte and $lib/consumer/menu.js are allowed
    expect(found).toEqual(expect.arrayContaining(expected));
  });

  it("finds every import form", () => {
    expect(importsOf(`import a from "x"; import type { B } from 'y'; import "z.css"; export { c } from "w"; const d = await import("v");`).sort())
      .toEqual(["v", "w", "x", "y", "z.css"]);
  });

  it("the consumer shell has no nav rail and no Hub name", () => {
    const html = render(ConsumerLayout, { props: { children: createRawSnippet(() => ({ render: () => "<p>menu</p>" })) } }).body;
    expect(html).toContain('data-testid="consumer-shell"');
    expect(html).toContain("<p>menu</p>");
    expect(html).not.toMatch(/nav-rail|Bills of materials|Purchasing|sync-badge/);
  });
});
