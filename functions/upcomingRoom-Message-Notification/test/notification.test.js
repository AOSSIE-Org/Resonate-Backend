const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TablesDB, Messaging } = require('node-appwrite');
const notify = require('../src/main');

test('notifies subscribers on later pages and includes the creator only once', async (t) => {
  const subscribers = Array.from({ length: 103 }, (_, i) => ({
    $id: 'row-' + i, userID: 'user-' + i
  }));
  process.env.SubscriberCollectionID = 'subscriptions';
  process.env.APPWRITE_FUNCTION_PROJECT_ID = 'test';
  const list = t.mock.method(TablesDB.prototype, 'listRows', async ({ tableId, queries }) => {
    if (tableId !== 'subscriptions') return { rows: [{ creatorUid: 'user-102' }] };
    const filters = queries.map(q => JSON.parse(q));
    assert.deepEqual(filters.find(q => q.attribute === 'upcomingRoomId').values, ['room']);
    const cursor = filters.find(q => q.method === 'cursorAfter');
    const start = cursor ? subscribers.findIndex(row => row.$id === cursor.values[0]) + 1 : 0;
    const size = filters.find(q => q.method === 'limit')?.values[0] ?? 25;
    return { rows: subscribers.slice(start, start + size) };
  });
  const push = t.mock.method(Messaging.prototype, 'createPush', async () => ({ $id: 'message' }));
  await notify({
    req: { headers: { 'x-appwrite-key': 'test' }, body: JSON.stringify({ roomId: 'room' }) },
    res: { json: value => value }, log: () => {}, error: assert.fail
  });
  assert.deepEqual(push.mock.calls[0].arguments[0].users, subscribers.map(row => row.userID));
  assert.ok(list.mock.callCount() > 2);
});
