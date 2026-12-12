import { Api, GrammyError } from 'grammy';
import type { MessageId } from 'grammy/types';
import type { Env } from '@/env';
import { completeFirstRound, getUserTrust, wasInFirstRound } from '@/db/trust';
import { detectSpam } from '@/llm/client';
import { getOrCreateSpamTopic, getOrCreateUserTopic, unpinTopicStarterMessage } from '@/bot/forum';
import { notifyIfPromoted, sendSpamReport } from '@/bot/moderation';

const IDLE_MS = 10_000;
const MAX_DURATION_MS = 30_000;
const MAX_MESSAGES = 10;

interface ContactMessage {
  id: number;
  text: string;
  rule?: string;
}

export interface ContactInput {
  userId: number;
  name: string;
  username?: string;
  message: ContactMessage;
}

export interface FirstRound {
  userId: number;
  name: string;
  username?: string;
  startedAt: number;
  dueAt: number;
  messages: ContactMessage[];
  verdict?: string;
  delivery?: { ids: number[]; topicId?: number };
  reported?: boolean;
  warned?: boolean;
}

export interface RoundStorage {
  read(userId: number): Promise<FirstRound | undefined>;
  save(round: FirstRound, armTimer?: boolean): Promise<void>;
  remove(userId: number): Promise<void>;
}

export type CollectFirstContact = (input: ContactInput) => Promise<boolean>;

export class FirstContacts {
  private readonly pending = new Map<number, Promise<unknown>>();

  constructor(private env: Env, private api: Api, private storage: RoundStorage) {}

  // Webhooks and timer callbacks for the same user must observe each other's writes.
  private async serial<T>(userId: number, work: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(userId) ?? Promise.resolve();
    const current = previous.then(work, work);
    this.pending.set(userId, current);
    try {
      return await current;
    } finally {
      if (this.pending.get(userId) === current) this.pending.delete(userId);
    }
  }

  collect(input: ContactInput): Promise<boolean> {
    const receivedAt = Date.now();
    return this.serial(input.userId, async () => {
      let round = await this.storage.read(input.userId);
      if (round) {
        if (round.messages.some(message => message.id === input.message.id)) return true;
        if (receivedAt >= round.dueAt || round.messages.length >= MAX_MESSAGES || round.verdict) {
          await this.finish(round);
          return false;
        }
      } else {
        // A queued webhook may arrive here just after the timer finished the round.
        const userId = String(input.userId);
        const trust = await getUserTrust(this.env.DB, userId);
        if (trust && trust.first_private_message_id !== null) {
          return wasInFirstRound(trust, input.message.id);
        }
        if (trust?.trust_status === 'trusted') {
          await this.env.DB.prepare(`UPDATE user_trust SET first_private_message_id = ?
            WHERE user_id = ? AND first_private_message_id IS NULL`).bind(input.message.id, userId).run();
          return false;
        }
        round = {
          userId: input.userId, name: input.name, username: input.username,
          messages: [], startedAt: receivedAt, dueAt: receivedAt + IDLE_MS,
        };
      }
      round.messages.push(input.message);
      round.messages.sort((a, b) => a.id - b.id);
      round.dueAt = round.messages.length === MAX_MESSAGES
        ? receivedAt
        : Math.min(receivedAt + IDLE_MS, round.startedAt + MAX_DURATION_MS);
      await this.storage.save(round, true);
      return true;
    });
  }

  flush(userId: number): Promise<void> {
    return this.serial(userId, async () => {
      const round = await this.storage.read(userId);
      if (!round) return;
      if (Date.now() < round.dueAt) {
        await this.storage.save(round, true);
        return;
      }
      await this.finish(round);
    });
  }

  private async judge(round: FirstRound): Promise<string> {
    const trust = await getUserTrust(this.env.DB, String(round.userId));
    if (trust?.trust_status === 'trusted') return 'UNCHECKED';
    const index = round.messages.findIndex(message => message.rule);
    if (index >= 0) return `SPAM: 第 ${index + 1} 条消息，${round.messages[index].rule}`;
    const text = round.messages.map(message => message.text).filter(Boolean).join('\n');
    if (text) {
      try {
        return await detectSpam(this.env, round.name, text);
      } catch (error) {
        console.error('First contact spam detection failed', { userId: round.userId }, error);
      }
    }
    // Preserve fail-open behavior; only a successful clean check earns trust.
    return 'UNCHECKED';
  }

  private async finish(round: FirstRound): Promise<void> {
    const { env, api, storage } = this;
    const userId = String(round.userId);
    const ids = round.messages.map(message => message.id);
    if (!round.verdict) {
      round.verdict = await this.judge(round);
      await storage.save(round);
    }
    const spam = round.verdict.startsWith('SPAM');
    const target = env.ADMIN_GID || env.ADMIN_UID;
    if (!round.delivery && (!spam || env.ADMIN_GID)) {
      const topic = spam
        ? await getOrCreateSpamTopic(api, env)
        : await getOrCreateUserTopic(api, env, userId, round.name || `User ${userId}`);
      let forwarded: MessageId[];
      try {
        forwarded = await api.forwardMessages(target, round.userId, ids, { message_thread_id: topic?.topicId });
      } catch (error) {
        // The sender can delete all the originals during the collection window.
        if (!(error instanceof GrammyError && error.error_code === 400
          && /messages? to forward not found/i.test(error.description))) throw error;
        forwarded = [];
      }
      round.delivery = { ids: forwarded.map(message => message.message_id), topicId: topic?.topicId };
      await storage.save(round);
      if (topic?.created && forwarded.length) {
        await unpinTopicStarterMessage(api, target, forwarded[0].message_id);
      }
    }

    if (spam) {
      if (env.ADMIN_GID && !round.reported) {
        await sendSpamReport(api, env.ADMIN_GID, round, round.verdict,
          round.messages.some(message => message.rule), round.delivery?.ids[0], round.delivery?.topicId);
        round.reported = true;
        await storage.save(round);
      }
      if (!round.warned) {
        try {
          await api.sendMessage(round.userId, '您的消息因包含垃圾信息已被过滤。如有疑问，请联系管理员。', {
            reply_parameters: { message_id: ids[0], allow_sending_without_reply: true },
          });
        } catch (error) {
          if (!(error instanceof GrammyError && error.error_code === 403)) throw error;
        }
        round.warned = true;
        await storage.save(round);
      }
    } else {
      for (const forwardedId of round.delivery?.ids ?? []) {
        await env.DB.prepare(`INSERT OR IGNORE INTO message_mappings
          (forwarded_message_id, original_user_chat_id, created_at) VALUES (?, ?, ?)`)
          .bind(forwardedId, userId, Date.now()).run();
      }
    }

    const counted = await completeFirstRound(env.DB, userId, ids, round.verdict);
    if (counted && !spam && round.verdict !== 'UNCHECKED') await notifyIfPromoted(api, env, round);
    await storage.remove(round.userId);
  }
}
