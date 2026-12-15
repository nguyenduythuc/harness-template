// Find the files that a shell command writes. No dependencies: the guard runs this on each shell call.
//
// This is a best-effort reader of shell text, not a shell. It finds the usual ways to write a file:
// redirects, tee, sed -i, cp, mv, rm, git checkout, and inline scripts. It does not find a write
// inside a script file, inside "$(...)" in double quotes, or behind an encoded string. The CI guard
// is the layer that sees each change.

import os from "node:os";
import path from "node:path";
import { classify, matchGlob, normalize, relativeTo } from "./ownership.mjs";

const WRAPPERS = new Set(["sudo", "command", "env", "time", "nohup", "exec", "builtin", "then", "do", "else", "if", "while", "!", "{"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const INTERPRETERS = /^(python[\d.]*|node|perl|ruby|deno|bun|osascript)$/;
// Commands that write each file they name.
const WRITE_ALL = new Set(["tee", "rm", "unlink", "mv", "touch", "truncate", "chmod", "chown", "shred",
  "set-content", "add-content", "clear-content", "out-file", "remove-item", "move-item", "rename-item", "new-item"]);
// Commands that write only the last file they name.
const WRITE_LAST = new Set(["cp", "ln", "install", "rsync", "copy-item"]);
const GIT_WRITES = new Set(["checkout", "restore", "rm", "mv"]);
// Words that show that an inline script writes a file.
const SCRIPT_WRITES = /write|open\([^)]*['"][wax]b?\+?['"]|append|unlink|remove|rename|copy|truncate|replace|rmSync|rmtree/i;

/**
 * Split shell text into simple commands.
 * @returns {{words: string[], redirects: string[], bodies: string[]}[]} `bodies` holds the heredoc text.
 */
export function parseCommands(text, { backslashEscapes = true } = {}) {
  const commands = [];
  const waiting = []; // heredocs that start on this line: their text comes after the newline
  let cmd = { words: [], redirects: [], bodies: [] };
  let word = null;
  let redirect = null; // "write", "skip" or "heredoc": the role of the next word

  const endWord = () => {
    if (word === null) return;
    if (redirect === "write") cmd.redirects.push(word);
    else if (redirect === "heredoc") waiting.push({ cmd, end: word.replace(/^-/, "") });
    else if (redirect === null) cmd.words.push(word);
    redirect = null;
    word = null;
  };
  const endCommand = () => {
    endWord();
    redirect = null;
    if (cmd.words.length || cmd.redirects.length) commands.push(cmd);
    cmd = { words: [], redirects: [], bodies: [] };
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && backslashEscapes) {
      i += 1;
      if (text[i] !== "\n" && i < text.length) word = (word ?? "") + text[i];
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      word = (word ?? "") + text.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      word = word ?? "";
      for (i += 1; i < text.length && text[i] !== '"'; i++) {
        if (backslashEscapes && text[i] === "\\" && '"\\$`'.includes(text[i + 1])) i += 1;
        word += text[i];
      }
    } else if (c === "#" && word === null) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
    } else if (c === "\n") {
      endCommand();
      for (const doc of waiting.splice(0)) {
        const lines = text.slice(i + 1).split("\n");
        const last = lines.findIndex((line) => line.trim() === doc.end);
        const body = lines.slice(0, last === -1 ? lines.length : last);
        doc.cmd.bodies.push(body.join("\n"));
        i += body.join("\n").length + (body.length ? 1 : 0) + (last === -1 ? 0 : lines[last].length);
      }
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
    } else if (c === ">" || c === "<") {
      // "2>" and "&>": the number or "&" belongs to the redirect, not to a word.
      if (word !== null && /^\d$/.test(word)) word = null;
      endWord();
      if (text.startsWith("<<<", i)) {
        i += 2;
        redirect = "skip";
      } else if (text.startsWith("<<", i)) {
        i += 1;
        redirect = "heredoc";
      } else if (c === "<") {
        redirect = "skip";
      } else {
        if (text[i + 1] === ">" || text[i + 1] === "|") i += 1;
        if (text[i + 1] === "&") {
          i += 1;
          redirect = /[\d-]/.test(text[i + 1] ?? "") ? "skip" : "write";
        } else {
          redirect = "write";
        }
      }
    } else if (c === "&" && text[i + 1] === ">") {
      endWord();
    } else if (";|&()`".includes(c)) {
      endCommand();
    } else {
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return commands;
}

/** The files that one command names as write targets, as text. */
function writeArgs(name, args, words) {
  const files = args.filter((a) => !a.startsWith("-"));
  if (WRITE_ALL.has(name)) return files;
  if (WRITE_LAST.has(name)) {
    const dest = files[files.length - 1];
    if (files.length < 2) return [];
    // The destination can be a folder: then the new file has the name of the source.
    return [dest, ...files.slice(0, -1).map((src) => `${dest}/${path.posix.basename(normalize(src))}`)];
  }
  if (name === "dd") return args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
  if ((name === "sed" || name === "perl") && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) return files;
  if (name === "git") {
    const at = args.findIndex((a) => GIT_WRITES.has(a));
    return at === -1 ? [] : args.slice(at + 1).filter((a) => !a.startsWith("-"));
  }
  if (words.includes("--write") || words.includes("--fix")) return files; // prettier, eslint
  return [];
}

/** The command that xargs or find starts, as words, or null. */
function innerCommand(name, args) {
  let rest = null;
  if (name === "xargs") {
    const at = args.findIndex((a) => WRITE_ALL.has(a) || WRITE_LAST.has(a) || a === "sed" || a === "perl" || a === "git");
    rest = at === -1 ? null : args.slice(at);
  } else if (name === "find") {
    if (args.includes("-delete")) return ["rm"];
    const at = args.findIndex((a) => /^-(exec|execdir|ok)$/.test(a));
    rest = at === -1 ? null : args.slice(at + 1);
  }
  return rest && rest.length ? [path.posix.basename(normalize(rest[0])), ...rest.slice(1)] : null;
}

/**
 * Find the first protected file that a shell command writes.
 * @returns {{rel: string, cls: string, target: string} | null}
 */
export function protectedShellWrite({ command, cwd, projectDir, loopOwned, powershell = false }) {
  const globs = loopOwned || [];
  const vars = new Map([["CLAUDE_PROJECT_DIR", projectDir], ["PWD", cwd]]);
  const expand = (s) => s
    .replace(/^~(?=$|[\\/])/, () => os.homedir())
    .replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => vars.get(a ?? b) ?? all);
  // Known protected files, to test a target that has a wildcard.
  const samples = [...globs.filter((g) => !g.includes("*")), "harness/pinned-config.yaml", "harness/pinned-guardrails.md",
    "CLAUDE.md", "AGENTS.md", ".claude/settings.json"];

  const check = (raw, dir) => {
    const target = path.resolve(dir, expand(raw));
    const rel = relativeTo(projectDir, target);
    if (rel === null) return null;
    const cls = classify(rel, globs);
    if (cls !== "task") return { rel, cls, target };
    if (/[*?{]/.test(rel)) {
      const hit = samples.find((s) => matchGlob(rel, s));
      if (hit) return { rel: hit, cls: classify(hit, globs), target };
    }
    return null;
  };
  // A folder that holds protected files: a problem only for a command that removes or moves it.
  const checkFolder = (raw, dir) => {
    const target = path.resolve(dir, expand(raw));
    const rel = relativeTo(projectDir, target);
    if (rel === null) return null;
    const inside = samples.find((s) => rel === "" || s.startsWith(`${rel}/`));
    return inside ? { rel: inside, cls: classify(inside, globs), target } : null;
  };
  const firstHit = (tokens, dir) => {
    for (const token of tokens) {
      // "*" alone is usually not a file name in such text, so a wildcard needs a folder in front.
      if (token.startsWith("-") || (/[*?{]/.test(token) && !/^[\w.-]+\//.test(token))) continue;
      const hit = check(token, dir);
      if (hit) return hit;
    }
    return null;
  };
  // A write target has a variable that this reader does not know: use each file name in the command.
  const namedInCommand = (text, dir) => firstHit(text.split(/[\s'"`;|&()<>=]+/).filter(Boolean), dir);
  // An inline script: use only a complete string literal. A name inside a longer text is not a target.
  const namedInScript = (text, dir) => firstHit(text.match(/(?<=['"])[^\s'"`]+(?=['"])/g) ?? [], dir);

  const scan = (text, startDir, depth) => {
    let dir = startDir;
    for (const { words: all, redirects, bodies } of parseCommands(text, { backslashEscapes: !powershell })) {
      const words = all.slice();
      while (words.length) {
        const assign = words[0].match(/^(\w+)=(.*)$/s);
        if (assign) vars.set(assign[1], expand(assign[2]));
        else if (!WRAPPERS.has(words[0])) break;
        words.shift();
      }
      const name = path.posix.basename(normalize(words[0] ?? "")).toLowerCase();
      const args = words.slice(1);
      if (name === "cd" || name === "pushd") {
        if (args[0] && args[0] !== "-") dir = path.resolve(dir, expand(args[0]));
        continue;
      }

      const files = [...redirects, ...writeArgs(name, args, words)];
      // xargs and find get the file names while they run: treat the target as unknown.
      const inner = innerCommand(name, args);
      if (inner && writeArgs(inner[0], [...inner.slice(1), "a", "b"], inner).length) files.push("$UNKNOWN");
      for (const file of files) {
        const hit = check(file, dir) ?? (/\$/.test(expand(file)) ? namedInCommand(text, dir) : null);
        if (hit) return hit;
      }
      if (["rm", "mv", "remove-item", "move-item"].includes(name)) {
        for (const file of writeArgs(name, args, words)) {
          const hit = checkFolder(file, dir);
          if (hit) return hit;
        }
      }

      const scripts = [...args.filter((_, i) => /^-(\w*c|e|p|pe|ne|-eval|-command)$/i.test(args[i - 1] ?? "")), ...bodies];
      for (const script of scripts) {
        const hit = SHELLS.has(name) || /^(pwsh|powershell)(\.exe)?$/.test(name)
          ? depth < 3 && scan(script, dir, depth + 1)
          : INTERPRETERS.test(name) && SCRIPT_WRITES.test(script) && namedInScript(script, dir);
        if (hit) return hit;
      }
    }
    return null;
  };

  return scan(String(command), cwd, 0);
}
