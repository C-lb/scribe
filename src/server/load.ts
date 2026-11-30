import { execFile } from "node:child_process";

/**
 * How hard the machine is working while Scribe records, for the readout in
 * the recording bar. Two inputs: macOS's own memory pressure level, and how
 * far transcription has fallen behind the audio.
 */

export type Pressure = 1 | 2 | 4;
export type Load = "normal" | "heavy" | "critical";

/** Runs a program and resolves with its stdout. Injectable for tests. */
export type Exec = (file: string, args: string[]) => Promise<string>;

/** More than this far behind counts as heavy, whatever the pressure. */
export const BEHIND_HEAVY_MS = 5000;

const SYSCTL_TIMEOUT_MS = 1000;

const defaultExec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: SYSCTL_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });

/**
 * `sysctl -n kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning,
 * 4 critical. Null when it cannot be read (not a Mac, or sysctl failed), and
 * the readout then treats the pressure as normal.
 */
export async function readPressure(exec?: Exec): Promise<Pressure | null> {
  const run = exec ?? (process.platform === "darwin" ? defaultExec : null);
  if (!run) return null;
  try {
    const value = Number((await run("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])).trim());
    return value === 1 || value === 2 || value === 4 ? value : null;
  } catch {
    return null;
  }
}

export function loadLevel({ pressure, behindMs }: { pressure: Pressure | null; behindMs: number }): Load {
  const level = pressure ?? 1;
  if (level === 4) return "critical";
  if (level === 2 || behindMs > BEHIND_HEAVY_MS) return "heavy";
  return "normal";
}
