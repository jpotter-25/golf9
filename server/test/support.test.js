import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addRequesterSupportReply,
  addSupportNote,
  adminTickets,
  createSupportTicket,
  createPublicSupportTicket,
  erasePlayerSupportTickets,
  isOpenSupportTicket,
  normalizeAdminStore,
  updateSupportTicket,
  publicSupportTicket,
} from '../admin.js';

function request() {
  return {
    ip: '127.0.0.1',
    headers: { 'user-agent': 'Nine Below website test' },
  };
}

test('deletion removes protected and legacy case content without linking separate contacts', () => {
  const store = {};
  const a = { userId: 'player-a', displayName: 'Case A' };
  const body = { category: 'private category', subject: 'personal subject', message: 'personal message' };
  const { ticket } = createSupportTicket(store, request(), a, body);
  addSupportNote(store, ticket.ticketId, { adminId: 'staff' }, 'private note');
  createSupportTicket(store, request(), { userId: 'player-b', displayName: 'Case B' }, body);
  const web = createPublicSupportTicket(store, request(), { ...body, name: a.displayName, email: 'a@example.com' });
  normalizeAdminStore(store);
  const other = structuredClone(store.supportTickets.slice(1));
  store.supportTickets.push({ ...body, ticketId: 'old', ...a, deviceHash: 'device', notes: [{ text: 'note' }] });
  assert.ok(store.supportTickets[0].protectedPayloadEncrypted);
  erasePlayerSupportTickets(store, a.userId);
  erasePlayerSupportTickets(store, a.userId);
  const restored = normalizeAdminStore(JSON.parse(JSON.stringify(store)));
  const retained = restored.supportTickets.filter(t => t.accountErased);
  assert.equal(retained.length, 2);
  for (const item of retained) {
    assert.notEqual(item.ticketId, ticket.ticketId);
    assert.notEqual(item.ticketId, 'old');
    assert.equal(item.createdAt % 86400000, 0);
    assert.deepEqual(item, {
      ticketId: item.ticketId, userId: null, accountErased: true, category: 'general',
      status: 'closed', source: 'in_app', createdAt: item.createdAt, updatedAt: item.createdAt,
    });
    assert.ok(addSupportNote(restored, item.ticketId, {}, 'new text').error);
    assert.ok(updateSupportTicket(restored, item.ticketId, { status: 'open' }).error);
  }
  assert.deepEqual(restored.supportTickets.filter(t => !t.accountErased), other);
  assert.ok(publicSupportTicket(restored, web.ticket.publicReference, web.accessToken).ticket);
  for (const includePii of [true, false]) {
    assert.equal(adminTickets(restored, null, { includePii }).length, 2);
  }
});

test('pre-existing deleted cases stay inaccessible without a historical rewrite', () => {
  const store = {};
  const web = createPublicSupportTicket(store, request(), {
    name: 'Legacy', email: 'legacy@example.com', message: 'Protected old content',
  });
  const saved = store.supportTickets[0];
  assert.ok(isOpenSupportTicket(saved));
  saved.userId = 'deleted:legacy';
  assert.equal(isOpenSupportTicket(saved), false);
  for (const includePii of [true, false]) {
    assert.deepEqual(adminTickets(store, null, { includePii }), []);
  }
  assert.ok(publicSupportTicket(store, web.ticket.publicReference, web.accessToken).error);
  assert.ok(addSupportNote(store, saved.ticketId, {}, 'new note').error);
  assert.ok(updateSupportTicket(store, saved.ticketId, { status: 'open' }).error);
  assert.equal(store.supportTickets[0].protectedPayloadEncrypted, saved.protectedPayloadEncrypted);
});

test('public support tickets use private token links and expose only public conversation entries', () => {
  const store = {};
  const created = createPublicSupportTicket(store, request(), {
    product: 'ninebelow',
    website: 'https://ninebelow.potterwell.com/?token=private#private',
    name: 'Test Player',
    email: 'player@example.com',
    category: 'gameplay',
    subject: 'Question about a match',
    message: 'I would like help understanding what happened in my match.',
  });

  assert.equal(created.error, undefined);
  assert.equal(adminTickets(store, null, { includePii: true })[0].website, 'https://ninebelow.potterwell.com');
  assert.ok(created.accessToken);
  assert.ok(created.ticket.publicReference);
  assert.equal(created.ticket.publicAccessTokenHash, undefined);
  assert.match(store.supportTickets[0].publicAccessTokenHash, /^v1:/);
  assert.equal(JSON.stringify(store).includes(created.accessToken), false);
  assert.match(store.supportTickets[0].protectedPayloadEncrypted, /^v1\./);
  assert.equal(JSON.stringify(store).includes('player@example.com'), false);
  assert.equal(JSON.stringify(store).includes('Question about a match'), false);
  const redacted = adminTickets(store, null, { includePii: false })[0];
  assert.equal(redacted.contactEmail, null);
  assert.equal(redacted.subject, 'Protected support request');
  assert.equal(redacted.notes.length, 0);
  assert.equal(publicSupportTicket(store, created.ticket.publicReference, 'wrong-token').error.length > 0, true);

  const admin = { adminId: 'support-admin', displayName: 'Support Admin' };
  addSupportNote(store, created.ticket.ticketId, admin, 'Internal investigation details.', { public: false });
  addSupportNote(store, created.ticket.ticketId, admin, 'We are reviewing this for you.', { public: true });
  addRequesterSupportReply(store, created.ticket.publicReference, created.accessToken, {
    message: 'Thank you. Here is one more detail.',
  });

  const result = publicSupportTicket(store, created.ticket.publicReference, created.accessToken);
  assert.equal(result.error, undefined);
  assert.equal(result.ticket.reference, created.ticket.publicReference);
  assert.deepEqual(
    result.ticket.messages.map(entry => entry.text),
    [
      'I would like help understanding what happened in my match.',
      'We are reviewing this for you.',
      'Thank you. Here is one more detail.',
    ],
  );
  assert.deepEqual(
    result.ticket.messages.map(entry => entry.authorType),
    ['requester', 'admin', 'requester'],
  );
  assert.equal(JSON.stringify(result).includes('Internal investigation details.'), false);
  assert.equal(JSON.stringify(result).includes('player@example.com'), false);
});

test('requester replies are blocked after a support case is closed', () => {
  const store = {};
  const created = createPublicSupportTicket(store, request(), {
    source: 'potterwell',
    name: 'Site Visitor',
    email: 'visitor@example.com',
    subject: 'Business question',
    message: 'I have a question about working with Potterwell.',
  });
  assert.match(created.ticket.publicReference, /^PW-/);
  store.supportTickets[0].status = 'closed';

  const result = addRequesterSupportReply(
    store,
    created.ticket.publicReference,
    created.accessToken,
    { message: 'Can I add another note?' },
  );

  assert.equal(result.error, 'This support case is closed.');
});

test('authenticated users cannot allocate an unbounded number of active support tickets', () => {
  const store = {};
  const user = { userId: 'user-one', displayName: 'Player One' };
  for (let index = 0; index < 25; index += 1) {
    const created = createSupportTicket(store, request(), user, {
      subject: `Case ${index + 1}`,
      message: 'A legitimate support request with enough detail.',
    });
    assert.equal(created.error, undefined);
  }

  const refused = createSupportTicket(store, request(), user, {
    subject: 'One too many',
    message: 'This request should be refused by the active-case storage bound.',
  });
  assert.match(refused.error, /too many active support cases/i);
  assert.equal(store.supportTickets.length, 25);
});
