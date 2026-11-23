"use strict";

// Live (Socket.IO) delivery of notifications, with no database and no socket of its own: everything it needs is
// injected, so the rules are unit-tested (tests/realtime.core.test.js). src/services/realtime.service.js wires the real ones.
//
// Rules, in one place:
//   - only people who are connected right now are looked at; everyone else gets the push they already get;
//   - nothing here can fail the action that caused it: every error is swallowed and logged;
//   - a fan-out (one event, many people) is capped, so one post to a whole university cannot stall the server;
//   - private message text goes out only as the same short preview the push already carries.

const { categoryOf, countsByCategory } = require("../utils/notification.rules");

const MAX_LIVE_RECIPIENTS = 500;
const PREVIEW_LENGTH = 80;

function createRealtime({ emitToUser, isUserOnline, loadActor, loadUnreadRows, log = console }) {
  const idOf = (v) => (v === undefined || v === null ? "" : String(v));
  const guarded = async (label, work) => {
    try {
      return await work();
    } catch (error) {
      log.error(`✗ Realtime (${label}) failed:`, error && error.message);
      return 0;
    }
  };

  // Unread count per tab for one person, in the shape GET /notifications already returns.
  async function countsFor(userId) {
    const counts = countsByCategory(await loadUnreadRows(idOf(userId)));
    return { unreadCount: counts.all, counts };
  }

  // `created` is [{ recipientId, id, createdAt }] for the rows just written; `row` is what they share.
  // Returns how many people were told.
  const notificationsCreated = ({ created, row }) =>
    guarded("notification", async () => {
      const online = (created || []).filter((c) => c && c.recipientId && isUserOnline(idOf(c.recipientId))).slice(0, MAX_LIVE_RECIPIENTS);
      if (online.length === 0) return 0;

      // The actor is the same for everyone, so look them up once.
      const actor = row.actorId ? await loadActor(idOf(row.actorId)) : null;
      const category = categoryOf(row.type);
      let told = 0;
      for (const c of online) {
        const delivered = emitToUser(idOf(c.recipientId), "notification:new", {
          id: c.id ? idOf(c.id) : null,
          type: row.type,
          category,
          title: row.title,
          message: row.message || "",
          link: row.link || "",
          createdAt: c.createdAt || new Date().toISOString(),
          actorName: actor ? actor.name || null : null,
          actorAvatarUrl: actor ? actor.avatarUrl || null : null,
        });
        if (!delivered) continue;
        told += 1;
        // The badge numbers follow the new row; one failing lookup must not stop the others.
        await guarded("count", async () => emitToUser(idOf(c.recipientId), "notification:count", await countsFor(c.recipientId)));
      }
      return told;
    });

  // After "mark read" / "mark all read": keeps the person's other open devices in step.
  const countsChanged = (userId) =>
    guarded("count", async () => {
      if (!userId || !isUserOnline(idOf(userId))) return 0;
      return emitToUser(idOf(userId), "notification:count", await countsFor(userId)) ? 1 : 0;
    });

  // A direct message was sent: tell the other person's open devices. Same short preview as the push, nothing more.
  const messageCreated = ({ recipientIds, conversationId, messageId, senderId, text, createdAt }) =>
    guarded("message", async () => {
      let told = 0;
      const preview = String(text || "").trim();
      for (const raw of (recipientIds || []).slice(0, MAX_LIVE_RECIPIENTS)) {
        const id = idOf(raw);
        if (!id || id === idOf(senderId) || !isUserOnline(id)) continue;
        if (
          emitToUser(id, "message:new", {
            conversationId: idOf(conversationId),
            messageId: idOf(messageId),
            senderId: idOf(senderId),
            preview: preview.length > PREVIEW_LENGTH ? preview.slice(0, PREVIEW_LENGTH) + "..." : preview,
            createdAt: createdAt || new Date().toISOString(),
          })
        ) {
          told += 1;
        }
      }
      return told;
    });

  return { notificationsCreated, countsChanged, messageCreated, countsFor };
}

module.exports = { createRealtime, MAX_LIVE_RECIPIENTS, PREVIEW_LENGTH };
