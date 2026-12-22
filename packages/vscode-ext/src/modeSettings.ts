/**
 * VS Code settings for verification modes and the wanted behavior description.
 * Default mode is current. Wanted behavior is user-supplied.
 */

import * as vscode from "vscode";
import {
  DEFAULT_AUTO_MAX_RETRIES,
  parseVerificationMode,
  wantedDescriptionOrUndefined,
  type ProofModeConfig,
  type VerificationMode,
} from "@lean-verify/core";

export interface VscodeModeSettings {
  readonly mode: VerificationMode;
  readonly wantedBehavior: string;
  readonly autoMaxRetries: number;
}

export function readModeSettings(
  config: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("verifier")
): VscodeModeSettings {
  return {
    mode: parseVerificationMode(config.get<string>("mode", "current")),
    wantedBehavior: config.get<string>("wantedBehavior", ""),
    autoMaxRetries: config.get<number>("autoLoop.maxRetries", DEFAULT_AUTO_MAX_RETRIES),
  };
}

export function toProofModeConfig(settings: VscodeModeSettings): ProofModeConfig {
  return {
    mode: settings.mode,
    wantedDescription: wantedDescriptionOrUndefined(settings.wantedBehavior),
    autoMaxRetries: settings.autoMaxRetries,
    localMatchThreshold: 0.6,
  };
}
