// Port of a Python REPL skin (see ER8411.md). Banner, prompt, messages, status lines, tables,
// progress and goodbye follow the Python original. Differences: no prompt_toolkit (node:readline
// gives line editing and history), and the CLI passes a history file in its state directory
// (the default is ~/.<name>/history).
// No dependencies; plain ANSI. Color is off when NO_COLOR is set, or when stdout is not a terminal.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { displayPath } from "../core/paths.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const CYAN = "\x1b[38;5;80m";
const WHITE = "\x1b[97m";
const GRAY = "\x1b[38;5;245m";
const DARK_GRAY = "\x1b[38;5;240m";
const LIGHT_GRAY = "\x1b[38;5;250m";
const DEFAULT_ACCENT = "\x1b[38;5;75m";
const GREEN = "\x1b[38;5;78m";
const YELLOW = "\x1b[38;5;220m";
const RED = "\x1b[38;5;196m";
const BLUE = "\x1b[38;5;75m";
const MAGENTA = "\x1b[38;5;176m";

const H_LINE = "─";
const V_LINE = "│";

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function visibleLen(text: string): number {
  return [...stripAnsi(text)].length;
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let w = word;
    while (w.length > width) {
      if (line) {
        out.push(line);
        line = "";
      }
      out.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += " " + w;
    else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

/** A row's state, shown as its colour: "good" green, "warn" yellow, "bad" red. */
export type Tone = "good" | "warn" | "bad";

const TONE_COLOR: Record<Tone, string> = { good: GREEN, warn: YELLOW, bad: RED };

export interface TableOptions {
  /** Cells longer than this are cut (default 40). */
  maxColWidth?: number;
  /** One tone per row, by index; a row without one prints in the normal colour. */
  rowTones?: ReadonlyArray<Tone | undefined>;
  /** Headers of columns to leave out when every row's cell is empty ("" or missing), such as a WAN's name. */
  dropEmpty?: readonly string[];
}

export interface ReplSkinOptions {
  version?: string;
  /** Overrides the name shown in the banner (the Python original title-cases `software`). */
  displayName?: string;
  /** null disables persistent history. */
  historyFile?: string | null;
  skillPath?: string;
  /** GitHub `owner/repo` holding the skill, for the banner's install command. */
  skillRepo?: string;
}

export class ReplSkin {
  software: string;
  displayName: string;
  version: string;
  skillId: string;
  skillPath: string | undefined;
  skillInstallCmd: string;
  globalSkillPath: string;
  historyFile: string | null;
  accent: string;
  color: boolean;

  constructor(software: string, opts: ReplSkinOptions = {}) {
    this.software = software.toLowerCase().replace(/-/g, "_");
    this.displayName = opts.displayName ?? software.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    this.version = opts.version ?? "1.0.0";
    this.skillId = this.software.replace(/_/g, "-");
    this.skillInstallCmd = opts.skillRepo ? `npx skills add ${opts.skillRepo} --skill ${this.skillId} -g -y` : "";
    const globalRoot = path.join(os.homedir(), ".agents", "skills");
    this.globalSkillPath = path.join(globalRoot, this.skillId, "SKILL.md");
    this.skillPath = opts.skillPath ?? this.findSkill();
    this.historyFile = opts.historyFile === undefined ? path.join(os.homedir(), `.${this.software}`, "history") : opts.historyFile;
    this.accent = DEFAULT_ACCENT;
    this.color = ReplSkin.detectColor();
  }

  /**
   * Prefers the repository's canonical skills/<skill-id>/SKILL.md (searched upward from this file,
   * which also finds the copy shipped in the npm package), then a package-local skills/SKILL.md.
   */
  private findSkill(): string | undefined {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    const fallback: string[] = [];
    for (;;) {
      const candidate = path.join(dir, "skills", this.skillId, "SKILL.md");
      if (fs.existsSync(candidate)) return candidate;
      fallback.push(path.join(dir, "skills", "SKILL.md"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return fallback.find((p) => fs.existsSync(p));
  }

  static detectColor(): boolean {
    if (process.env.NO_COLOR) return false;
    return Boolean(process.stdout.isTTY);
  }

  c(code: string, text: string): string {
    return this.color ? `${code}${text}${RESET}` : text;
  }

  // Spacing rules for human output: a blank line before and after every table, one blank line at
  // the end of each command's output, and never two blank lines in a row. A section title waits
  // for what follows it, so that a table under it gets a rule as wide as the table.
  private lastBlank = false;
  private pendingTitle: string | null = null;

  private write(line: string): void {
    process.stdout.write(line + "\n");
    this.lastBlank = line === "";
  }

  private flushTitle(width = 0): void {
    if (this.pendingTitle === null) return;
    const title = this.pendingTitle;
    this.pendingTitle = null;
    this.write(`  ${this.c(this.accent + BOLD, title)}`);
    this.write(`  ${this.c(DARK_GRAY, H_LINE.repeat(Math.max(title.length, width)))}`);
  }

  private out(line = ""): void {
    this.flushTitle();
    this.write(line);
  }

  /** Prints a blank line unless the last line printed was blank. */
  blank(): void {
    if (!this.lastBlank) this.write("");
  }

  /** Ends one command's human output with a blank line, so the next prompt stands apart. */
  endOutput(): void {
    this.flushTitle();
    this.blank();
  }

  // ── Banner ──────────────────────────────────────────────────────────

  printBanner(): void {
    const inner = 72;
    const box = (content: string): string => {
      const pad = inner - visibleLen(content);
      const vl = this.c(DARK_GRAY, V_LINE);
      return `${vl}${content}${" ".repeat(Math.max(0, pad))}${vl}`;
    };
    const meta = (label: string, value: string): string[] => {
      const prefix = ` ${this.c(MAGENTA, "◇")} ${this.c(DARK_GRAY, label)} `;
      const width = Math.max(12, inner - visibleLen(prefix));
      const chunks = wrap(value, width);
      const cont = " ".repeat(visibleLen(prefix));
      return chunks.map((chunk, i) => `${i === 0 ? prefix : cont}${this.c(LIGHT_GRAY, chunk)}`);
    };
    const title = ` ${this.c(CYAN + BOLD, "◆")}  ${this.c(CYAN + BOLD, this.software)} ${this.c(DARK_GRAY, "·")} ${this.c(this.accent + BOLD, this.displayName)}`;
    const lines = [
      title,
      ` ${this.c(DARK_GRAY, `   v${this.version}`)}`,
      ...(this.skillPath ? meta("Skill:", this.skillPath) : []),
      ...(this.skillInstallCmd ? meta("Install:", this.skillInstallCmd) : []),
      ...meta("Global skill:", displayPath(this.globalSkillPath)),
      "",
      ` ${this.c(DARK_GRAY, "   Type help for commands, quit to exit")}`,
    ];
    this.out(this.c(DARK_GRAY, `╭${H_LINE.repeat(inner)}╮`));
    for (const l of lines) this.out(box(l));
    this.out(this.c(DARK_GRAY, `╰${H_LINE.repeat(inner)}╯`));
    this.out();
  }

  // ── Prompt ──────────────────────────────────────────────────────────

  prompt(context = "", modified = false): string {
    const parts: string[] = [this.color ? `${CYAN}◆${RESET} ` : "> ", this.c(this.accent + BOLD, this.software)];
    if (context) {
      parts.push(` ${this.c(DARK_GRAY, "[")}`, this.c(LIGHT_GRAY, `${context}${modified ? "*" : ""}`), this.c(DARK_GRAY, "]"));
    }
    parts.push(this.c(GRAY, " ❯ "));
    return parts.join("");
  }

  /**
   * A readline interface with line editing and history (persisted to historyFile, owner-only,
   * when set). Prompts are shown only when stdin is a terminal, so piped input stays clean.
   */
  createInterface(): readline.Interface {
    let history: string[] = [];
    if (this.historyFile) {
      try {
        history = fs.readFileSync(this.historyFile, "utf8").split(/\r?\n/).filter(Boolean).reverse();
      } catch {
        // No history yet.
      }
    }
    const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal, history, historySize: 1000 });
    if (this.historyFile && terminal) {
      const file = this.historyFile;
      rl.on("history", (h: string[]) => {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, [...h].reverse().join("\n") + "\n", { mode: 0o600 });
        } catch {
          // History is a convenience; failing to save it must not stop the REPL.
        }
      });
    }
    return rl;
  }

  // ── Messages ────────────────────────────────────────────────────────

  success(message: string): void {
    this.out(`  ${this.c(GREEN + BOLD, "✓")} ${this.c(GREEN, message)}`);
  }

  error(message: string): void {
    process.stderr.write(`  ${this.c(RED + BOLD, "✗")} ${this.c(RED, message)}\n`);
  }

  warning(message: string): void {
    this.out(`  ${this.c(YELLOW + BOLD, "⚠")} ${this.c(YELLOW, message)}`);
  }

  info(message: string): void {
    this.out(`  ${this.c(BLUE, "●")} ${this.c(LIGHT_GRAY, message)}`);
  }

  hint(message: string): void {
    this.out(`  ${this.c(DARK_GRAY, message)}`);
  }

  section(title: string): void {
    this.flushTitle();
    this.blank();
    this.pendingTitle = title;
  }

  // ── Status display ──────────────────────────────────────────────────

  status(label: string, value: string): void {
    this.out(`${this.c(GRAY, `  ${label}:`)}${this.c(WHITE, ` ${value}`)}`);
  }

  statusBlock(items: Record<string, string>, title = ""): void {
    if (title) this.section(title);
    const keys = Object.keys(items);
    const max = keys.reduce((m, k) => Math.max(m, k.length), 0);
    for (const k of keys) this.out(`${this.c(GRAY, `  ${k.padEnd(max)}`)}${this.c(WHITE, `  ${items[k]}`)}`);
  }

  /**
   * Prints a progress bar. With `inline` on a terminal the bar redraws one line (call
   * progressDone() after the last step); otherwise each call prints its own line, as in Python.
   */
  progress(current: number, total: number, label = "", inline = false): void {
    const pct = total > 0 ? Math.floor((current / total) * 100) : 0;
    const width = 20;
    const filled = total > 0 ? Math.floor((width * current) / total) : 0;
    const bar = "█".repeat(filled) + "░".repeat(width - filled);
    let text = `  ${this.c(CYAN, bar)} ${this.c(GRAY, `${String(pct).padStart(3)}%`)}`;
    if (label) text += ` ${this.c(LIGHT_GRAY, label)}`;
    if (inline && process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${text}`);
    else if (!inline) this.out(text);
  }

  progressDone(): void {
    if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
  }

  // ── Table display ───────────────────────────────────────────────────

  /**
   * Prints a table. Cells are plain text: columns are padded by character count, so colour comes
   * only from `rowTones` (applied after padding), never from ANSI codes inside a cell.
   */
  table(headers: string[], rows: string[][], opts: TableOptions = {}): void {
    if (opts.dropEmpty?.length) {
      const drop = headers.map((h, i) => opts.dropEmpty!.includes(h) && rows.every((r) => !r[i]));
      if (drop.some(Boolean)) {
        headers = headers.filter((_, i) => !drop[i]);
        rows = rows.map((r) => r.filter((_, i) => !drop[i]));
      }
    }
    if (!headers.length) return;
    const maxColWidth = opts.maxColWidth ?? 40;
    const widths = headers.map((h) => Math.min(h.length, maxColWidth));
    for (const row of rows) {
      row.forEach((cell, i) => {
        if (i < widths.length) widths[i] = Math.min(Math.max(widths[i], String(cell).length), maxColWidth);
      });
    }
    const pad = (t: string, w: number): string => {
      const s = String(t).slice(0, w);
      return s + " ".repeat(w - s.length);
    };
    const sep = this.c(DARK_GRAY, ` ${V_LINE} `);
    const total = widths.reduce((a, w) => a + w, 0) + 3 * (widths.length - 1);
    if (this.pendingTitle === null) this.blank();
    this.flushTitle(total);
    this.write(`  ${headers.map((h, i) => this.c(CYAN + BOLD, pad(h, widths[i]))).join(sep)}`);
    this.write(this.c(DARK_GRAY, `  ${widths.map((w) => H_LINE.repeat(w)).join(H_LINE.repeat(3))}`));
    for (const [r, row] of rows.entries()) {
      const tone = opts.rowTones?.[r];
      const cells = widths.map((w, i) => this.c(tone ? TONE_COLOR[tone] : LIGHT_GRAY, pad(row[i] ?? "", w)));
      this.write(`  ${cells.join(sep)}`);
    }
    this.blank();
  }

  // ── Help display ────────────────────────────────────────────────────

  help(commands: Record<string, string>): void {
    this.section("Commands");
    const keys = Object.keys(commands);
    const max = keys.reduce((m, k) => Math.max(m, k.length), 0);
    for (const k of keys) this.out(`${this.c(this.accent, `  ${k.padEnd(max)}`)}${this.c(GRAY, `  ${commands[k]}`)}`);
    this.out();
  }

  // ── Goodbye ─────────────────────────────────────────────────────────

  printGoodbye(): void {
    this.out(`\n  ${this.c(CYAN, "▸")} ${this.c(GRAY, "Goodbye!")}\n`);
  }
}
