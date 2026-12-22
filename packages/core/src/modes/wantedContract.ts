import type { MathFunctionObject } from "../extraction/mathIr.js";
import { leanIdent, type FormalSpecInput } from "../lean/mfoLeanAnchor.js";
import { unwrapCliOutput, type CliLlmProvider } from "../llm/cliLlmProvider.js";

// Untrusted model output is data. Never splice model-authored Lean into Check.lean.
function render(node: unknown, params: string[], depth = 0): string {
  if (depth > 16) throw new Error("Wanted expression too deep");
  if (typeof node === "number" && Number.isSafeInteger(node)) return `(${node} : Int)`;
  if (typeof node === "string" && params.includes(node)) return leanIdent(node);
  if (Array.isArray(node)) {
    const [op, a, b, yes, no] = node;
    const sub = (value: unknown) => render(value, params, depth + 1);
    if (node.length === 3 && (op === "+" || op === "-" || op === "*")) {
      return `(${sub(a)} ${op} ${sub(b)})`;
    }
    if (node.length === 5 && op === "ifLt") {
      return `(if ${sub(a)} < ${sub(b)} then ${sub(yes)} else ${sub(no)})`;
    }
  }
  throw new Error("Unsupported wanted expression. Supply --formal-spec-post explicitly.");
}

export function requireIntegerFunction(mfo: MathFunctionObject): void {
  if (mfo.textScanner) {
    throw new Error("Text scanners need a Lean postcondition. Use --formal-spec-post with the example/csv contract.");
  }
  const names = mfo.inputs.params.map(p => leanIdent(p.originalName));
  if (mfo.soundness.grade !== "Exact" || mfo.inputs.receiver || mfo.inputs.captures.length ||
      mfo.inputs.params.some(p => p.sort.kind !== "Int") ||
      new Set(names).size !== names.length || names.some(n => ["o", "s0"].includes(n)) ||
      mfo.codomain.returnSort.kind !== "Int" || mfo.behavior.calls.length ||
      mfo.behavior.loops.length || mfo.frame.writes.length || mfo.frame.reads.length ||
      !mfo.behavior.transitions.length || mfo.behavior.transitions.some(t => t.outcome.channel !== "Ret")) {
    throw new Error("Automatic contracts require pure integer functions. Supply --formal-spec-post explicitly.");
  }
}

export async function formalizeWanted(
  wanted: string, mfo: MathFunctionObject, llm: CliLlmProvider
): Promise<FormalSpecInput> {
  requireIntegerFunction(mfo);
  const params = mfo.inputs.params.map(p => p.originalName);
  const prompt = [
    "Translate the requirement to a JSON integer expression. Do not inspect files or use tools.",
    "Return only JSON. Use a parameter name string, safe integer, or nested arrays",
    '["+", a, b], ["-", a, b], ["*", a, b], ["ifLt", a, b, thenExpr, elseExpr].',
    "Return null if ambiguous, conditional on a precondition, or unsupported.",
    "Parameters in order: " + JSON.stringify(params),
    "Requirement: " + JSON.stringify(wanted),
  ].join("\n");
  const reply = await llm.invoke(prompt, { isCancellationRequested: false });
  const json = unwrapCliOutput(reply.rawStdout).replace(/^```(?:json)?\s*|\s*```$/gi, "");
  if (json.length > 4096) throw new Error("Wanted expression too long");
  return { post: `o = Anchor.Outcome.ret (${render(JSON.parse(json), params)})` };
}
