/**
 * Cross-platform Python interpreter resolver.
 * On Windows, avoids the broken Microsoft Store `python3` alias by preferring `python` and `py -3`.
 */

import { spawnSync } from "node:child_process";

export interface PythonCommand {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

export function resolvePythonCommand(
  platform: NodeJS.Platform = process.platform
): PythonCommand | undefined {
  const candidates: readonly PythonCommand[] =
    platform === "win32"
      ? [
          { command: "python", prefixArgs: [] },
          { command: "py", prefixArgs: ["-3"] },
        ]
      : [
          { command: "python3", prefixArgs: [] },
          { command: "python", prefixArgs: [] },
        ];

  for (const cand of candidates) {
    const res = spawnSync(cand.command, [...cand.prefixArgs, "--version"], {
      shell: false,
      stdio: "pipe",
      timeout: 5000,
    });
    if (res.status === 0) {
      const out = `${res.stdout?.toString("utf8") ?? ""}${res.stderr?.toString("utf8") ?? ""}`;
      if (/Python\s+3\./i.test(out)) {
        return cand;
      }
    }
  }
  return undefined;
}
