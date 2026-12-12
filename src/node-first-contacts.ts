import type { DatabaseSync } from 'node:sqlite';
import type { Api } from 'grammy';
import type { Env } from '@/env';
import { FirstContacts, type FirstRound } from '@/bot/first-contact';

export function nodeFirstContacts(sqlite: DatabaseSync, env: Env, api: Api): FirstContacts {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS pending_first_rounds (
    user_id INTEGER PRIMARY KEY, due_at INTEGER NOT NULL, payload TEXT NOT NULL
  )`);
  const read = sqlite.prepare('SELECT payload FROM pending_first_rounds WHERE user_id = ?');
  const save = sqlite.prepare('INSERT OR REPLACE INTO pending_first_rounds VALUES (?, ?, ?)');
  const remove = sqlite.prepare('DELETE FROM pending_first_rounds WHERE user_id = ?');
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  function schedule(userId: number, dueAt: number) {
    clearTimeout(timers.get(userId));
    const timer = setTimeout(() => {
      timers.delete(userId);
      contacts.flush(userId).catch(error => {
        console.error('First contact flush failed', { userId }, error);
        schedule(userId, Date.now() + 10_000);
      });
    }, Math.max(0, dueAt - Date.now()));
    timers.set(userId, timer);
  }

  const contacts = new FirstContacts(env, api, {
    async read(userId) {
      const row = read.get(userId);
      return row ? JSON.parse(String(row.payload)) as FirstRound : undefined;
    },
    async save(round, armTimer) {
      save.run(round.userId, round.dueAt, JSON.stringify(round));
      if (armTimer) schedule(round.userId, round.dueAt);
    },
    async remove(userId) {
      remove.run(userId);
      clearTimeout(timers.get(userId));
      timers.delete(userId);
    },
  });
  for (const row of sqlite.prepare('SELECT user_id, due_at FROM pending_first_rounds').all()) {
    schedule(Number(row.user_id), Number(row.due_at));
  }
  return contacts;
}
