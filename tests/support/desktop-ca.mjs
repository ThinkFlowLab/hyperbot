import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function desktopAuthority(directory) {
  function openssl(...args) { execFileSync("openssl", args, { cwd: directory, stdio: "ignore" }); }
  const opts = ["-newkey", "rsa:2048", "-nodes", "-sha256"];
  openssl("req", "-x509", ...opts, "-days", "1", "-subj", "/CN=Desktop Test Root",
    "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "root.pem");
  openssl("req", "-new", ...opts, "-subj", "/CN=localhost", "-keyout", "server.key", "-out", "server.csr");
  writeFileSync(join(directory, "leaf.ext"), "basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost,DNS:allowed.test\n");
  openssl("x509", "-req", "-in", "server.csr", "-CA", "root.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-extfile", "leaf.ext", "-out", "server.pem");
  return readFileSync(join(directory, "root.pem"), "utf8");
}
