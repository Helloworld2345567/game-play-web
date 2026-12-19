import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "ym-room-e2e-"));
const server = spawn("cargo", ["run", "--locked", "--manifest-path", "rust-server/Cargo.toml"], {
  stdio: "inherit",
  env: { ...process.env, DATA_DIR: data, BIND_ADDR: "127.0.0.1:18081", PUBLIC_ORIGIN: "", ASSET_DIR: "standalone-dist" },
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.kill(signal));
server.on("exit", code => {
  rmSync(data, { recursive: true, force: true });
  process.exitCode = code ?? 0;
});
