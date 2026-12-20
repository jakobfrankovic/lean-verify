/**
 * Compare a proved description to a wanted description.
 * The score is never a verification result.
 */

import type { JevCheckConfig, JevClient } from "../jev/types.js";
import type { WantedMatchClient } from "./types.js";

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "is",
  "are",
  "be",
  "by",
  "with",
  "that",
  "this",
  "from",
  "as",
  "at",
]);

export function tokenizeDescription(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9≤≥_+\-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Fraction of wanted-description tokens that also appear in the proved description. */
export function localWantedMatchScore(provedDescription: string, wantedDescription: string): number {
  const wanted = tokenizeDescription(wantedDescription);
  if (wanted.length === 0) return 0;
  const proved = new Set(tokenizeDescription(provedDescription));
  let hit = 0;
  for (const token of wanted) {
    if (proved.has(token)) hit += 1;
  }
  return hit / wanted.length;
}

export class LocalWantedMatchClient implements WantedMatchClient {
  async scoreWantedMatch(input: {
    readonly provedDescription: string;
    readonly wantedDescription: string;
  }): Promise<{ score: number }> {
    return {
      score: localWantedMatchScore(input.provedDescription, input.wantedDescription),
    };
  }
}

export function jevWantedMatchClient(client: JevClient, config: JevCheckConfig): WantedMatchClient {
  return {
    async scoreWantedMatch(input) {
      if (client.scoreWantedMatch) {
        return client.scoreWantedMatch({
          ...input,
          timeoutMs: input.timeoutMs || config.timeoutMs,
        });
      }
      throw new Error("JEV client does not implement wanted-description matching");
    },
  };
}
