// The service launcher's passphrase reader, with a fake PowerShell: fixed command, path only via env, no output leaked on failure.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { readPassphrase, UNPROTECT_COMMAND } from "../scripts/seednodeLaunch.js";

describe("seednode launcher", () => {
  it("runs powershell.exe -NoProfile -NonInteractive -Command <fixed text>, no script file, path in the environment", () => {
    let seen: { file: string; args: string[]; env: NodeJS.ProcessEnv } | null = null;
    const pass = readPassphrase("C:\\x\\p.dpapi", (file, args, env) => { seen = { file, args, env }; return Buffer.from("s3cret ü").toString("base64") + "\r\n"; }, "C:\\Windows");
    expect(pass).toBe("s3cret ü");
    expect(seen!.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(seen!.args).toEqual(["-NoProfile", "-NonInteractive", "-Command", UNPROTECT_COMMAND]);
    expect(seen!.env.SAPPS_PASS_FILE).toBe("C:\\x\\p.dpapi");
    expect(UNPROTECT_COMMAND).not.toContain("x\\p.dpapi");
  });
  it("a failing or empty read throws without echoing the tool's output", () => {
    expect(() => readPassphrase("f", () => { throw new Error("TOPSECRET-OUTPUT"); })).toThrow(/cannot unprotect f/);
    expect(() => readPassphrase("f", () => { throw new Error("TOPSECRET-OUTPUT"); })).not.toThrow(/TOPSECRET/);
    expect(() => readPassphrase("f", () => "")).toThrow(/empty/);
  });
  it("uses execFile/spawn with shell:false only", () => {
    const src = readFileSync(new URL("../scripts/seednodeLaunch.ts", import.meta.url), "utf8");
    expect(src.match(/shell:\s*false/g)).toHaveLength(2);
    expect(src).not.toMatch(/shell:\s*true|\bexecSync\(|\bexec\(/);
  });
});
