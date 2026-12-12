import type { Api } from 'grammy';
import type { Env } from '@/env';
import { checkAndPromoteToWhitelist } from '@/db/trust';
import { WHITELIST_CONFIG } from '@/config';

interface Sender {
  userId: number;
  name: string;
  username?: string;
}

function displayName(sender: Sender): string {
  return sender.name + (sender.username ? ` (@${sender.username})` : '');
}

export async function sendSpamReport(
  api: Api, group: string, sender: Sender, judgment: string, rule: boolean,
  replyTo?: number, topicId?: number
): Promise<void> {
  const utcPlus8 = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  await api.sendMessage(group,
    `🚨 垃圾信息警告\n\n发送者: ${displayName(sender)} (ID: ${sender.userId})\n` +
    `${rule ? '规则判定' : 'AI 判定'}: ${judgment}\n时间: ${utcPlus8}`,
    { reply_to_message_id: replyTo, message_thread_id: topicId });
}

export async function notifyIfPromoted(api: Api, env: Env, sender: Sender): Promise<void> {
  const promoted = await checkAndPromoteToWhitelist(env.DB, String(sender.userId));
  if (promoted && WHITELIST_CONFIG.NOTIFY_ADMIN_ON_AUTO_WHITELIST && env.ADMIN_UID) {
    await api.sendMessage(env.ADMIN_UID,
      `✅ 用户 ${displayName(sender)} 已自动加入白名单（连续通过 ${WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT} 次检测）`);
  }
}
