import { expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createPlugin } from './index';

type Row = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
type Send = Parameters<BbPluginApi['sdk']['threads']['send']>[0];
const sessionId = 'b77bc81a-9777-466c-b231-e04784794c01';
const replacement = 'b77bc81a-9777-466c-b231-e04784794c02';

// One hub call on `home`, able to delegate into `other` (Claude) and `codex-thread` (Codex).
async function setup() {
  const rows = new Map<string, Row[]>([['home', []], ['other', []], ['codex-thread', []]]);
  const status = new Map<string, 'idle' | 'active'>([['home', 'idle'], ['other', 'idle'], ['codex-thread', 'idle']]);
  const requests: Send[] = [];
  const add = (threadId: string, type: string, data: unknown, turnId: string | null) => {
    const list = rows.get(threadId)!;
    list.push({ id: `${threadId}-${list.length}`, seq: list.length + 1, createdAt: 0, threadId, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, type, data } as Row);
  };
  const { bb, harness } = createFakePluginHost({ pluginId: 'live-voice', sdk: { threads: {
    get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: threadId === 'codex-thread' ? 'codex' : 'claude', status: status.get(threadId) ?? 'idle' }),
    events: { list: async args => { const result = (rows.get(args.threadId) ?? []).filter(row => row.seq > Number(args.afterSeq ?? 0)); return (args.order === 'desc' ? result.reverse() : result).slice(0, Number(args.limit ?? 100)); } },
    interactions: { list: async () => [] },
    send: async args => { requests.push(args); status.set(args.threadId, 'active'); add(args.threadId, 'client/turn/requested', { requestId: `req-${args.threadId}-${requests.length}`, input: args.input }, null); return { ok: true, delivery: 'sent' }; },
    stop: async () => ({ ok: true }),
  } } });
  await createPlugin(async () => 'answer', undefined, undefined, { busyPollMs: 20 })(bb);
  await harness.behavior.callRpc('start', { sessionId, threadId: 'home', sdp: 'offer' });
  const event = (threadId: string) => harness.behavior.emitThreadEvent('experimental_thread.events', { thread: makeThreadResponse({ id: threadId, providerId: 'claude' }), sequence: rows.get(threadId)!.length });
  const answer = async (threadId: string, request: number, text: string) => {
    const requestId = `req-${threadId}-${request}`;
    add(threadId, 'turn/input/accepted', { clientRequestId: requestId }, `turn-${threadId}`);
    add(threadId, 'item/completed', { item: { id: `msg-${threadId}`, type: 'agentMessage', text } }, `turn-${threadId}`);
    add(threadId, 'turn/completed', { status: 'completed' }, `turn-${threadId}`);
    status.set(threadId, 'idle');
    await event(threadId);
  };
  const poll = async (id = sessionId) => (await harness.behavior.callRpc('poll', { sessionId: id })) as { updates: { id: string; text: string; final: boolean }[]; state: string; ended: string | null; queued?: string[] };
  const delegate = (id: string, text: string, threadId?: string, extra: Record<string, unknown> = {}) => harness.behavior.callRpc('delegate', { sessionId, id, text, turns: [], ...(threadId ? { threadId } : {}), ...extra });
  return { harness, requests, answer, poll, delegate, setStatus: (threadId: string, next: 'idle' | 'active') => status.set(threadId, next) };
}

it('runs requests for two threads side by side without one superseding the other', async () => {
  const t = await setup();
  try {
    await t.delegate('home-request', 'Summarise the home thread');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await t.delegate('other-request', 'What is blocking the other thread?', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(2));
    expect(t.requests.map(request => [request.threadId, request.mode])).toEqual([['home', 'start'], ['other', 'start']]);
    expect((await t.poll()).state).toBe('working');
    await t.answer('other', 2, 'An expired API key.');
    await t.answer('home', 1, 'Home is on track.');
    await vi.waitFor(async () => expect((await t.poll()).updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'other-request', text: 'An expired API key.' }),
      expect.objectContaining({ id: 'home-request', text: 'Home is on track.' }),
    ])));
    expect((await t.poll()).updates.filter(update => update.final).map(update => update.id).sort()).toEqual(['home-request', 'other-request']);
    await vi.waitFor(async () => expect((await t.poll()).state).toBe('ready'));
  } finally { await t.harness.lifecycle.dispose(); }
});

it('keeps each thread’s corrections in its own lane', async () => {
  const t = await setup();
  try {
    await t.delegate('other-first', 'Check the other thread', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await t.delegate('home-first', 'Check home');
    await vi.waitFor(() => expect(t.requests).toHaveLength(2));
    await t.delegate('other-correction', 'Only the deploy notes', 'other');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(t.requests).toHaveLength(2);
    await t.answer('other', 1, 'unused');
    await vi.waitFor(() => expect(t.requests).toHaveLength(3));
    expect(t.requests[2]).toMatchObject({ threadId: 'other', mode: 'start' });
    expect(JSON.stringify(t.requests[2]?.input)).toContain('Only the deploy notes');
    expect((await t.poll()).updates.some(update => update.id === 'home-first' && update.final)).toBe(false);
  } finally { await t.harness.lifecycle.dispose(); }
});

it('refuses to route a request into a Codex thread through the delegated path', async () => {
  const t = await setup();
  try {
    await t.delegate('codex-request', 'Run the tests', 'codex-thread');
    await vi.waitFor(async () => expect((await t.poll()).updates).toEqual([expect.objectContaining({ id: 'codex-request', final: true, text: expect.stringContaining('Codex threads use their own native voice call') })]));
    expect(t.requests).toHaveLength(0);
  } finally { await t.harness.lifecycle.dispose(); }
});

it('drops work in an archived thread, says so, and keeps the call on its own thread', async () => {
  const t = await setup();
  try {
    await t.delegate('other-request', 'Check the other thread', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await t.harness.behavior.emitThreadEvent('thread.archived', { thread: makeThreadResponse({ id: 'other', providerId: 'claude' }) });
    await vi.waitFor(async () => expect((await t.poll()).state).toBe('ready'));
    expect((await t.poll()).updates).toEqual([expect.objectContaining({ id: 'other-request', final: true, text: expect.stringContaining('archived or deleted') })]);
    await t.delegate('home-request', 'Check home');
    await vi.waitFor(() => expect(t.requests).toHaveLength(2));
    expect(t.requests[1]?.threadId).toBe('home');
  } finally { await t.harness.lifecycle.dispose(); }
});

it('lets a replacement call overlap the call it names on the same thread, and only that one', async () => {
  const t = await setup();
  try {
    await expect(t.harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'home', sdp: 'offer' })).rejects.toThrow('already has a Tandem call');
    await expect(t.harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'home', sdp: 'offer', replacesSessionId: 'b77bc81a-9777-466c-b231-e04784794c09' })).rejects.toThrow('already has a Tandem call');
    await expect(t.harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'home', sdp: 'offer', replacesSessionId: sessionId })).resolves.toMatchObject({ sdp: 'answer', adapter: 'delegated' });
    expect((await t.poll(sessionId)).ended).toBeNull();
    expect(await t.harness.behavior.callRpc('stop', { sessionId })).toEqual({ stopped: true });
    await expect(t.poll(replacement)).resolves.toMatchObject({ ended: null });
  } finally { await t.harness.lifecycle.dispose(); }
});

it('does not overlap native Codex calls on one thread', async () => {
  const native = vi.fn(async () => ({ sdp: 'native-answer' }));
  const { bb, harness } = createFakePluginHost({ pluginId: 'live-voice', sdk: { threads: {
    get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: 'codex', status: 'idle' }),
    events: { list: async () => [] },
    interactions: { list: async () => [] },
  } } });
  await createPlugin(async () => 'answer', native as never)(bb);
  try {
    await harness.behavior.callRpc('start', { sessionId, threadId: 'codex-thread', sdp: 'offer' });
    await expect(harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'codex-thread', sdp: 'offer', replacesSessionId: sessionId })).rejects.toThrow('cannot overlap');
  } finally { await harness.lifecycle.dispose(); }
});

it('queues a request for a busy thread when asked, reports it, and sends it once the thread is free', async () => {
  const t = await setup();
  try {
    t.setStatus('other', 'active');
    await t.delegate('queued-request', 'What is the Walrus blocker?', 'other', { whenBusy: 'queue', hubContext: 'Spoken through the hub kiosk; hand off if not yours.' });
    await vi.waitFor(async () => expect((await t.poll()).queued).toEqual(['other']));
    expect(t.requests).toHaveLength(0);
    t.setStatus('other', 'idle');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    expect(t.requests[0]).toMatchObject({ threadId: 'other', mode: 'start' });
    expect(JSON.stringify(t.requests[0]?.input)).toContain('Spoken through the hub kiosk');
    expect((await t.poll()).queued).toBeUndefined();
  } finally { await t.harness.lifecycle.dispose(); }
});

it('still refuses a busy thread by default', async () => {
  const t = await setup();
  try {
    t.setStatus('other', 'active');
    await t.delegate('refused', 'What is the Walrus blocker?', 'other');
    await vi.waitFor(async () => expect((await t.poll()).updates).toEqual([expect.objectContaining({ id: 'refused', final: true, text: expect.stringContaining('already working') })]));
    expect(t.requests).toHaveLength(0);
  } finally { await t.harness.lifecycle.dispose(); }
});

it('hands running and queued voice work to the call that replaces it, and delivers its answers there', async () => {
  const t = await setup();
  try {
    await t.delegate('running-request', 'What is blocking the other thread?', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    t.setStatus('home', 'active');
    await t.delegate('queued-request', 'Summarise home', undefined, { whenBusy: 'queue' });
    await vi.waitFor(async () => expect((await t.poll()).queued).toEqual(['home']));
    await t.harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'home', sdp: 'offer', replacesSessionId: sessionId });
    expect(await t.harness.behavior.callRpc('stop', { sessionId })).toEqual({ stopped: true });
    await vi.waitFor(async () => expect((await t.poll(replacement)).queued).toEqual(['home']));
    await t.answer('other', 1, 'An expired API key.');
    await vi.waitFor(async () => expect((await t.poll(replacement)).updates).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'running-request', text: 'An expired API key.' })])));
    t.setStatus('home', 'idle');
    await vi.waitFor(() => expect(t.requests).toHaveLength(2));
    expect(t.requests[1]).toMatchObject({ threadId: 'home', mode: 'start' });
    await t.answer('home', 2, 'Home is on track.');
    await vi.waitFor(async () => expect((await t.poll(replacement)).updates).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'queued-request', text: 'Home is on track.', final: false }), expect.objectContaining({ id: 'queued-request', final: true })])));
    await vi.waitFor(async () => expect((await t.poll(replacement)).state).toBe('ready'));
  } finally { await t.harness.lifecycle.dispose(); }
});

it('delivers an answer the replaced call produced but never polled', async () => {
  const t = await setup();
  try {
    await t.delegate('late-request', 'What is blocking the other thread?', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await t.poll();
    await t.harness.behavior.callRpc('start', { sessionId: replacement, threadId: 'home', sdp: 'offer', replacesSessionId: sessionId });
    await t.answer('other', 1, 'An expired API key.');
    await new Promise(resolve => setTimeout(resolve, 30));
    await t.harness.behavior.callRpc('stop', { sessionId });
    expect((await t.poll(replacement)).updates).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'late-request', text: 'An expired API key.' })]));
  } finally { await t.harness.lifecycle.dispose(); }
});

it('still cancels voice work when a call ends without a replacement', async () => {
  const t = await setup();
  try {
    t.setStatus('other', 'active');
    await t.delegate('queued-request', 'What is the Walrus blocker?', 'other', { whenBusy: 'queue' });
    await vi.waitFor(async () => expect((await t.poll()).queued).toEqual(['other']));
    await t.harness.behavior.callRpc('stop', { sessionId });
    t.setStatus('other', 'idle');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(t.requests).toHaveLength(0);
  } finally { await t.harness.lifecycle.dispose(); }
});

it('cancels a queued request without stopping the busy thread’s own work, and never sends it', async () => {
  const t = await setup();
  try {
    t.setStatus('other', 'active');
    await t.delegate('queued-request', 'What is the Walrus blocker?', 'other', { whenBusy: 'queue' });
    await vi.waitFor(async () => expect((await t.poll()).queued).toEqual(['other']));
    expect(await t.harness.behavior.callRpc('control', { sessionId, action: 'cancelWork' })).toEqual({ requested: true });
    expect(t.harness.inspection.sdk.callsTo('threads.stop')).toHaveLength(0);
    expect((await t.poll()).updates).toEqual([expect.objectContaining({ id: 'queued-request', final: true, text: expect.stringContaining('nothing reached') })]);
    t.setStatus('other', 'idle');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(t.requests).toHaveLength(0);
    await vi.waitFor(async () => expect((await t.poll()).queued).toBeUndefined());
  } finally { await t.harness.lifecycle.dispose(); }
});

it('stops a thread on cancel only when it is running the call’s own request', async () => {
  const t = await setup();
  try {
    await t.delegate('sent-request', 'Check the other thread', 'other');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await t.harness.behavior.callRpc('control', { sessionId, action: 'cancelWork' })).toEqual({ requested: true });
    expect(t.harness.inspection.sdk.callsTo('threads.stop')).toEqual([[{ threadId: 'other' }]]);
  } finally { await t.harness.lifecycle.dispose(); }
});

it('replaces a still-queued request with a newer one for the same thread, sending only the newer one', async () => {
  const t = await setup();
  try {
    t.setStatus('other', 'active');
    await t.delegate('first', 'What is the Walrus blocker?', 'other', { whenBusy: 'queue' });
    await vi.waitFor(async () => expect((await t.poll()).queued).toEqual(['other']));
    await t.delegate('second', 'Actually, just the release date', 'other', { whenBusy: 'queue' });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect((await t.poll()).queued).toEqual(['other']);
    t.setStatus('other', 'idle');
    await vi.waitFor(() => expect(t.requests).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(t.requests).toHaveLength(1);
    expect(JSON.stringify(t.requests[0]?.input)).toContain('just the release date');
    expect((await t.poll()).updates.filter(update => update.id === 'first')).toEqual([]);
  } finally { await t.harness.lifecycle.dispose(); }
});
