import { DurableObject } from 'cloudflare:workers';
import { Api } from 'grammy';
import { FirstContacts, type ContactInput, type FirstRound } from '@/bot/first-contact';
import type { Env } from '@/env';

export class FirstContactObject extends DurableObject<Env> {
  private readonly contacts = new FirstContacts(this.env, new Api(this.env.BOT_TOKEN), {
    read: () => this.ctx.storage.get<FirstRound>('round'),
    save: async (round, armTimer) => {
      await this.ctx.storage.transaction(async txn => {
        await txn.put('round', round);
        if (armTimer) await txn.setAlarm(round.dueAt);
      });
    },
    remove: async () => { await this.ctx.storage.delete('round'); },
  });

  collect(input: ContactInput) {
    return this.contacts.collect(input);
  }

  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const round = await this.ctx.storage.get<FirstRound>('round');
    if (!round) return;
    try {
      await this.contacts.flush(round.userId);
    } catch (error) {
      if (!info || info.retryCount < 5) throw error;
      // Keep the persisted round scheduled after the platform's automatic retries.
      console.error('Retrying first contact alarm', { userId: round.userId }, error);
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }
}
