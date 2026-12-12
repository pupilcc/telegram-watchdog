import { Context, NextFunction } from "grammy"; // 导入 NextFunction 类型
import { Env } from '@/env';
import { detectSpam } from '@/llm/client';
import {
  getTrustForMessage,
  incrementCleanCount,
  recordSpam,
  checkAndPromoteToWhitelist,
} from '@/db/trust';
import { WHITELIST_CONFIG } from '@/config';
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

export const messageFilterMiddleware = (env: Env) => async (ctx: Context, next: NextFunction) => {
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

  try {
    const trustInfo = await getTrustForMessage(
      env.DB, String(senderId), senderUser.username, isPrivate ? message.message_id : null
    );

    // 如果是白名单用户，直接放行
    if (trustInfo.trust_status === 'trusted') {
      await next();
      return;
    }

    const ruleReason = isPrivate && trustInfo.first_private_message_id === message.message_id
      ? firstContactSpamReason(ctx)
      : undefined;
    let judgment: string;
    if (ruleReason) {
      judgment = `SPAM: ${ruleReason}`;
    } else if (message.text && !isCommand) {
      try {
        judgment = await detectSpam(env, senderName, message.text);
      } catch (error) {
        console.error('Spam detection failed:', { senderId, chatId }, error);
        await next();
        return;
      }
    } else {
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

        // 获取当前时间并格式化为 UTC+8 (yyyy-MM-dd HH:mm:ss)
        const now = new Date();
        const utcPlus8Ms = now.getTime() + 8 * 60 * 60 * 1000;
        const utcPlus8Date = new Date(utcPlus8Ms);

        const year = utcPlus8Date.getUTCFullYear();
        const month = String(utcPlus8Date.getUTCMonth() + 1).padStart(2, '0');
        const day = String(utcPlus8Date.getUTCDate()).padStart(2, '0');
        const hours = String(utcPlus8Date.getUTCHours()).padStart(2, '0');
        const minutes = String(utcPlus8Date.getUTCMinutes()).padStart(2, '0');
        const seconds = String(utcPlus8Date.getUTCSeconds()).padStart(2, '0');

        const utcPlus8Time = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;

        // 回复转发的消息，发送警告信息（同一 Topic）
        await ctx.api.sendMessage(
          env.ADMIN_GID,
          `🚨 垃圾信息警告\n\n` +
          `发送者: ${senderName}${senderUser.username ? ` (@${senderUser.username})` : ''} (ID: ${senderId})\n` +
          `${ruleReason ? '规则判定' : 'AI 判定'}: ${judgment}\n` +
          `时间: ${utcPlus8Time}`,
          {
            reply_to_message_id: forwardedMessage.message_id,
            ...(spamTopic ? { message_thread_id: spamTopic.topicId } : {})
          }
        );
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

    // 检查是否达到自动加白条件
    const wasPromoted = await checkAndPromoteToWhitelist(env.DB, senderId.toString());

    // 如果用户被自动加白，可选通知管理员
    if (wasPromoted && WHITELIST_CONFIG.NOTIFY_ADMIN_ON_AUTO_WHITELIST && env.ADMIN_UID) {
      await ctx.api.sendMessage(
        env.ADMIN_UID,
        `✅ 用户 ${senderName}${senderUser.username ? ` (@${senderUser.username})` : ''} 已自动加入白名单（连续通过 ${WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT} 次检测）`
      );
    }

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
