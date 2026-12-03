import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import type { SpokenTurn } from '../shared/conversation';
import { failureReason } from '../shared/trace';
import { DelegationReply } from './delegation';
import { laneFor, type Job, type Lane, type Session, type SessionReporter } from './sessions';
import { WakeSignal } from './signals';

export type ClaudeRunnerOptions = { acceptanceTimeoutMs?: number; busyPollMs?: number };

/** What a request does when its thread is already working on something else. */
export type DelegateOptions = { hubContext?: string; whenBusy?: 'refuse' | 'queue' };

/** How long a queued request waits for a busy thread before it gives up. */
export const queueTimeoutMs = 10 * 60_000;

/** How long a correction waits for the backing thread to accept or reject the voice request it follows. */
export const acceptanceTimeoutMs = 30_000;

function newJob(id: string, threadId: string): Job {
  let decide!: () => void;
  const decided = new Promise<void>(resolve => { decide = resolve; });
  return { id, threadId, abort: new AbortController(), signal: new WakeSignal(), reply: new DelegationReply('pending'), finished: false, emitted: false, submitted: false, decided, decide };
}

/** Resolves with the outcome of waiting for `job` to be accepted, rejected or finished. */
function settled(job: Job, signal: AbortSignal, timeoutMs: number): Promise<'decided' | 'timeout' | 'aborted'> {
  if (signal.aborted) return Promise.resolve('aborted');
  return new Promise(resolve => {
    const finish = (outcome: 'decided' | 'timeout' | 'aborted') => { clearTimeout(timer); signal.removeEventListener('abort', aborted); resolve(outcome); };
    const aborted = () => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    signal.addEventListener('abort', aborted, { once: true });
    void job.decided.then(() => finish('decided'));
  });
}

/**
 * Sends spoken requests from a Claude voice call to a BB backing thread and streams the reply
 * back into the session. It starts or steers only voice-owned work in that thread. Requests name
 * their thread; each thread keeps its own job and context, so work in one never supersedes another's.
 * Codex threads are not routed here: they keep their own native voice call.
 *
 * A newer request replaces a previous one that has not been sent yet (still queued behind a busy thread).
 * A correction that arrives after the previous voice request was sent but before it is accepted waits, within a bound,
 * for that request's outcome. It then steers the accepted voice turn while it is still running,
 * or starts a new turn once the thread is idle. Steering is conditional on observed state: BB's
 * public send API cannot target a specific turn, so if the voice turn ends and unrelated work
 * starts between the status check and the send, the steer can reach that unrelated turn.
 */
export function createClaudeRunner(bb: Pick<BbPluginApi, 'sdk'>, report: SessionReporter, options: ClaudeRunnerOptions = {}) {
  const { trace, emit, changed, inheritor } = report;
  const waitMs = options.acceptanceTimeoutMs ?? acceptanceTimeoutMs;
  const busyPollMs = options.busyPollMs ?? 2000;
  async function run(session: Session, lane: Lane, job: Job, text: string, turns: SpokenTurn[], previous: Job | null, delegateOptions: DelegateOptions): Promise<void> {
    const marker = `[voice-request:${randomUUID()}]`;
    job.reply = new DelegationReply(marker);
    const signal = job.abort.signal;
    if (previous && !previous.finished && !previous.submitted) {
      inheritor(session).superseded.add(previous.id); previous.abort.abort();
      trace(session, 'backing.queued', { id: job.id, reason: 'replaces-unsent' });
    } else if (previous && !previous.finished && !previous.reply.accepted && !previous.reply.done) {
      const outcome = await settled(previous, signal, waitMs);
      if (outcome === 'aborted') return;
      if (outcome === 'timeout') throw new Error(`The backing thread did not confirm the previous voice request within ${Math.round(waitMs / 1000)} seconds, so this correction was not sent. Work already in BB keeps running.`);
    }
    let latest = await bb.sdk.threads.events.list({ threadId: lane.threadId, order: 'desc', limit: '1', signal });
    let thread = await bb.sdk.threads.get({ threadId: lane.threadId, signal });
    if (signal.aborted) return;
    if (thread.providerId === 'codex') throw new Error('Codex threads use their own native voice call. Switch the call to that thread instead.');
    let active = thread.status !== 'idle' && thread.status !== 'error';
    const ownsActiveTurn = !!previous && !previous.finished && previous.reply.accepted && !previous.reply.done;
    if (active && !ownsActiveTurn) {
      if (delegateOptions.whenBusy !== 'queue') throw new Error('The backing thread is already working on another task. Wait or cancel it in BB.');
      const giveUp = Date.now() + queueTimeoutMs;
      lane.queuedFor = job.id; changed(session); trace(session, 'backing.queued', { id: job.id });
      try {
        while (active) {
          if (Date.now() > giveUp) throw new Error('The thread stayed busy for ten minutes, so this request was not sent. Ask again when it is free.');
          await job.signal.wait(signal, busyPollMs);
          if (signal.aborted) return;
          thread = await bb.sdk.threads.get({ threadId: lane.threadId, signal });
          active = thread.status !== 'idle' && thread.status !== 'error';
        }
      } finally { if (lane.queuedFor === job.id) lane.queuedFor = null; changed(session); }
      latest = await bb.sdk.threads.events.list({ threadId: lane.threadId, order: 'desc', limit: '1', signal });
    }
    let cursor = latest[0]?.seq ?? 0;
    const prepared = lane.context.prepare(marker, text, turns, delegateOptions.hubContext);
    trace(session, 'backing.submit', () => ({ id: job.id, ...(session.diagnostics === 'detailed' ? { text } : {}), state: active ? 'steer' : 'start', ...(lane.threadId !== session.threadId ? { reason: 'other-thread' } : {}) }));
    job.submitted = true;
    const sent = await bb.sdk.threads.send({ threadId: lane.threadId, mode: active ? 'steer' : 'start', input: prepared.input });
    if (sent.delivery !== 'sent') throw new Error('The backing thread did not accept this request immediately.');
    if (previous && !previous.abort.signal.aborted) { inheritor(session).superseded.add(previous.id); previous.abort.abort(); }
    let committed = false;
    const deadline = Date.now() + 10 * 60_000;
    const streamed = new Map<string, string>();
    while (!signal.aborted && Date.now() < deadline) {
      const rows = await bb.sdk.threads.events.list({ threadId: lane.threadId, afterSeq: String(cursor), order: 'asc', limit: '100', signal });
      for (const row of rows) {
        cursor = Math.max(cursor, row.seq); job.reply.consume(row);
        if (job.reply.accepted || job.reply.done) job.decide();
        if (job.reply.accepted && !committed) { prepared.accept(); committed = true; trace(session, 'backing.accepted', { id: job.id }); }
        if (!job.reply.accepted || row.scope.kind !== 'turn' || row.scope.turnId !== job.reply.turnId || lane.job !== job) continue;
        if (row.type === 'item/agentMessage/delta' && !row.data.parentToolCallId) {
          streamed.set(row.data.itemId, (streamed.get(row.data.itemId) ?? '') + row.data.delta);
          emit(session, job.id, row.data.delta);
        }
        if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
          const before = streamed.get(row.data.item.id) ?? '';
          const full = row.data.item.text;
          if (full.startsWith(before)) { if (full.length > before.length) emit(session, job.id, full.slice(before.length)); }
          else emit(session, job.id, 'Correction to the preceding backing-agent text: ' + full);
          streamed.set(row.data.item.id, full);
        }
      }
      if (job.reply.done) {
        if (lane.job === job) {
          const error = job.reply.error ?? (!job.reply.text.trim() && !streamed.size ? 'The backing agent finished without a final answer.' : null);
          emit(session, job.id, error ?? '', true);
        }
        return;
      }
      if (rows.length < 100) await job.signal.wait(signal);
    }
    if (!signal.aborted) throw new Error('The backing agent is still working after ten minutes. Check the BB thread for its result.');
  }
  function delegate(session: Session, id: string, text: string, turns: SpokenTurn[], threadId = session.threadId, delegateOptions: DelegateOptions = {}): { accepted: boolean } {
    if (session.seen.has(id)) return { accepted: true };
    if (session.seen.size >= 100) throw new Error('Start a fresh voice call to continue.');
    session.seen.add(id);
    const lane = laneFor(session, threadId);
    const previous = lane.job;
    const job = newJob(id, threadId);
    lane.job = job; session.running.add(job); changed(session);
    void run(session, lane, job, text, turns, previous, delegateOptions).catch(error => {
      if (!job.abort.signal.aborted) {
        trace(session, 'backing.failed', { id: job.id, reason: failureReason(error) });
        emit(session, id, 'The request could not be completed: ' + (error instanceof Error ? error.message : String(error)), true);
        if (lane.job === job && previous && !previous.finished && !previous.abort.signal.aborted) lane.job = previous;
      }
    }).finally(() => {
      const current = inheritor(session);
      job.finished = true; job.decide(); current.running.delete(job);
      if (lane.job === job) lane.job = null;
      current.attention = false; changed(current);
    });
    return { accepted: true };
  }
  return { delegate };
}
