# Example: verify `add`

Open [`add.ts`](./add.ts). It is one self-contained function.

Leave JEV off. Do not pass `--jev`, and leave `verifier.jev.enabled` unchecked.

From the repo root:

```bash
pnpm install
pnpm --filter @lean-verify/core build
pnpm --filter @lean-verify/agent-cli build
```

Verification needs Lean 4 on `PATH`. The CLI LLM defaults to `cursor-agent` (`agent` on `PATH`). Pass `--provider` if you use another supported CLI.

## CLI

Default mode is **current**.

```bash
node packages/agent-cli/dist/cliMain.js verify example/add.ts --symbol add --mode current
```

**human** shows the proved description next to the wanted description, then stops for you to decide:

```bash
node packages/agent-cli/dist/cliMain.js verify example/add.ts --symbol add --mode human --wanted "Return the sum of the two input integers."
```

**auto** changes the code, proves again, and compares until the match is close or a stop condition hits:

```bash
node packages/agent-cli/dist/cliMain.js verify example/add.ts --symbol add --mode auto --wanted "Return the sum of the two input integers." --auto-retries 3
```

## VS Code

1. Open `example/add.ts` and place the cursor in `add`.
2. Set `verifier.mode` to `current`, `human`, or `auto`.
3. For `human` and `auto`, set `verifier.wantedBehavior` (or enter it when asked).
4. Run **Verifier: Verify Active Unit**.

## Where the proved description appears

After Lean accepts a proof, the proved description is shown in the CLI output or in the VS Code result view. It is not written to a file.
