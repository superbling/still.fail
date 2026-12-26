// Which station a release laid out by a test runs: the launcher starts `station/stillfail-station-pion` alone, so the
// last release on Node (scripts/last-node-release.sh) is run by putting `fake/node-engine.sh` there, its `main.js`
// beside it.
import { chmodSync, copyFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/// The Node station as the launcher's program (Unix).
export const nodeEngine = fileURLToPath(new URL("./fake/node-engine.sh", import.meta.url));

/// The station a drill gives its launcher: the one named to the run (`STILLFAIL_STATION_PION`), never another in its place.
export function stationProgram(): string {
  const named = process.env.STILLFAIL_STATION_PION;
  if (!named) throw new Error("STILLFAIL_STATION_PION names no station: run under `node scripts/native.ts run station-pion -- …`");
  return named;
}

/// `program` put in place in `<app>/station` as an update puts one, renamed over the one running: written into, it is busy.
export function installEngine(app: string, program: string) {
  const at = join(app, "station", "stillfail-station-pion");
  rmSync(`${at}.next`, { force: true });
  copyFileSync(program, `${at}.next`);
  chmodSync(`${at}.next`, 0o755);
  renameSync(`${at}.next`, at);
}
