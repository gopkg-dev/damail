import { isDeepStrictEqual } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { db, isConnectionLost } from '../db/index.js';
import { messages, messageSecurity } from '../db/schema.js';
import { errorMessage } from '../lib/db-errors.js';
import { bus } from '../lib/events.js';
import { stripNul } from '../lib/strip-nul.js';
import { messageBody, parseRaw, readRaw } from './ingest.js';
import { saveGrams } from './message-grams.js';
import { buildSearchText } from './search-text.js';
import { ensureSecurity } from './security.js';

const BATCH = 50;

/** 重新解析一封邮件的附件；没有变化（拆不开、已经拆过）返回 null */
async function unpack(id: number, rawPath: string) {
  const { attachments } = stripNul(messageBody(await parseRaw(await readRaw(rawPath))));
  return db.transaction(async (tx) => {
    const [m] = await tx.select().from(messages).where(eq(messages.id, id)).for('update');
    // 解析期间邮件被删除或换了原始内容
    if (!m || m.truncated || m.rawPath !== rawPath || isDeepStrictEqual(m.attachments, attachments)) return null;
    const searchText = stripNul(buildSearchText({ ...m, attachments }));
    const [row] = await tx
      .update(messages)
      .set({ attachments, hasAttachments: attachments.some((a) => !a.inline), searchText })
      .where(eq(messages.id, id))
      .returning();
    await saveGrams(tx, [{ id, searchText }]);
    // 附件名参与安全检测，旧结果作废。删掉后即使下面没算成，读取时或下次启动也会补算
    await tx.delete(messageSecurity).where(eq(messageSecurity.messageId, id));
    return row!;
  });
}

/**
 * 给旧邮件拆开 winmail.dat，从新到旧。不记进度：拆开后就不再列出 winmail.dat，不会再查到；
 * 没能全部拆开的每次启动重新看一遍，数量很少。只有预览的邮件在补齐全文时处理
 */
export async function backfillTnef(): Promise<void> {
  let total = 0;
  let before = Number.MAX_SAFE_INTEGER;
  const affected = new Map<number, number>();
  try {
    for (;;) {
      const { rows } = await db.execute<{ id: string; raw_path: string }>(sql`
        SELECT m.id, m.raw_path FROM messages m
        WHERE m.id < ${before}::bigint AND NOT m.truncated AND m.raw_path IS NOT NULL AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(m.attachments) a
          WHERE a->>'contentType' ~* '^application/(vnd\\.)?ms-tnef$' OR a->>'filename' ~* '^win(mail)?\\.dat$'
        )
        ORDER BY m.id DESC LIMIT ${BATCH}
      `);
      for (const r of rows) {
        try {
          const updated = await unpack(Number(r.id), r.raw_path);
          if (!updated) continue;
          total++;
          if (!affected.has(updated.accountId)) affected.set(updated.accountId, updated.folderId);
          await ensureSecurity(updated);
        } catch (err) {
          if (isConnectionLost(err)) throw err;
          // 原始文件丢失等，单封有问题不影响其余邮件
          console.warn(`[tnef] 邮件 ${r.id} 的 winmail.dat 处理失败，已跳过：`, errorMessage(err));
        }
      }
      if (rows.length < BATCH) break;
      before = Number(rows.at(-1)!.id);
    }
    if (total) console.log(`[tnef] 拆开了 ${total} 封旧邮件里的 winmail.dat`);
  } catch (err) {
    console.warn('[tnef] 拆开旧邮件的 winmail.dat 失败，下次启动时继续：', errorMessage(err));
  }
  for (const [accountId, folderId] of affected) bus.publish({ type: 'messages.updated', accountId, folderId });
}
