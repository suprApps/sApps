#!/usr/bin/env node
// `pnpm -F @sapps/hub-node start -- --config ./hub.config.json`. See run.ts.
import { loadRunConfig, parseArgs, runHub } from "./run.js";

async function main(): Promise<void> {
  const { configPath } = parseArgs(process.argv.slice(2));
  const running = await runHub(loadRunConfig(configPath), process.env);
  const mode = running.hub.networkStatus() === "online" ? "online" : "offline: messages are queued";
  process.stdout.write(
    `sApps Hub started: ${running.hub.did} (${mode})\n` +
      `Open the Hub in your browser:\n  ${running.ui.url}\n` +
      `Keep this link private: it lets anyone on this computer use the Hub as you.\n` +
      (running.publicServer
      ? `Guests can order at (public, ${running.publicServer.secure ? "HTTPS" : "plain HTTP: use a LAN or a TLS proxy"}):\n  ${running.publicServer.url}\n`
      : "") +
      (running.ownerCreated ? `You are now this Hub's owner.\n` : "") +
      (running.userActive ? "" : `Note: your DID is not an active user of this Hub, so the agent chat will refuse.\n`) +
      `Press Ctrl+C to stop.\n`
  );
  const stop = () => {
    void running.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
