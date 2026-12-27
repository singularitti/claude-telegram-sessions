import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { isInside, MAC } from "./platform.ts";
import type { Work } from "./work.ts";

/** What Claude may do with files during one turn. */
export interface ReadAccess {
  /** Files that were sent to this chat. */
  attachments: string;
  /** Folders on this computer that the owner opened to the bot. */
  folders: string[];
  /** Whether this is a private chat with an owner, the only place where folders are open. */
  owner: boolean;
  /** Null when Claude may not create files or run commands. */
  work: Work | null;
}

export interface SavedFile {
  path: string;
  /** A copy as plain text, for formats that Claude cannot open or can open only in part. */
  text: string | null;
}

const PDF_TEXT = `function run([source, target]) {
  ObjC.import("PDFKit");
  const pdf = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(source));
  if (pdf.isNil() || pdf.string.isNil()) return;
  pdf.string.writeToFileAtomicallyEncodingError(target, true, $.NSUTF8StringEncoding, null);
}`;

/** Commands that convert a file. macOS comes with them; on Linux they may have to be installed. */
const CONVERT: Record<"image" | "document" | "pdf", (from: string, to: string) => string[]> = MAC
  ? {
      image: (from, to) => ["/usr/bin/sips", "-s", "format", "jpeg", from, "--out", to],
      document: (from, to) => ["/usr/bin/textutil", "-convert", "txt", "-encoding", "UTF-8", "-output", to, from],
      pdf: (from, to) => ["/usr/bin/osascript", "-l", "JavaScript", "-e", PDF_TEXT, from, to],
    }
  : {
      // A TIFF file can have several pages, which would become several pictures.
      image: (from, to) => ["magick", `${from}[0]`, to],
      document: (from, to) => ["pandoc", "--sandbox", "--to=plain", "--wrap=none", `--output=${to}`, from],
      pdf: (from, to) => ["pdftotext", "-enc", "UTF-8", from, to],
    };

/** Returns whether it worked. It does not if the program is missing. */
export async function convert(kind: keyof typeof CONVERT, from: string, to: string): Promise<boolean> {
  const command = CONVERT[kind](from, to);
  if (!Bun.which(command[0]!)) return false;
  const process = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 60_000 });
  return (await process.exited) === 0 && Bun.file(to).size > 0;
}

/** Keeps the files sent to each chat, in one folder per chat. */
export class ChatFiles {
  constructor(private readonly root: string) {}

  /** Keys look like "123" or "-100123:45"; a colon is awkward in file names. */
  folder(key: string): string {
    return join(this.root, key.replace(":", "_"));
  }

  /** The ID keeps files with the same name apart. */
  async save(key: string, id: string, name: string, bytes: Uint8Array): Promise<SavedFile> {
    const folder = this.folder(key);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const extension = extname(name).slice(0, 12);
    const stem = name.slice(0, name.length - extname(name).length).slice(0, 60);
    const path = join(folder, `${id}-${`${stem}${extension}`.replace(/[^\p{L}\p{N}._-]+/gu, "_")}`);
    writeFileSync(path, bytes, { mode: 0o600 });

    switch (extension.toLowerCase()) {
      case ".heic":
      case ".heif":
      case ".tif":
      case ".tiff":
      case ".bmp": {
        const image = `${path}.jpg`;
        if (!(await convert("image", path, image))) break;
        this.remove([path]);
        return { path: image, text: null };
      }
      case ".doc":
      case ".docx":
      case ".odt":
      case ".rtf": {
        const text = `${path}.txt`;
        return { path, text: (await convert("document", path, text)) ? text : null };
      }
      case ".pdf": {
        const text = `${path}.txt`;
        return { path, text: (await convert("pdf", path, text)) ? text : null };
      }
    }
    return { path, text: null };
  }

  remove(paths: string[]): void {
    for (const path of paths) rmSync(path, { force: true });
  }

  removeAll(key: string): void {
    rmSync(this.folder(key), { recursive: true, force: true });
  }
}

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

export const READ_TOOLS = ["Read", "Glob", "Grep"];
export const WORK_TOOLS = ["Bash", "Write", "Edit"];

/** Telegram lets bots send files of at most 50 MB. */
const MAX_SENT = 50 * 1024 * 1024;

/** Reads a file that Claude wants to send. Throws, with a reason for Claude, if it may not. */
export function readToSend(path: string, access: ReadAccess): { name: string; bytes: Uint8Array } {
  const refusal = refuseRead("Read", { file_path: path }, access);
  if (refusal) throw new Error(refusal);
  // Commands can change the work folder at any moment, but the bot itself is not
  // in the sandbox. So open the file first, then check that it is the allowed one.
  // Without O_NONBLOCK, a named pipe would hold up the whole bot.
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(file);
    if (!opened.isFile()) throw new Error("This is not a file. Pack a folder into an archive first.");
    if (opened.size === 0) throw new Error("The file is empty, and Telegram does not accept empty files.");
    if (opened.size > MAX_SENT) throw new Error("The file is larger than 50 MB, the most Telegram accepts from bots.");
    const real = realPath(path);
    if (real === null || refuseRead("Read", { file_path: real }, access)) throw new Error("The file changed. Try again.");
    const checked = lstatSync(real);
    if (checked.ino !== opened.ino || checked.dev !== opened.dev) throw new Error("The file changed. Try again.");
    return { name: basename(path), bytes: readFileSync(file) };
  } finally {
    closeSync(file);
  }
}

/** Files that could make other programs on this computer run something. */
const PROTECTED = /(^|\/)(\.git|\.claude|\.vscode|\.idea|\.mcp\.json|\.home)(\/|$)/i;

function refuseWrite(path: unknown, root: string): string | null {
  const refusal = `Refused. You can write only inside ${root}, with an absolute path, and not into its .git, .claude, .home or editor settings folders.`;
  if (typeof path !== "string" || !isAbsolute(path) || path.split(sep).includes("..")) return refusal;
  try {
    // A link could lead out of the folder, even if nothing is there yet.
    if (lstatSync(path).isSymbolicLink()) return refusal;
  } catch {
    // A new file.
  }
  // The folder may not exist yet either, so check the closest one that does.
  let parent = dirname(path);
  let rest = basename(path);
  let existing = realPath(parent);
  while (existing === null && parent !== dirname(parent)) {
    rest = join(basename(parent), rest);
    parent = dirname(parent);
    existing = realPath(parent);
  }
  if (existing === null || !isInside(existing, root)) return refusal;
  return PROTECTED.test(join(existing, rest).slice(root.length)) ? refusal : null;
}

/** Checks one use of a tool. Returns why it is refused, or null. */
export function refuseTool(tool: string, input: Record<string, unknown>, access: ReadAccess): string | null {
  if (access.work && tool === "Bash") {
    // Commands are confined by the sandbox, not here.
    return input.dangerouslyDisableSandbox ? "Refused. Commands always run in the sandbox." : null;
  }
  if (access.work && (tool === "Write" || tool === "Edit")) return refuseWrite(input.file_path, access.work.root);
  return refuseRead(tool, input, access);
}

function refuseRead(tool: string, input: Record<string, unknown>, access: ReadAccess): string | null {
  const roots = [access.attachments, ...access.folders, ...(access.work ? [access.work.root] : [])];
  const refusal = `Refused. You can read only inside: ${roots.join(", ")}. The path must be absolute and must exist.`;
  if (!READ_TOOLS.includes(tool)) return refusal;

  const path = tool === "Read" ? input.file_path : input.path;
  if (typeof path !== "string" || !isAbsolute(path)) return refusal;
  if (tool === "Glob") {
    // The pattern could lead out of the folder that was checked.
    const { pattern } = input;
    if (typeof pattern !== "string" || /^[/~]|\.\./.test(pattern)) return refusal;
  }
  // Follows symbolic links, so a link cannot lead out either.
  const real = realPath(path);
  const allowed = roots.map(realPath).some((root) => root !== null && real !== null && isInside(real, root));
  return allowed ? null : refusal;
}
