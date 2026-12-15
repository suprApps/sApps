#!/usr/bin/env node
// `pnpm -F @sapps/seednode start -- --config ./seednode.config.json`. See run.ts.
import { loadSeednodeConfig, parseSeednodeArgs, runSeednode } from "./run.js";

async function main(): Promise<void> {
  const { configPath } = parseSeednodeArgs(process.argv.slice(2));
  const seed = await runSeednode(loadSeednodeConfig(configPath), process.env, {
    onAddrsChange: (addrs) => {
      process.stdout.write(`public address now: ${JSON.stringify(addrs)}\n`);
    },
  });
  process.stdout.write(
    `sApps Seednode started: ${seed.did}\n` +
      `Connection code (share it with your Hubs; it has no secret and does not change when the address does):\n  ${seed.connectionCode}\n` +
      `On a Hub run: pnpm -F @sapps/hub-node join --config <hub config> --code <connection code>\n` +
      `Or give a Hub this in its hub.config.json:\n` +
      `  "seednode": ${JSON.stringify({ did: seed.did, addrs: seed.addrs })}\n` +
      `Press Ctrl+C to stop.\n`
  );
  const stop = () => {
    void seed.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
