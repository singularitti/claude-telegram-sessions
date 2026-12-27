/** What differs between macOS and Linux. */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

export const MAC = process.platform === "darwin";

/** Whether a path is a folder or lies inside it. Both must be real paths. */
export function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Where people keep their files. Commands cannot look in there, except in folders that were opened to them. */
export function hiddenFolders(home = homedir()): string[] {
  if (MAC) return ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"];
  const usual = ["/home", "/root", "/mnt", "/media", "/srv", "/afs", "/tmp", "/var/tmp", "/run/user"].filter(existsSync);
  // Large installations often keep home folders elsewhere.
  return usual.some((folder) => isInside(realpathSync.native(home), folder)) ? usual : [...usual, realpathSync.native(home)];
}

/** Homebrew in a home folder, as people without root access install it. Its programs would otherwise be hidden. */
export function ownHomebrew(): string | null {
  if (MAC) return null;
  for (const tool of ["socat", "bwrap", "bun", "brew"]) {
    const path = Bun.which(tool);
    const prefix = path && dirname(dirname(path));
    if (prefix && existsSync(join(prefix, "Cellar")) && hiddenFolders().some((folder) => isInside(prefix, folder))) return prefix;
  }
  return null;
}
