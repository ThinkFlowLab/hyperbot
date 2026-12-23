import { randomUUID, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { desktopIdPattern } from "@hyperbot/computer-protocol";

function root(pem: string) {
  try {
    if (typeof pem !== "string" || pem.length > 32768) return;
    const match = /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----$/.exec(pem.trim());
    if (!match) return;
    const certificate = new X509Certificate(pem.trim());
    if (certificate.ca && certificate.checkIssued(certificate) && certificate.verify(certificate.publicKey)
      && certificate.raw.toString("base64") === match[1].replace(/[\r\n]/g, "")
      && Date.parse(certificate.validFrom) <= Date.now() && Date.parse(certificate.validTo) > Date.now()) return certificate;
  } catch { /* Invalid public input. */ }
}

/** This private directory must be shared with the local Docker daemon, never a desktop home. */
export class DesktopTrust {
  constructor(private directory: string) {
    if (!isAbsolute(directory) || /[,\r\n]/.test(directory)) throw new Error("Invalid desktop trust directory");
  }
  private path(id: string) {
    if (!desktopIdPattern.test(id)) throw new Error("Invalid desktop identifier");
    return join(this.directory, id + ".crt");
  }
  async set(id: string, pem: string | null) {
    const path = this.path(id);
    if (pem === null) { await rm(path, { force: true }); return true; }
    const certificate = root(pem);
    if (!certificate) return false;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, certificate.toString() + "\n", { flag: "wx", mode: 0o644 });
      await chmod(temp, 0o644); // Public root must be readable by the unprivileged container even under umask 077.
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
    return true;
  }
  async read(id: string) {
    const path = this.path(id);
    let text;
    try { text = await readFile(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const certificate = root(text);
    if (!certificate) throw new Error("Invalid stored desktop CA");
    return { path, fingerprint: certificate.fingerprint256 };
  }
}
