// Test-only: a self-signed certificate made with the openssl command at test time, in a temp dir. Nothing is committed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GIT_OPENSSL = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";

export type TestCert = { dir: string; certPath: string; keyPath: string; cert: string; key: string; remove(): void };

/** A certificate valid for `host` (DNS name) and 127.0.0.1. Throws if openssl is not installed. */
export function makeSelfSignedCert(host: string): TestCert {
  const dir = mkdtempSync(join(tmpdir(), "sapps-cert-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  const bin = process.platform === "win32" && existsSync(GIT_OPENSSL) ? GIT_OPENSSL : "openssl";
  execFileSync(bin, [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
    "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host},IP:127.0.0.1`, "-keyout", keyPath, "-out", certPath,
  ], { stdio: "pipe" });
  return { dir, certPath, keyPath, cert: readFileSync(certPath, "utf8"), key: readFileSync(keyPath, "utf8"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}