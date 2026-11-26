/**
 * SemanticEnricherPort via VS Code Hover / TypeDefinition / DocumentSymbol (stub).
 * Spec: mathematical-function-model.md §4.1 Stage 2
 */

import type { CoreCallableUnit, SemanticEnricherPort } from "@lean-verify/core";

export class VscodeLspEnricher implements SemanticEnricherPort {
  async enrich(unit: CoreCallableUnit): Promise<CoreCallableUnit> {
    // TODO: bounded-timeout (~150ms) LSP queries through Extension Host
    return unit;
  }
}
