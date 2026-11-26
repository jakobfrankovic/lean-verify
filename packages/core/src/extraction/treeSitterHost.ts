/**
 * Tree-sitter CST extraction host (stub).
 *
 * TODO(extraction):
 * - Load web-tree-sitter WASM pool
 * - Register language .scm query packs (python / typescript / rust / …)
 * - Locate callable CST nodes by symbol or line
 * - Lower CST → CoreIR via thin language adapters
 *
 * Spec: mathematical-function-model.md §4.1 Stage 1
 */

import type { CoreCallableUnit } from "./coreIr.js";
import type { SymbolId } from "./mathIr.js";

export interface ExtractSourceInput {
  readonly filePath: string;
  readonly sourceText: string;
  readonly languageId: string;
  readonly symbol?: string;
  readonly line?: number;
}

export interface TreeSitterHost {
  extractCallable(input: ExtractSourceInput): Promise<CoreCallableUnit>;
}

/**
 * Stub: rejects until tree-sitter adapters land.
 * CI must not require tree-sitter grammars for smoke green.
 */
export class StubTreeSitterHost implements TreeSitterHost {
  async extractCallable(input: ExtractSourceInput): Promise<CoreCallableUnit> {
    // TODO: implement web-tree-sitter extraction
    void input;
    throw new Error(
      "TODO: StubTreeSitterHost.extractCallable — tree-sitter extraction not implemented yet"
    );
  }
}

/** Semantic enrichment port (LSP optional; headless noop is sound). */
export interface SemanticEnricherPort {
  enrich(unit: CoreCallableUnit): Promise<CoreCallableUnit>;
}

export class HeadlessNoopEnricher implements SemanticEnricherPort {
  async enrich(unit: CoreCallableUnit): Promise<CoreCallableUnit> {
    return unit;
  }
}

export function brandSymbolId(raw: string): SymbolId {
  return raw as SymbolId;
}
