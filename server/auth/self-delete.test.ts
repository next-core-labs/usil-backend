import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Express } from 'express';
import { createApp } from '../app.ts';
import { hashPassword } from './auth.ts';
import { DELETE_BALANCE_LEFT, DELETE_OPEN_ORDERS, DELETE_PAYOUT_IN_REVIEW, selfDeleteProblem } from './self-delete.ts';

const PASSWORD = 'secret123';
const DAY = 24 * 60 * 60 * 1000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

const CLIENT = { id: 'usr-cl', name: 'سارة', email: 'sara@usil.sa', phone: '0500000005', role: 'client' };
const OTHER = { id: 'usr-cl2', name: 'هند', email: 'hind@usil.sa', phone: '0500000006', role: 'client' };
const VENDOR = { id: 'usr-ve', name: 'قهوة', email: 'coffee@usil.sa', phone: '0500000007', role: 'vendor' };

function booking(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, userId: CLIENT.id, name: CLIENT.name, phone: CLIENT.phone, email: CLIENT.email, serviceName: 'ركن قهوة',
    notes: 'البيت الأبيض', city: 'الرياض', eventDate: day(20), paymentMethod: 'moyasar', settlement: '',
    items: [{ id: 'lst-1', title: 'ركن قهوة', price: 500, quantity: 1, vendorId: VENDOR.id }], vendorIds: [VENDOR.id],
    totalAmount: 500, bookingMode: 'approval', status: 'مؤكد', paymentStatus: 'paid', createdAt: '2026-01-01 10:00', ...extra,
  };
}

type Call = (method: string, route: string, body?: unknown, cookie?: string) => Promise<{ status: number; json: any; cookie: string }>;

async function withApp(files: Record<string, unknown>, run: (call: Call, data: (name: string) => any, dir: string) => Promise<void>) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usil-self-delete-'));
  const dir = path.join(rootDir, 'data');
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const users = [CLIENT, OTHER, VENDOR].map((user) => ({ ...user, avatarUrl: '', emailVerified: true, passwordHash: hashPassword(PASSWORD) }));
  // Markers of one-time cleanups that would otherwise remove the seeded vendor on first start.
  const done = { 'vendors-wiped-v4.json': {}, 'vendor-commerce-cleared.json': {} };
  for (const [name, value] of Object.entries({ 'users.json': users, ...done, ...files })) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  }
  const app: Express = createApp({ rootDir, readIndexHtml: () => '<html></html>' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const call: Call = async (method, route, body, cookie) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie().find((value) => value.startsWith('usil_sid='));
    return { status: res.status, json: await res.json(), cookie: set ? set.split(';')[0] : '' };
  };
  const data = (name: string) => {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [];
  };
  try {
    await run(call, data, dir);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const signIn = async (call: Call, email: string) => (await call('POST', '/api/auth/login', { email, password: PASSWORD })).cookie;

describe('DELETE /api/auth/me', () => {
  it('needs a session and the right password', async () => {
    await withApp({}, async (call, data) => {
      assert.equal((await call('DELETE', '/api/auth/me', { password: PASSWORD })).status, 401);
      const cookie = await signIn(call, CLIENT.email);
      assert.equal((await call('DELETE', '/api/auth/me', { password: 'wrong' }, cookie)).status, 403);
      assert.equal((await call('DELETE', '/api/auth/me', {}, cookie)).status, 403);
      assert.ok(data('users.json').some((user: any) => user.id === CLIENT.id));
    });
  });

  it('removes a client: sign-in, sessions, photos, messages, and details on finished orders', async () => {
    const files = {
      'bookings.json': [
        booking('BK-paid-open'),
        booking('BK-done', { status: 'مكتمل', eventDate: day(-3) }),
        booking('BK-unpaid', { paymentStatus: 'unpaid', status: 'بانتظار موافقة المورّد' }),
        booking('BK-other', { userId: OTHER.id, name: OTHER.name, email: OTHER.email, status: 'مكتمل' }),
      ],
      'support-messages.json': [
        { id: 'sup-1', name: 'سارة', email: CLIENT.email, phone: '', message: 'س', createdAt: '' },
        { id: 'sup-2', name: 'هند', email: OTHER.email, phone: '', message: 'س', createdAt: '' },
      ],
      'courier-applications.json': [{ id: 'crr-1', applicantUserId: CLIENT.id, firstName: 'سارة', nationalId: '1098765432', status: 'pending' }],
    };
    await withApp(files, async (call, data, dir) => {
      const photo = `avatar-${CLIENT.id}-0123456789abcdef.jpg`;
      const notHers = `avatar-${OTHER.id}-0123456789abcdef.jpg`;
      for (const name of [photo, notHers]) fs.writeFileSync(path.join(dir, 'uploads', name), 'x');
      const cookie = await signIn(call, CLIENT.email);
      assert.equal((await call('DELETE', '/api/auth/me', { password: PASSWORD }, cookie)).status, 200);

      assert.equal((await call('GET', '/api/auth/me', undefined, cookie)).json.user, null);
      assert.equal((await call('POST', '/api/auth/login', { email: CLIENT.email, password: PASSWORD })).status, 401);
      assert.deepEqual(data('users.json').map((user: any) => user.id).filter((id: string) => id.startsWith('usr-cl')), [OTHER.id]);
      assert.equal(fs.existsSync(path.join(dir, 'uploads', photo)), false);
      assert.equal(fs.existsSync(path.join(dir, 'uploads', `avatar-${CLIENT.id}.svg`)), false);
      assert.equal(fs.existsSync(path.join(dir, 'uploads', notHers)), true);
      assert.deepEqual(data('support-messages.json').map((row: any) => row.id), ['sup-2']);
      assert.deepEqual(data('courier-applications.json'), []);

      const row = (id: string) => data('bookings.json').find((item: any) => item.id === id);
      // The vendor still has to reach her for the paid event.
      assert.equal(row('BK-paid-open').phone, CLIENT.phone);
      assert.equal(row('BK-paid-open').forgetClient, true);
      for (const id of ['BK-done', 'BK-unpaid']) {
        assert.equal(row(id).name, 'حساب محذوف');
        assert.equal(`${row(id).phone}${row(id).email}${row(id).notes}`, '');
        assert.equal(row(id).userId, undefined);
      }
      assert.equal(row('BK-unpaid').status, 'ملغي');
      assert.equal(row('BK-other').name, OTHER.name);
    });
  });

  it('strips a deleted client from a paid order 30 days after the event, on the next start', async () => {
    const files = { 'bookings.json': [
      booking('BK-old', { forgetClient: true, eventDate: day(-40) }),
      booking('BK-recent', { forgetClient: true, eventDate: day(-5) }),
      booking('BK-owed', { forgetClient: true, eventDate: day(-40), status: 'ملغي', cancellation: { refundStatus: 'pending' } }),
      booking('BK-kept', { eventDate: day(-40) }),
    ] };
    await withApp(files, async (_call, data) => {
      assert.deepEqual(
        data('bookings.json').map((row: any) => row.name),
        ['حساب محذوف', CLIENT.name, CLIENT.name, CLIENT.name],
      );
    });
  });

  it('makes a vendor finish paid orders first, then removes their application with its ID and IBAN', async () => {
    const application = { id: 'app-1', email: VENDOR.email, nationalId: '1098765432', iban: 'SA00', status: 'approved', passwordHash: 'x' };
    await withApp({ 'bookings.json': [booking('BK-1')], 'vendor-applications.json': [application] }, async (call, data) => {
      const cookie = await signIn(call, VENDOR.email);
      const blocked = await call('DELETE', '/api/auth/me', { password: PASSWORD }, cookie);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.error, DELETE_OPEN_ORDERS);
      assert.equal(data('vendor-applications.json').length, 1);
    });
    await withApp({ 'vendor-applications.json': [application] }, async (call, data) => {
      const cookie = await signIn(call, VENDOR.email);
      assert.equal((await call('DELETE', '/api/auth/me', { password: PASSWORD }, cookie)).status, 200);
      assert.deepEqual(data('vendor-applications.json'), []);
    });
  });

  it('names what a vendor still has open', () => {
    assert.equal(selfDeleteProblem({ pending: 0, available: 0, inReview: 0 }), null);
    assert.equal(selfDeleteProblem({ pending: 1, available: 1, inReview: 1 }), DELETE_OPEN_ORDERS);
    assert.equal(selfDeleteProblem({ pending: 0, available: 1, inReview: 1 }), DELETE_PAYOUT_IN_REVIEW);
    assert.equal(selfDeleteProblem({ pending: 0, available: 1, inReview: 0 }), DELETE_BALANCE_LEFT);
  });
});

describe('reports and blocking', () => {
  const thread = {
    id: 'chat-1', kind: 'client_vendor', vendorId: VENDOR.id, vendorName: 'قهوة', clientId: CLIENT.id, clientName: 'سارة',
    messages: [{ id: 'm1', seq: 1, side: 'vendor', senderId: VENDOR.id, senderName: 'قهوة', body: 'كلام مسيء', createdAt: '2026-01-01T00:00:00Z' }],
    readSeq: {}, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };

  it('puts a listing report from a visitor in the support inbox', async () => {
    await withApp({}, async (call, data) => {
      assert.equal((await call('POST', '/api/reports', { listingId: 'lst-1', reason: 'nope' })).status, 400);
      assert.equal((await call('POST', '/api/reports', { listingId: 'lst-1', title: 'ركن', reason: 'scam', details: 'سعر وهمي' })).status, 201);
      assert.match(data('support-messages.json')[0].message, /«ركن» \(lst-1\)[\s\S]*احتيال[\s\S]*سعر وهمي/);
    });
  });

  it('reports a thread with the other side\'s words, only for its members', async () => {
    await withApp({ 'chats.json': [thread] }, async (call, data) => {
      const outsider = await signIn(call, OTHER.email);
      assert.equal((await call('POST', '/api/chats/chat-1/report', { reason: 'offensive' }, outsider)).status, 404);
      const cookie = await signIn(call, CLIENT.email);
      assert.equal((await call('POST', '/api/chats/chat-1/report', { reason: 'offensive' }, cookie)).status, 201);
      const [row] = data('support-messages.json');
      assert.equal(row.email, CLIENT.email);
      assert.match(row.message, /محادثة مع قهوة[\s\S]*كلام مسيء/);
    });
  });

  it('stops both sides writing until the side that blocked lifts it', async () => {
    await withApp({ 'chats.json': [thread] }, async (call) => {
      const client = await signIn(call, CLIENT.email);
      const vendor = await signIn(call, VENDOR.email);
      const send = (cookie: string) => call('POST', '/api/chats/chat-1/messages', { body: 'مرحبا' }, cookie);
      assert.equal((await call('POST', '/api/chats/chat-1/block', { blocked: true }, client)).json.data.blockedBy, 'client');
      assert.equal((await send(vendor)).status, 403);
      assert.equal((await send(client)).status, 403);
      assert.equal((await call('POST', '/api/chats/chat-1/block', { blocked: false }, vendor)).status, 403);
      assert.equal((await call('POST', '/api/chats/chat-1/block', { blocked: false }, client)).json.data.blockedBy, null);
      assert.equal((await send(vendor)).status, 201);
    });
  });
});
