/**
 * Per-workspace Unix socket / named pipe IPC bridge (stub).
 * Spec: local-agent-tool-architecture.md §1.3
 */

export interface IpcBridgeOptions {
  readonly workspaceRoot: string;
}

export async function startIpcBridge(_opts: IpcBridgeOptions): Promise<{ stop(): Promise<void> }> {
  // TODO: bind sock/pipe, write .verifier/runtime.json (0600), stream CodeLens/diagnostics
  return {
    async stop() {
      /* noop */
    },
  };
}
