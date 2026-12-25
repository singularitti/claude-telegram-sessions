import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_NOTE = 300;
const MAX_NOTES = 100;

/** Keeps one small Markdown file of notes per chat, shared by all its conversations. */
export class MemoryFiles {
  constructor(private readonly root: string) {}

  /** Keys look like "123" or "-100123:45"; a colon is awkward in file names. */
  private path(key: string): string {
    return join(this.root, `${key.replace(":", "_")}.md`);
  }

  /** Read from disk every time, so the file can also be edited by hand. */
  notes(key: string): string[] {
    const path = this.path(key);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
  }

  private write(key: string, notes: string[]): void {
    const path = this.path(key);
    if (notes.length === 0) return rmSync(path, { force: true });
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, notes.map((note) => `- ${note}\n`).join(""), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  remember(key: string, text: string): string {
    const note = text.replace(/\s+/g, " ").trim();
    if (!note) return "Nothing to save.";
    if (note.length > MAX_NOTE) return `Not saved: a note may have at most ${MAX_NOTE} characters.`;
    const notes = this.notes(key);
    if (notes.includes(note)) return "Already saved.";
    if (notes.length >= MAX_NOTES) return `Not saved: there are already ${MAX_NOTES} notes. Forget one first.`;
    this.write(key, [...notes, note]);
    return "Saved.";
  }

  forget(key: string, text: string): string {
    const note = text.replace(/\s+/g, " ").trim();
    const notes = this.notes(key);
    const left = notes.filter((n) => n !== note);
    if (left.length === notes.length) return "No note has exactly this text.";
    this.write(key, left);
    return "Forgotten.";
  }

  forgetAll(key: string): number {
    const count = this.notes(key).length;
    this.write(key, []);
    return count;
  }
}
