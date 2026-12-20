/**
 * VS Code settings for the optional JEV description check. Default off.
 * The extension UI is a scaffold: this module only reads the contributed settings.
 */

import * as vscode from "vscode";

export interface VscodeJevSettings {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly maxDescriptionRetries: number;
}

export function readJevSettings(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("verifier")
): VscodeJevSettings {
  return {
    enabled: config.get<boolean>("jev.enabled", false),
    threshold: config.get<number>("jev.threshold", 1.5),
    maxDescriptionRetries: config.get<number>("jev.maxDescriptionRetries", 2),
  };
}
