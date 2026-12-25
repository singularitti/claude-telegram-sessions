import type { DeleteTranscript } from "./claude.ts";
import type { ChatFiles } from "./files.ts";
import type { Store } from "./store.ts";
import type { WorkFolders } from "./work.ts";

export interface RemoveDependencies {
  store: Store;
  files: ChatFiles;
  work: WorkFolders | null;
  deleteTranscript: DeleteTranscript;
  /** Stops a chat and waits until Claude has let go of its conversation. */
  stopAndWait(key: string): Promise<void>;
}

/** Deletes a session with everything it left on this computer. Returns false when the chat has no such session. */
export type RemoveSession = (key: string, id: string) => Promise<boolean>;

export function createRemoveSession({ store, files, work, deleteTranscript, stopAndWait }: RemoveDependencies): RemoveSession {
  return async (key, id) => {
    if (!store.sessions(key, -1).some((session) => session.id === id)) return false;
    // Claude Code could otherwise write to the transcript again after it is deleted.
    if (store.chat(key).sessionId === id) await stopAndWait(key);
    const folder = store.workFolder(id);
    await deleteTranscript(id, folder);
    files.remove(store.files(id));
    if (folder) work?.remove(folder);
    store.forgetSession(key, id);
    return true;
  };
}
