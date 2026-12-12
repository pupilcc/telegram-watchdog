import { Context, NextFunction } from "grammy"; // 导入 NextFunction 类型
import { Env } from '@/env';
import { detectSpam } from '@/llm/client';
import {
  getOrCreateUserTrust,
  incrementCleanCount,
  recordSpam,
  wasInFirstRound,
} from '@/db/trust';
import type { CollectFirstContact } from '@/bot/first-contact';
import { notifyIfPromoted, sendSpamReport } from '@/bot/moderation';
import { getOrCreateSpamTopic, unpinTopicStarterMessage } from '@/bot/forum';

// 私聊中的用户内容计作首次联系，置顶通知等服务消息跳过。
const hasContactContent = Context.has.filterQuery([
  'message:text', 'message:caption', 'message:forward_origin', 'message:file', 'message:story',
  'message:contact', 'message:dice', 'message:game', 'message:poll', 'message:location',
  'message:venue', 'message:paid_media', 'message:checklist',
]);

function firstContactSpamReason(ctx: Context): string | undefined {
  if (ctx.message?.forward_origin || ctx.message?.story) return '首次联系时转发消息';

  const username = ctx.from?.username?.toLowerCase();
  for (const entity of ctx.entities(['mention', 'text_mention'])) {
    const isOther = entity.type === 'text_mention'
      ? entity.user.id !== ctx.from?.id
      : entity.text.slice(1).toLowerCase() !== username;
    if (isOther) return '首次联系时提及其他帐号';
  }

  // 格式化文本中的 @用户名 可能没有 mention 实体，同时排除邮箱中的 @。
  const content = ctx.message?.text ?? ctx.message?.caption ?? '';
  const handles = content.matchAll(/(?<![a-z0-9_@.+%-])@([a-z][a-z0-9_]{3,31})(?![a-z0-9_])/gi);
  for (const [, handle] of handles) {
    if (handle.toLowerCase() !== username) return '首次联系时提及其他帐号';
  }
}

export const messageFilterMiddleware = (env: Env, collect: CollectFirstContact) => async (ctx: Context, next: NextFunction) => {
  const message = ctx.message;
  const isPrivate = message?.chat.type === 'private';
  const isCommand = message?.text?.startsWith('/');
  const hasContent = isPrivate ? hasContactContent(ctx) : !!message?.text;
  const isPrivateForward = isPrivate && !!message.forward_origin;
  if (!message || !hasContent || (isCommand && !isPrivateForward)) {
    await next();
    return;
  }

  const senderUser = ctx.from;

  if (!senderUser) {
    console.warn('Message filter skipped: sender information missing', {
      updateId: ctx.update.update_id,
      chatId: ctx.chat?.id,
    });
    await ctx.reply('222');
    await next();
    return;
  }

  // 管理员消息直接放行，不参与白名单统计或 AI 检测
  if (senderUser.id === Number(env.ADMIN_UID)) {
    await next();
    return;
  }

  // 获取发送者的姓名
  const senderName = `${senderUser.first_name || ''}${senderUser.last_name ? ' ' + senderUser.last_name : ''}`.trim();

  const senderId = senderUser.id;
  const chatId = ctx.chat?.id;

  const sender = { userId: senderId, name: senderName, username: senderUser.username };
  // 持久化首轮后再确认 webhook。写入失败时让 Telegram 重试。
  let trustInfo = await getOrCreateUserTrust(env.DB, String(senderId), senderUser.username);
  if (isPrivate && wasInFirstRound(trustInfo, message.message_id)) return;
  if (isPrivate && trustInfo.first_private_message_id === null) {
    const handled = await collect({ ...sender, message: {
      id: message.message_id,
      text: message.text ?? message.caption ?? '',
      rule: firstContactSpamReason(ctx),
    } });
    if (handled) return;
    // 此消息在截止时间之后到达，首轮可能刚刚更新了白名单。
    trustInfo = await getOrCreateUserTrust(env.DB, String(senderId), senderUser.username);
  }

  try {
    if (trustInfo.trust_status === 'trusted' || !message.text || isCommand) {
      await next();
      return;
    }

    let judgment: string;
    try {
      judgment = await detectSpam(env, senderName, message.text);
    } catch (error) {
      console.error('Spam detection failed:', { senderId, chatId }, error);
      await next();
      return;
    }

    // 如果判定为垃圾信息
    if (judgment.startsWith('SPAM')) {
      // 记录垃圾消息（重置连续通过次数，增加垃圾消息计数）
      await recordSpam(env.DB, senderId.toString());

      // 发送到管理群组（如果配置了管理群组 ID）
      if (env.ADMIN_GID && chatId) {
        // 获取或创建 Spam Topic
        const spamTopic = await getOrCreateSpamTopic(ctx.api, env);

        // 先转发原消息到管理群组（如果有 Topic 则发送到 Topic）
        const forwardedMessage = await ctx.api.forwardMessage(
          env.ADMIN_GID,
          chatId,
          message.message_id,
          spamTopic ? { message_thread_id: spamTopic.topicId } : undefined
        );

        // Telegram 会自动置顶新 Topic 的首条消息，须在转发后取消。
        if (spamTopic?.created) {
          await unpinTopicStarterMessage(ctx.api, env.ADMIN_GID, forwardedMessage.message_id);
        }

        await sendSpamReport(ctx.api, env.ADMIN_GID, sender, judgment, false,
          forwardedMessage.message_id, spamTopic?.topicId);
      }

      // 警告发送者
      console.warn('Message blocked as spam', {
        senderId,
        chatId,
        judgment,
      });
      await ctx.reply(
        "您的消息因包含垃圾信息已被过滤。如有疑问，请联系管理员。",
        { reply_to_message_id: message.message_id }
      );

      return; // 阻止消息传递到后续处理函数
    }

    // 消息通过 AI 检测，增加连续通过次数
    await incrementCleanCount(env.DB, senderId.toString());

    await notifyIfPromoted(ctx.api, env, sender);

    // 消息通过过滤，继续处理
    await next();
  } catch (error) {
    console.error('Message filter middleware failed:', {
      senderId,
      chatId,
    }, error);
    await ctx.reply('抱歉，中间件处理失败');
    // await next();
  }
};
