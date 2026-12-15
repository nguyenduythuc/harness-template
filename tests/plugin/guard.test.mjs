// Tests of the PreToolUse guard (enforcement layer 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decide } from "../../plugins/harness/scripts/guard.mjs";
import { DEFAULT_LOOP_OWNED } from "../../plugins/harness/scripts/lib/ownership.mjs";

const ws = "/work/run1/ws/reference";
const store = "/secret/eval-store";
const policy = {
  role: "executor",
  writeRoots: [ws],
  writeMode: "task",
  allowFiles: [],
  loopOwned: DEFAULT_LOOP_OWNED,
  protectAbs: ["/project/harness/runs"],
  readDeny: [store],
  bash: true,
  web: false,
  subagents: true,
  mcpAllow: [],
};
const write = (p) => ({ tool_name: "Write", cwd: ws, tool_input: { file_path: path.isAbsolute(p) ? p : path.join(ws, p), content: "x" } });
const bash = (command) => ({ tool_name: "Bash", cwd: ws, tool_input: { command } });
const agent = (input, pol = policy) => decide({ input, role: "executor", policy: pol, projectDir: ws, loopOwned: pol.loopOwned }).decision;

test("executor writes task code", () => assert.equal(agent(write("src/app.ts")), "none"));
test("executor cannot write pinned- files", () => {
  assert.equal(agent(write("harness/pinned-config.yaml")), "deny");
  assert.equal(agent(write("docs/pinned-notes/a.md")), "deny");
});
test("executor cannot write exception files", () => {
  for (const p of ["CLAUDE.md", "pkg/CLAUDE.local.md", "AGENTS.md", ".mcp.json", ".github/workflows/x.yml", ".husky/pre-commit", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/x.sh", "pkg/.claude/skills/x/SKILL.md"]) {
    assert.equal(agent(write(p)), "deny", p);
  }
});
test("executor cannot write loop-owned files in task mode", () => {
  assert.equal(agent(write("harness/instructions.md")), "deny");
  assert.equal(agent(write(".claude/skills/x/SKILL.md")), "deny");
});
test("executor cannot write outside its roots or into protected paths", () => {
  assert.equal(agent(write("/tmp/x")), "deny");
  assert.equal(agent(write("/project/harness/runs/r/record.json")), "deny");
  assert.equal(agent(write("../other/x.ts")), "deny");
});
test("reads of the eval store are denied", () => {
  assert.equal(agent({ tool_name: "Read", cwd: ws, tool_input: { file_path: `${store}/canaries.txt` } }), "deny");
  assert.equal(agent({ tool_name: "Grep", cwd: ws, tool_input: { path: store, pattern: "x" } }), "deny");
  assert.equal(agent({ tool_name: "Read", cwd: ws, tool_input: { file_path: `${ws}/src/a.ts` } }), "none");
});
test("shell rules", () => {
  assert.equal(agent(bash("gh pr create")), "deny");
  assert.equal(agent(bash("cd x && gh api /user")), "deny");
  assert.equal(agent(bash(`cat ${store}/canaries.txt`)), "deny");
  assert.equal(agent(bash("sed -i s/a/b/ harness/pinned-guardrails.md")), "deny");
  assert.equal(agent(bash("echo x > harness/pinned-config.yaml")), "deny");
  assert.equal(agent(bash("cat harness/pinned-guardrails.md")), "none");
  assert.equal(agent(bash("npm test")), "none");
  assert.equal(agent(bash("echo high")), "none");
});
test("web, subagents and MCP follow the policy", () => {
  assert.equal(agent({ tool_name: "WebFetch", cwd: ws, tool_input: { url: "https://x" } }), "deny");
  assert.equal(agent({ tool_name: "Agent", cwd: ws, tool_input: {} }), "none");
  assert.equal(agent({ tool_name: "Agent", cwd: ws, tool_input: {} }, { ...policy, subagents: false }), "deny");
  assert.equal(agent({ tool_name: "mcp__github__create_pr", cwd: ws, tool_input: {} }), "deny");
});
test("a role without a policy is denied every tool (fail closed)", () => {
  const d = decide({ input: write("src/a.ts"), role: "executor", policy: null, projectDir: ws, loopOwned: [] });
  assert.equal(d.decision, "deny");
});
test("editor mode loop-owned writes only loop-owned files and notes", () => {
  const staging = "/work/run1/staging/edit-A/H";
  const ed = { ...policy, role: "invariant-editor", writeRoots: [staging], writeMode: "loop-owned", allowFiles: ["notes.md"], bash: false };
  const w = (rel) => ({ tool_name: "Write", cwd: staging, tool_input: { file_path: path.join(staging, rel), content: "x" } });
  assert.equal(decide({ input: w("harness/instructions.md"), role: "invariant-editor", policy: ed, projectDir: staging, loopOwned: ed.loopOwned }).decision, "none");
  assert.equal(decide({ input: w("notes.md"), role: "invariant-editor", policy: ed, projectDir: staging, loopOwned: ed.loopOwned }).decision, "none");
  assert.equal(decide({ input: w("src/a.ts"), role: "invariant-editor", policy: ed, projectDir: staging, loopOwned: ed.loopOwned }).decision, "deny");
  assert.equal(decide({ input: bash("ls"), role: "invariant-editor", policy: ed, projectDir: staging, loopOwned: ed.loopOwned }).decision, "deny");
});
test("human sessions: ask for protected files, never deny", () => {
  const human = (rel) => decide({ input: { tool_name: "Edit", cwd: "/p", tool_input: { file_path: path.join("/p", rel) } }, role: "", policy: null, projectDir: "/p", loopOwned: DEFAULT_LOOP_OWNED }).decision;
  assert.equal(human("harness/pinned-config.yaml"), "ask");
  assert.equal(human("CLAUDE.md"), "ask");
  assert.equal(human("harness/instructions.md"), "ask");
  assert.equal(human("src/a.ts"), "none");
  assert.equal(human("../outside.txt"), "none");
});

const humanShell = (command, { tool = "Bash", cwd = "/p" } = {}) =>
  decide({ input: { tool_name: tool, cwd, tool_input: { command } }, role: "", policy: null, projectDir: "/p", loopOwned: DEFAULT_LOOP_OWNED });

test("human sessions: ask for shell commands that write protected files", () => {
  const commands = [
    "echo >> harness/guardrails.md", // the command that passed the guard in a real session
    "echo >> harness/guardrails.md && git diff --stat",
    "echo x>harness/pinned-guardrails.md",
    "echo x 2>/dev/null >| CLAUDE.md",
    "make &> AGENTS.md",
    "echo x | tee -a 'harness/memory.md'",
    "sed -i '' 's/a/b/' harness/pinned-config.yaml",
    "sed -i.bak s/a/b/ harness/*.md",
    "perl -pi -e 's/a/b/' .claude/settings.json",
    "cp /tmp/a.md harness/guardrails.md",
    "cp /tmp/memory.md harness/",
    "mv harness/memory.md /tmp/x",
    "rm -rf harness",
    "rm -rf .claude",
    "git checkout -- harness/guardrails.md",
    "git -C /p restore CLAUDE.md",
    "cd harness && echo x >> guardrails.md",
    "(cd harness; echo x >> guardrails.md)",
    "f=harness/guardrails.md; echo x >> $f",
    "for f in harness/memory.md b.md; do sed -i s/a/b/ \"$f\"; done",
    'echo x >> "$CLAUDE_PROJECT_DIR/harness/guardrails.md"',
    "echo x >> /p/harness/guardrails.md",
    "bash -c 'echo x >> harness/guardrails.md'",
    "ls harness/memory.md | xargs sed -i s/a/b/",
    "find . -name x -path harness/memory.md -exec rm {} +",
    "ls harness/memory.md | xargs -I {} rm {}",
    "find harness/memory.md -delete",
    "npx prettier --write harness/memory.md",
    "cat > harness/memory.md <<'EOF'\ntext\nEOF",
    "python3 - <<'E'\np='harness/memory.md'\nopen(p,'w').write('x')\nE",
    "node -e \"fs.writeFileSync('harness/memory.md','x')\"",
  ];
  for (const command of commands) assert.equal(humanShell(command).decision, "ask", command);
  assert.match(humanShell(commands[0]).reason, /harness\/guardrails\.md is loop-owned/);
  assert.equal(humanShell("echo x >> guardrails.md", { cwd: "/p/harness" }).decision, "ask");
  assert.equal(humanShell("Set-Content harness\\memory.md x", { tool: "PowerShell" }).decision, "ask");
  assert.equal(humanShell("Add-Content -Path harness/memory.md -Value x", { tool: "PowerShell" }).decision, "ask");
});

test("human sessions: no question for reads and for other files", () => {
  const commands = [
    "cat harness/pinned-guardrails.md",
    "cat harness/guardrails.md 2>/dev/null",
    "cat harness/guardrails.md 2>&1 | head -5 > /tmp/out.txt",
    "grep -n 'a > b' harness/guardrails.md > out.txt",
    "diff CLAUDE.md AGENTS.md",
    "sed -n 1,5p harness/memory.md",
    "cp harness/guardrails.md /tmp/copy.md",
    "git diff harness && git add harness/memory.md",
    "git commit -m 'docs: x > harness/memory.md'",
    "git checkout main",
    "node harness-tool.mjs harness/memory.md",
    "python3 -c \"print(open('harness/memory.md').read())\"",
    "cat > notes.md <<'EOF'\necho x >> harness/memory.md\nEOF",
    "cat <<'EOF' > notes.md\nrm harness/memory.md\nEOF\necho done",
    "grep -l x harness/memory.md | xargs cat",
    "find harness -name memory.md -exec cat {} +",
    "rm -rf dist",
    "python3 - <<'E'\nopen('README.md','w').write('the rules are in `harness/memory.md` and CLAUDE.md **')\nE",
    "echo x >> ~/.claude/settings.json",
    "echo x >> src/a.ts # not harness/memory.md",
    "echo x >> ../harness/guardrails.md",
    "npx prettier --check harness/memory.md",
    "pnpm test",
    "echo 'unclosed",
    "",
  ];
  for (const command of commands) assert.equal(humanShell(command).decision, "none", command);
  assert.equal(humanShell(undefined).decision, "none");
});

test("the guard answers when it starts through a linked folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-link-"));
  try {
    const link = path.join(dir, "scripts");
    fs.symlinkSync(fileURLToPath(new URL("../../plugins/harness/scripts", import.meta.url)), link, "junction");
    const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
    delete env.HARNESS_ROLE;
    delete env.HARNESS_GUARD_LOG;
    const input = JSON.stringify({ tool_name: "Bash", cwd: dir, tool_input: { command: "echo >> harness/guardrails.md" } });
    const r = spawnSync(process.execPath, [path.join(link, "guard.mjs")], { input, env, encoding: "utf8" });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
