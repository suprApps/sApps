#!/usr/bin/env node
// `pnpm -F @sapps/seednode start -- --config ./seednode.config.json`. See run.ts.
import { joinCodeFromAddrs } from "@sapps/p2p-core";
import { loadSeednodeConfig, parseSeednodeArgs, runSeednode } from "./run.js";

async function main(): Promise<void> {
  const { configPath } = parseSeednodeArgs(process.argv.slice(2));
  let seedDid = "";
  const seed = await runSeednode(loadSeednodeConfig(configPath), process.env, {
    onAddrsChange: (addrs) => {
      process.stdout.write(`public address now: ${JSON.stringify(addrs)}\n`);
      const c = seedDid ? joinCodeFromAddrs(seedDid, addrs) : null;
      if (c) process.stdout.write(`Join code now:\n  ${c}\n`);
    },
  });
  seedDid = seed.did;
  const joinCode = joinCodeFromAddrs(seed.did, seed.addrs);
  process.stdout.write(
    `sApps Seednode started: ${seed.did}\n` +
      (joinCode
        ? `Join code (share it with your Hubs; it has no secret):\n  ${joinCode}\n` +
          `On a Hub run: pnpm -F @sapps/hub-node join --config <hub config> --code <join code>\n`
        : `No public address yet, so no join code. Set announceAddrs or announceHost + tls in the Seednode config.\n`) +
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
