import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { DelegationContext, DelegationReply } from './delegation';
import { WakeSignal } from './signals';
import type { createTraceStore } from './trace-store';
import { acceptsTrace, selectTrace, type Diagnostics, type TraceData } from '../shared/trace';

export type BackgroundMode = 'off' | 'cached';

export type Update = { seq: number; id: string; text: string; channel: 'speakable' | 'developer'; final: boolean };
/** One delegated request. `decided` resolves once the backing thread accepts or rejects it, or its run ends. */
export interface Job { id: string; threadId: string; abort: AbortController; signal: WakeSignal; reply: DelegationReply; finished: boolean; emitted: boolean; submitted: boolean; decided: Promise<void>; decide(): void; }
/** Delegated work aimed at one BB thread: its current voice job and what that thread has already been told. */
export interface Lane { threadId: string; job: Job | null; context: DelegationContext; queuedFor: string | null; }
export interface Session {
  id: string; threadId: string; adapter: 'native' | 'delegated'; abort: AbortController; touched: number; startedAt: number; backgroundMode: BackgroundMode; diagnostics: Diagnostics; warn(): void;
  updates: Update[]; sequence: number; superseded: Set<string>; seen: Set<string>; lanes: Map<string, Lane>; running: Set<Job>; attention: boolean; attentionCheckedAt: number; attentionRefresh: Promise<void> | null;
  ended: string | null;
  nativeSignal: WakeSignal; nativeCursor: number; nativeWorking: boolean; notifying: boolean;
  /** The call that replaced this one; when this call ends while it is live, it inherits this call's voice work. */
  successor: Session | null;
  /** Highest update sequence a poll has returned to the browser. */
  sentSeq: number;
}

/** A call slot claimed synchronously when start begins, before any await, and held until the session registers. */
export interface Reservation { readonly sessionId: string; readonly threadId: string; cancelled: boolean; }

export type SessionInit = Pick<Session, 'id' | 'threadId' | 'adapter' | 'backgroundMode' | 'diagnostics' | 'warn' | 'nativeWorking'>;

export function newSession(init: SessionInit): Session {
  return { id: init.id, threadId: init.threadId, adapter: init.adapter, abort: new AbortController(), touched: Date.now(), startedAt: Date.now(), backgroundMode: init.backgroundMode, diagnostics: init.diagnostics, warn: init.warn, updates: [], sequence: 0, superseded: new Set(), seen: new Set(), lanes: new Map(), running: new Set(), attention: false, attentionCheckedAt: -Infinity, attentionRefresh: null, ended: null, nativeSignal: new WakeSignal(), nativeCursor: 0, nativeWorking: init.nativeWorking, notifying: false, successor: null, sentSeq: 0 };
}

/** The lane for `threadId`, created on first use. A session's own thread is just its default lane. */
export function laneFor(session: Session, threadId: string): Lane {
  let lane = session.lanes.get(threadId);
  if (!lane) { lane = { threadId, job: null, context: new DelegationContext(), queuedFor: null }; session.lanes.set(threadId, lane); }
  return lane;
}

/** Current voice jobs across all of the session's lanes. */
export function currentJobs(session: Session): Job[] {
  return [...session.lanes.values()].flatMap(lane => lane.job ? [lane.job] : []);
}

/** Session state changes that the Claude runner and native observer report back to the registry. */
export type SessionReporter = Pick<SessionRegistry, 'trace' | 'changed' | 'emit' | 'inheritor'>;
export type SessionRegistry = ReturnType<typeof createSessionRegistry>;

/**
 * Owns open voice sessions: lookup, server-side diagnostics, update delivery and ending.
 * Ending a session stops voice only; it never cancels the backing thread's work.
 */
export function createSessionRegistry(bb: Pick<BbPluginApi, 'realtime'>, traces: Pick<ReturnType<typeof createTraceStore>, 'write'>, stopNative: (threadId: string, sessionId: string) => Promise<unknown>) {
  const sessions = new Map<string, Session>();
  const reservations = new Map<string, Reservation>();
  let closed = false, traceSequence = 0;
  function trace(session: Session, name: string, data: TraceData | (() => TraceData) = {}): void {
    if (!acceptsTrace(name, session.diagnostics)) return;
    const selected = selectTrace(name, typeof data === 'function' ? data() : data, session.diagnostics);
    if (!selected) return;
    try { traces.write(session.id, 'server', [{ seq: ++traceSequence, at: Date.now(), elapsedMs: Math.max(0, Date.now() - session.startedAt), name, data: selected }]); }
    catch { session.warn(); }
  }
  /** The live session that now owns `session`'s voice work: itself, or the call that inherited it when it ended. */
  function inheritor(session: Session): Session {
    let current = session;
    while (current.abort.signal.aborted && current.successor) current = current.successor;
    return current;
  }
  function changed(target: Session): void {
    const session = inheritor(target);
    if (session.abort.signal.aborted || session.notifying) return;
    session.notifying = true;
    queueMicrotask(() => { session.notifying = false; if (!session.abort.signal.aborted) bb.realtime.publish('voice-changed', { sessionId: session.id }); });
  }
  function emit(target: Session, id: string, text: string, final = false, channel: Update['channel'] = 'speakable'): void {
    const session = inheritor(target);
    if (session.abort.signal.aborted) return;
    const owner = currentJobs(session).find(job => job.id === id);
    const first = !!owner && !owner.emitted && !!text;
    if (owner && text) owner.emitted = true;
    if (session.diagnostics === 'detailed' || first || final) trace(session, session.diagnostics === 'detailed' ? 'backing.update' : 'backing.milestone', () => ({ id, ...(session.diagnostics === 'detailed' ? { text: text.slice(0, 32000), truncated: text.length > 32000 } : {}), characters: text.length, final, channel, updateSeq: session.sequence + 1, state: final ? 'completed' : 'first-result' }));
    session.updates.push({ seq: ++session.sequence, id, text, final, channel });
    while (session.updates.length > 512 || session.updates.reduce((sum, update) => sum + update.text.length, 0) > 128000) session.updates.shift();
    changed(session);
  }
  /** Wakes every observer of the session's thread, including superseded requests still awaiting acceptance. */
  function wake(session: Session): void {
    for (const job of session.running) job.signal.notify();
    session.nativeSignal.notify();
  }
  /**
   * Moves a replaced call's voice work to the call that replaced it: running jobs and their lanes keep going, and
   * updates the browser never polled from the old call are delivered on the new one. A thread the new call has already
   * sent its own request to keeps the new request; the old one is cancelled.
   */
  function inherit(from: Session, heir: Session): void {
    for (const [threadId, lane] of from.lanes) {
      const existing = heir.lanes.get(threadId);
      if (existing && (existing.job || !lane.job)) { if (lane.job && existing.job) lane.job.abort.abort(); continue; }
      heir.lanes.set(threadId, lane);
    }
    for (const job of from.running) if (!job.abort.signal.aborted) heir.running.add(job);
    for (const id of from.superseded) heir.superseded.add(id);
    for (const update of from.updates) if (update.seq > from.sentSeq && !from.superseded.has(update.id)) emit(heir, update.id, update.text, update.final, update.channel);
    from.lanes.clear(); from.running.clear();
    if (heir.running.size) changed(heir);
  }
  /** Ends a registered session. With `expected`, ends it only if that exact session is still registered. */
  async function end(id: string, expected?: Session): Promise<boolean> {
    const session = sessions.get(id);
    if (!session || (expected && session !== expected)) return false;
    sessions.delete(id);
    const heir = session.successor && sessions.get(session.successor.id) === session.successor && session.adapter === 'delegated' && session.successor.adapter === 'delegated' ? session.successor : null;
    trace(session, 'session.stop', heir ? { state: 'inherited', id: heir.id } : {});
    if (heir) inherit(session, heir);
    else session.successor = null;
    session.abort.abort();
    if (!heir) for (const job of [...currentJobs(session), ...session.running]) job.abort.abort();
    if (session.adapter === 'native') await stopNative(session.threadId, id).catch(() => {});
    return true;
  }
  function get(id: string): Session {
    const session = sessions.get(id);
    if (!session) throw new Error('Voice session ended. Start voice again.');
    session.touched = Date.now(); return session;
  }
  return {
    trace, changed, emit, end, get, wake, inheritor,
    /**
     * Claims the session ID, the thread and one of four call slots. Must run before the first await in start.
     * `replaces` lets a fresh call overlap the named call on the same thread while the caller hands over and then stops it.
     */
    reserve(sessionId: string, threadId: string, replaces?: string): Reservation {
      if (closed) throw new Error('Tandem is shutting down. Start voice again.');
      const claimed = [...sessions.values(), ...reservations.values()].map(entry => 'id' in entry ? { sessionId: entry.id, threadId: entry.threadId } : entry);
      if (claimed.some(entry => entry.sessionId === sessionId || (entry.threadId === threadId && entry.sessionId !== replaces))) throw new Error('This thread already has a Tandem call. End it first.');
      if (claimed.length >= 4) throw new Error('Four Tandem calls are already open. End a call first.');
      const reservation: Reservation = { sessionId, threadId, cancelled: false };
      reservations.set(sessionId, reservation);
      return reservation;
    },
    /** Releases an unfulfilled reservation. A stale reservation never releases a newer claim. */
    release(reservation: Reservation): void {
      if (reservations.get(reservation.sessionId) === reservation) reservations.delete(reservation.sessionId);
    },
    /** Cancels a pending start for this session ID. Its start fails once its current await returns. */
    cancel(sessionId: string): boolean {
      const reservation = reservations.get(sessionId);
      if (!reservation) return false;
      reservation.cancelled = true; reservations.delete(sessionId);
      return true;
    },
    /** Whether a registered session or a pending start currently claims this session ID. */
    claimed(sessionId: string): boolean { return sessions.has(sessionId) || reservations.has(sessionId); },
    /** Converts a reservation into a registered session, unless it was cancelled meanwhile. */
    add(reservation: Reservation, session: Session): void {
      if (reservation.cancelled || reservations.get(reservation.sessionId) !== reservation) throw new Error('Voice call ended while connecting.');
      reservations.delete(reservation.sessionId);
      sessions.set(session.id, session);
    },
    /** Stops accepting calls and cancels pending starts; callers then end the registered sessions. */
    close(): void {
      closed = true;
      for (const reservation of reservations.values()) reservation.cancelled = true;
      reservations.clear();
    },
    all(): IterableIterator<Session> { return sessions.values(); },
    ids(): string[] { return [...sessions.keys()]; },
    forThread(threadId: string): Session[] { return [...sessions.values()].filter(session => session.threadId === threadId); },
    /** Sessions whose own thread is `threadId` or that have voice work running in it. */
    involving(threadId: string): Session[] { return [...sessions.values()].filter(session => session.threadId === threadId || !!session.lanes.get(threadId)?.job); },
  };
}
