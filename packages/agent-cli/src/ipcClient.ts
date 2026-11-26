/**
 * Optional VS Code workspace IPC discovery client (stub).
 * Spec: local-agent-tool-architecture.md §1.3
 *
 * TODO: probe <workspace>/.verifier/runtime.json with 150ms connect timeout;
 * fall back to HeadlessNoopEnricher when absent/stale.
 */

export interface RuntimeDescriptor {
  readonly pid: number;
  readonly endpoint: string;
  readonly authNonce: string;
  readonly protocolVersion: number;
}

export async function tryConnectIpc(
  _workspaceRoot: string,
  _timeoutMs = 150
): Promise<RuntimeDescriptor | undefined> {
  // TODO: implement Unix socket / named pipe client
  return undefined;
}
