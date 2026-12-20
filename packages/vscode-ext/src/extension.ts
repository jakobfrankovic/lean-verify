/**
 * VS Code Extension Host entry (scaffold).
 * Spec: local-agent-tool-architecture.md §1.1 / §3.3–§3.4
 *
 * TODO:
 * - CodeLens provider for Verified / SoundnessLimited badges
 * - Diagnostics from MFO.sourceMap
 * - vscode.lm.registerTool bindings
 * - IPC bridge server + VscodeLspEnricher
 * - installAgentTool shim → ~/.verifier/bin/verifier
 */

import * as vscode from "vscode";
import { readJevSettings } from "./jevSettings.js";

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("verifier.inspectMathIr", async () => {
      // TODO: run extraction pipeline on active editor selection / symbol
      const jev = readJevSettings();
      await vscode.window.showInformationMessage(
        `Lean Verify: Inspect Math IR is a scaffold stub (extraction TODO). JEV description check: ${
          jev.enabled ? "on" : "off"
        } (setting verifier.jev.enabled; score is not a verification result).`
      );
    }),
    vscode.commands.registerCommand("verifier.installAgentTool", async () => {
      // TODO: materialize ~/.verifier/bin/verifier + merge MCP configs
      await vscode.window.showInformationMessage(
        "Lean Verify: Install Local Agent Tool is a scaffold stub."
      );
    }),
    vscode.commands.registerCommand("verifier.uninstallAgentTool", async () => {
      // TODO: remove verifier MCP keys only
      await vscode.window.showInformationMessage(
        "Lean Verify: Uninstall Local Agent Tool is a scaffold stub."
      );
    })
  );
}

export function deactivate(): void {
  // TODO: tear down IPC bridge
}
