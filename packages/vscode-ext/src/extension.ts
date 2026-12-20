/**
 * VS Code Extension Host entry.
 * Spec: local-agent-tool-architecture.md §1.1 / §3.3–§3.4
 */

import * as vscode from "vscode";
import {
  DiskAnchorStore,
  DiskProofCache,
  RealCliLlmProvider,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  verifyUnit,
  type AgentToolDeps,
  type CliProviderKind,
} from "@lean-verify/core";
import { readJevSettings } from "./jevSettings.js";
import { readModeSettings, toProofModeConfig } from "./modeSettings.js";
import { join } from "node:path";

function workspaceRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
}

function buildDeps(root: string): AgentToolDeps {
  const llm = vscode.workspace.getConfiguration("verifier");
  const jev = readJevSettings();
  const modes = readModeSettings();
  const provider = (llm.get<string>("llm.provider", "cursor-agent") || "cursor-agent") as CliProviderKind;
  const modelOverride = llm.get<string>("llm.modelOverride", "") || undefined;
  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: new RealLeanKernelVerifier(),
    llm: new RealCliLlmProvider({
      provider,
      modelOverride: modelOverride?.trim() ? modelOverride.trim() : undefined,
      timeoutMs: llm.get<number>("llm.timeoutMs", 60000),
    }),
    workspaceRoot: root,
    anchorStore: new DiskAnchorStore(join(root, ".verifier", "anchors")),
    proofCache: new DiskProofCache(join(root, ".verifier", "cache")),
    jev: {
      enabled: jev.enabled,
      threshold: jev.threshold,
      maxDescriptionRetries: jev.maxDescriptionRetries,
      timeoutMs: 30_000,
    },
    proofMode: toProofModeConfig(modes),
  };
}

async function showResultDocument(title: string, body: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({
    content: body,
    language: "markdown",
  });
  await vscode.window.showTextDocument(doc, { preview: true });
  void title;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("verifier.inspectMathIr", async () => {
      const jev = readJevSettings();
      const modes = readModeSettings();
      await vscode.window.showInformationMessage(
        `Lean Verify: Inspect Math IR is a scaffold stub (extraction TODO). Mode: ${modes.mode}. JEV description check: ${
          jev.enabled ? "on" : "off"
        } (setting verifier.jev.enabled; score is not a verification result).`
      );
    }),
    vscode.commands.registerCommand("verifier.verifyActiveUnit", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        await vscode.window.showErrorMessage("Lean Verify: open a source file first.");
        return;
      }
      const modes = readModeSettings();
      let wanted = modes.wantedBehavior.trim();
      if ((modes.mode === "human" || modes.mode === "auto") && !wanted) {
        const entered = await vscode.window.showInputBox({
          title: "Wanted behavior description",
          prompt:
            "Human-in-the-loop and auto-loop need a wanted behavior description. Leave empty to fall back to current behavior.",
          placeHolder: "Describe the behavior you want this function to have",
        });
        wanted = entered?.trim() ?? "";
      }

      const root = workspaceRoot();
      const deps = {
        ...buildDeps(root),
        proofMode: {
          ...toProofModeConfig(modes),
          wantedDescription: wanted || undefined,
        },
      };
      const file = editor.document.uri.fsPath;
      const line = editor.selection.active.line + 1;

      try {
        const result = await verifyUnit(
          {
            file,
            line,
            verificationMode: modes.mode,
            wantedDescription: wanted || undefined,
            autoMaxRetries: modes.autoMaxRetries,
          },
          deps
        );

        const lines = [
          `# Lean Verify result`,
          ``,
          `Status: **${result.status}**`,
          `Mode: ${result.proofMode?.mode ?? modes.mode}`,
          ``,
        ];
        if (result.descriptionFilePath) {
          lines.push(
            `Saved descriptions: \`${result.descriptionFilePath}\``,
            ``,
            `The saved description file is not a Verified result. Lean remains the only source of that status.`,
            ``
          );
        }
        if (result.provedDescription) {
          lines.push(`## Proved description`, ``, result.provedDescription, ``);
        }
        if (result.proofMode?.message) {
          lines.push(result.proofMode.message, ``);
        }
        if (result.proofMode?.comparison) {
          lines.push(
            `## Wanted description`,
            ``,
            result.proofMode.comparison.wantedDescription,
            ``,
            `## Comparison`,
            ``,
            result.proofMode.comparison.jevCalled
              ? `JEV wanted-match score: ${result.proofMode.comparison.matchScore ?? "unavailable"} (not a verification result)`
              : `JEV is off. Both descriptions are shown. JEV was not called.`,
            ``
          );
        }
        if (result.proofMode?.autoLoop) {
          lines.push(
            `Auto loop stopped: ${result.proofMode.autoLoop.stopReason}`,
            ``,
            `## Last proved behavior`,
            ``,
            result.proofMode.autoLoop.lastProvedDescription ?? "(none)",
            ``
          );
        }
        await showResultDocument("Lean Verify", lines.join("\n"));

        if (result.proofMode?.awaitingUserDecision) {
          const saved = result.descriptionFilePath
            ? ` Descriptions saved: ${result.descriptionFilePath}. The saved file is not a Verified result.`
            : "";
          const choice = await vscode.window.showInformationMessage(
            `Human-in-the-loop: compare the proved description with the wanted description.${saved}`,
            "Accept",
            "Reject"
          );
          if (choice) {
            await vscode.window.showInformationMessage(
              `User decision: ${choice}. Lean status remains ${result.status}.`
            );
          }
        } else {
          const saved = result.descriptionFilePath
            ? ` Descriptions saved: ${result.descriptionFilePath}. The saved file is not a Verified result.`
            : "";
          await vscode.window.showInformationMessage(
            `Lean Verify: ${result.status} (mode ${result.proofMode?.mode ?? modes.mode}). A match score is not a Verified result.${saved}`
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await vscode.window.showErrorMessage(`Lean Verify failed: ${message}`);
      }
    }),
    vscode.commands.registerCommand("verifier.installAgentTool", async () => {
      await vscode.window.showInformationMessage(
        "Lean Verify: Install Local Agent Tool is a scaffold stub."
      );
    }),
    vscode.commands.registerCommand("verifier.uninstallAgentTool", async () => {
      await vscode.window.showInformationMessage(
        "Lean Verify: Uninstall Local Agent Tool is a scaffold stub."
      );
    })
  );
}

export function deactivate(): void {
  // IPC bridge remains a scaffold.
}
