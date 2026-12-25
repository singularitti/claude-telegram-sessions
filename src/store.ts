import { Database } from "bun:sqlite";
import type { Effort } from "./config.ts";

export interface ChatState {
  sessionId: string | null;
  model: string | null;
  effort: Effort | null;
}

export interface SessionRecord {
  id: string;
  title: string;
  updatedAt: number;
}

/** Remembers each chat's current session and settings. Transcripts stay with Claude Code. */
export class Store {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    // The bot and the console have the file open at the same time.
    this.db.run("PRAGMA busy_timeout = 3000");
    this.db.run("PRAGMA journal_mode = WAL");
    // Overwrites deleted titles instead of leaving them in the file.
    this.db.run("PRAGMA secure_delete = ON");
    this.db.run(`CREATE TABLE IF NOT EXISTS chats (
      key TEXT PRIMARY KEY,
      session_id TEXT,
      model TEXT,
      effort TEXT
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      chat_key TEXT NOT NULL,
      title TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    this.db.run("CREATE TABLE IF NOT EXISTS names (key TEXT PRIMARY KEY, name TEXT NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS work (session_id TEXT PRIMARY KEY, folder TEXT NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)");
    this.db.run("CREATE INDEX IF NOT EXISTS sessions_by_chat ON sessions (chat_key, updated_at)");
  }

  /** Remembers what a chat is called, for the console. The bot itself is stored as "bot". */
  setName(key: string, name: string): void {
    this.db
      .query("INSERT INTO names (key, name) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET name = ?2 WHERE name <> ?2")
      .run(key, name);
  }

  name(key: string): string | null {
    return this.db.query<{ name: string }, [string]>("SELECT name FROM names WHERE key = ?").get(key)?.name ?? null;
  }

  chat(key: string): ChatState {
    const row = this.db
      .query<ChatState, [string]>("SELECT session_id AS sessionId, model, effort FROM chats WHERE key = ?")
      .get(key);
    return row ?? { sessionId: null, model: null, effort: null };
  }

  private set(key: string, column: "session_id" | "model" | "effort", value: string | null): void {
    this.db
      .query(`INSERT INTO chats (key, ${column}) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET ${column} = ?2`)
      .run(key, value);
  }

  setModel(key: string, model: string | null): void {
    this.set(key, "model", model);
  }

  setEffort(key: string, effort: Effort | null): void {
    this.set(key, "effort", effort);
  }

  clearSession(key: string): void {
    this.set(key, "session_id", null);
  }

  /** Lists a session, and makes it current unless told otherwise. Its first title is kept. */
  recordSession(key: string, id: string, title: string, makeCurrent = true, now = Date.now()): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (id, chat_key, title, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (id) DO UPDATE SET updated_at = ?4`,
        )
        .run(id, key, title, now);
      if (makeCurrent) this.set(key, "session_id", id);
    })();
  }

  /** Notes which session a received file belongs to, so both are deleted together. */
  recordFiles(sessionId: string, paths: string[]): void {
    for (const path of paths) {
      this.db.query("INSERT OR REPLACE INTO files (path, session_id) VALUES (?, ?)").run(path, sessionId);
    }
  }

  files(sessionId: string): string[] {
    return this.db
      .query<{ path: string }, [string]>("SELECT path FROM files WHERE session_id = ?")
      .all(sessionId)
      .map((row) => row.path);
  }

  setWorkFolder(sessionId: string, folder: string): void {
    this.db.query("INSERT OR REPLACE INTO work (session_id, folder) VALUES (?, ?)").run(sessionId, folder);
  }

  workFolder(sessionId: string): string | null {
    return (
      this.db.query<{ folder: string }, [string]>("SELECT folder FROM work WHERE session_id = ?").get(sessionId)?.folder ?? null
    );
  }

  forgetSession(key: string, id: string): void {
    this.db.query("DELETE FROM sessions WHERE id = ? AND chat_key = ?").run(id, key);
    this.db.query("DELETE FROM files WHERE session_id = ?").run(id);
    this.db.query("DELETE FROM work WHERE session_id = ?").run(id);
    if (this.chat(key).sessionId === id) this.clearSession(key);
  }

  sessions(key: string, limit = 8): SessionRecord[] {
    return this.db
      .query<SessionRecord, [string, number]>(
        `SELECT id, title, updated_at AS updatedAt FROM sessions
         WHERE chat_key = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(key, limit);
  }

  /** Every session of every chat, for the console. */
  allSessions(): (SessionRecord & { key: string; current: boolean })[] {
    return this.db
      .query<SessionRecord & { key: string; current: number }, []>(
        `SELECT s.id, s.title, s.updated_at AS updatedAt, s.chat_key AS key, c.session_id IS s.id AS current
         FROM sessions s LEFT JOIN chats c ON c.key = s.chat_key
         ORDER BY s.updated_at DESC, s.rowid DESC`,
      )
      .all()
      .map((row) => ({ ...row, current: row.current === 1 }));
  }

  /** Switches only to a session that belongs to this chat, so chats cannot read each other. */
  switchSession(key: string, id: string): SessionRecord | null {
    const record = this.db
      .query<SessionRecord, [string, string]>(
        "SELECT id, title, updated_at AS updatedAt FROM sessions WHERE id = ? AND chat_key = ?",
      )
      .get(id, key);
    if (record) this.set(key, "session_id", id);
    return record;
  }

  close(): void {
    this.db.close();
  }
}
