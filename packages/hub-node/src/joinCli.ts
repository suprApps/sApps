#!/usr/bin/env node
// `pnpm -F @sapps/hub-node join -- --config ./hub.config.json --code <join code>`. See join.ts.
import { isV2Code, joinHubConfig, joinHubConfigV2, parseJoinArgs } from "./join.js";

try {
  const { configPath, code } = parseJoinArgs(process.argv.slice(2));
  const r = isV2Code(code) ? await joinHubConfigV2(configPath, code) : joinHubConfig(configPath, code);
  process.stdout.write(
    (r.added ? `Added the Seednode ${r.host} to this Hub.\n` : `This Hub already uses the Seednode ${r.host}.\n`) +
      (r.seatSeednodeSet ? `It is also set as the Seednode for seat purchases.\n` : "") +
      `Restart the Hub to use it.\n`
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
