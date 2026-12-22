import webpush from 'web-push';

const FIREBASE_URL = (process.env.FIREBASE_URL || 'https://beauty-stock-cf6db-default-rtdb.asia-southeast1.firebasedatabase.app').replace(/\/+$/, '');
const FIREBASE_AUTH = process.env.FIREBASE_DB_SECRET ? `?auth=${process.env.FIREBASE_DB_SECRET}` : '';

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:wenhao0521@gmail.com',
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

function getRemainingDays(item) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const deadlines = [];
  if (item.expDate) deadlines.push(new Date(item.expDate));
  if (item.openDate && item.pao > 0) {
    const paoDate = new Date(item.openDate);
    paoDate.setMonth(paoDate.getMonth() + Number(item.pao));
    deadlines.push(paoDate);
  }
  if (deadlines.length === 0) return null;
  const earliest = new Date(Math.min(...deadlines));
  return Math.ceil((earliest - today) / (1000 * 60 * 60 * 24));
}

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const roomsRes = await fetch(`${FIREBASE_URL}/beauty_stock_rooms.json${FIREBASE_AUTH}`);
    if (!roomsRes.ok) {
      const errDetail = await roomsRes.text();
      throw new Error(`Failed to fetch Firebase rooms (${roomsRes.status}): ${errDetail}`);
    }
    const rooms = await roomsRes.json();
    if (!rooms) return res.status(200).json({ ok: true, sentRooms: 0, results: [] });

    let sentRooms = 0;
    const results = [];

    for (const [spaceId, roomData] of Object.entries(rooms)) {
      if (!roomData || typeof roomData !== 'object') continue;
      const subs = roomData.push_subscriptions;
      if (!subs || typeof subs !== 'object') continue;

      const itemsNode = (roomData.items && typeof roomData.items === 'object') ? roomData.items : roomData;
      const notifiedLog = (roomData.notified_log && typeof roomData.notified_log === 'object') ? { ...roomData.notified_log } : {};

      const list7 = [];
      const list30 = [];
      let logChanged = false;

      for (const [key, item] of Object.entries(itemsNode)) {
        if (!item || typeof item !== 'object' || ['push_subscriptions', 'notified_log', 'empties'].includes(key)) continue;
        if (!item.name && !item.brand) continue;

        const days = getRemainingDays(item);
        if (days === null || days < 0) continue;

        const itemId = item.id || key;
        const itemKey = `${itemId}_${item.expDate || ''}_${item.openDate || ''}`.replace(/[.#$[\]]/g, '_');
        const sent = notifiedLog[itemKey] || {};
        const label = `${item.brand ? item.brand + ' ' : ''}${item.name}`;

        if (days <= 7 && !sent.d7) {
          list7.push(label);
          notifiedLog[itemKey] = { ...sent, d7: true, d30: true };
          logChanged = true;
        } else if (days <= 30 && !sent.d30) {
          list30.push(label);
          notifiedLog[itemKey] = { ...sent, d30: true };
          logChanged = true;
        }
      }

      if (list7.length === 0 && list30.length === 0) continue;

      const parts = [];
      if (list7.length > 0) parts.push(`7天內到期 ${list7.length} 筆`);
      if (list30.length > 0) parts.push(`30天內到期 ${list30.length} 筆`);

      const allNames = [...list7, ...list30];
      const previewNames = allNames.slice(0, 3).join('、') + (allNames.length > 3 ? `…等 ${allNames.length} 項` : '');

      const payload = JSON.stringify({
        title: `📦 效期提醒：${parts.join('、')}`,
        body: `${previewNames}，記得優先使用！`,
        url: '/'
      });

      for (const [subKey, subscription] of Object.entries(subs)) {
        try {
          const pushRes = await webpush.sendNotification(subscription, payload);
          results.push({ spaceId, subKey, status: 'ok', statusCode: pushRes.statusCode });
        } catch (err) {
          results.push({
            spaceId,
            subKey,
            status: 'error',
            statusCode: err.statusCode,
            body: err.body || err.message
          });
          if (err.statusCode === 404 || err.statusCode === 410) {
            await fetch(`${FIREBASE_URL}/beauty_stock_rooms/${encodeURIComponent(spaceId)}/push_subscriptions/${encodeURIComponent(subKey)}.json${FIREBASE_AUTH}`, {
              method: 'DELETE'
            });
          }
        }
      }

      if (logChanged) {
        await fetch(`${FIREBASE_URL}/beauty_stock_rooms/${encodeURIComponent(spaceId)}/notified_log.json${FIREBASE_AUTH}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(notifiedLog)
        });
      }

      sentRooms++;
    }

    return res.status(200).json({ ok: true, sentRooms, results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
