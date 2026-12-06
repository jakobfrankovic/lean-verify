/**
 * AST extraction host supporting TypeScript/JavaScript and Python with zero vscode imports.
 * Spec: mathematical-function-model.md §4.1
 */

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { CoreCallableUnit } from "./coreIr.js";
import type { MathFunctionObject, SymbolId } from "./mathIr.js";
import { lowerCoreToMfo } from "./mfoLowerer.js";
import { extractPythonCallable } from "./pyParser.js";
import { extractTypeScriptCallable } from "./tsParser.js";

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

export function detectLanguageId(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".py" || ext === ".pyi") return "python";
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") return "typescript";
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") return "javascript";
  return "typescript";
}

/**
 * Real AST extraction host (TypeScript compiler API + Python indentation parser).
 * Zero vscode imports; works headlessly on Linux, macOS, and Windows.
 */
export class RealAstHost implements TreeSitterHost {
  async extractCallable(input: ExtractSourceInput): Promise<CoreCallableUnit> {
    const lang = input.languageId || detectLanguageId(input.filePath);
    if (lang === "python") {
      return extractPythonCallable({
        filePath: input.filePath,
        sourceText: input.sourceText,
        symbol: input.symbol,
        line: input.line,
      });
    }
    if (lang === "typescript" || lang === "javascript") {
      return extractTypeScriptCallable({
        filePath: input.filePath,
        sourceText: input.sourceText,
        symbol: input.symbol,
        line: input.line,
      });
    }
    throw new Error(`Unsupported languageId "${lang}" for ${input.filePath}`);
  }
}

/**
 * Kept for backwards compatibility with scaffold tests.
 */
export class StubTreeSitterHost implements TreeSitterHost {
  async extractCallable(input: ExtractSourceInput): Promise<CoreCallableUnit> {
    void input;
    throw new Error(
      "StubTreeSitterHost.extractCallable — use RealAstHost for extraction"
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

export async function extractMfoFromSource(
  input: ExtractSourceInput,
  enricher: SemanticEnricherPort = new HeadlessNoopEnricher()
): Promise<MathFunctionObject> {
  const host = new RealAstHost();
  const coreUnit = await host.extractCallable(input);
  const enriched = await enricher.enrich(coreUnit);
  return lowerCoreToMfo(enriched);
}

export async function extractMfoFromFile(
  filePath: string,
  options?: {
    readonly symbol?: string;
    readonly line?: number;
    readonly languageId?: string;
    readonly enricher?: SemanticEnricherPort;
  }
): Promise<MathFunctionObject> {
  const sourceText = readFileSync(filePath, "utf8");
  const languageId = options?.languageId ?? detectLanguageId(filePath);
  return extractMfoFromSource(
    {
      filePath,
      sourceText,
      languageId,
      symbol: options?.symbol,
      line: options?.line,
    },
    options?.enricher
  );
}

export function brandSymbolId(raw: string): SymbolId {
  return raw as SymbolId;
}
