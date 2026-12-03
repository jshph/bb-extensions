import { selectedVoice, voiceNames, type Voice } from '../shared/voices';
import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../shared/contract';
import { supportsVoice } from '../shared/providers';
import { createSubscriptionCall } from './claude-transport';
import { createClaudeRunner, type ClaudeRunnerOptions } from './claude-runner';
import { nativeVoice } from './native';
import { observeNative } from './native-observer';
import { createSessionRegistry, currentJobs, newSession, type Session } from './sessions';
import { createVoiceMemory } from './voice-memory';
import { openDatabase } from './storage';
import { createTraceStore } from './trace-store';
import { failureReason, rateLimitedWarning, type Diagnostics } from '../shared/trace';
import { createBriefingCache } from './briefing/briefing-cache';
import { synthesizeBriefing } from './briefing/synthesize';

/** Poll reuses a pending-approval check for this long; interaction.pending events still set attention immediately. */
export const attentionFreshnessMs = 2000;

export function withHubContext(briefing: string | null, hubContext: string | undefined): string | null {
  if (!hubContext) return briefing;
  const combined = briefing ? `${briefing}\n\n${hubContext}` : hubContext;
  return combined.length <= 4000 ? combined : combined.slice(0, 4000);
}

export function createPlugin(connect?: (sdp: string, startupBriefing?: string | null, voice?: Voice, hubContext?: string) => Promise<string>, nativeConnect: typeof nativeVoice = nativeVoice, synthesize: typeof synthesizeBriefing = synthesizeBriefing, options: ClaudeRunnerOptions = {}) {
  return async function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({ diagnostics: { type: 'select', label: 'Diagnostics', description: 'Basic saves compact metadata. Detailed records private text, deltas and chunk timing for troubleshooting. Applies to new calls.', options: ['basic', 'detailed'], default: 'basic' }, voice: { type: 'select', label: 'Voice', description: 'Voice for new Codex and Claude calls. Default keeps Codex’s voice choice (normally Cove). End and start a new call after changing this setting.', options: ['default', ...voiceNames], default: 'default' }, cachedBriefing: { type: 'boolean', label: 'Cached briefing', description: 'Experimental: retain bounded completed voice text locally and supply a current prepared briefing when a new call starts. If unavailable, use retrieval for that call. Changes apply to new calls.', default: false }, codexCommand: { type: 'string', label: 'Codex executable', description: 'Official Codex CLI on the BB server, signed in with ChatGPT. Used for briefing synthesis and Claude’s voice transport. Native Codex voice uses its provider connection.', default: 'codex' } });
    const openCall = connect ?? (async (sdp: string, startupBriefing?: string | null, voice?: Voice, hubContext?: string) => createSubscriptionCall(sdp, (await settings.get()).codexCommand, startupBriefing, voice, hubContext));
    const db = openDatabase(bb);
    const memory = createVoiceMemory(db);
    const traces = createTraceStore(db);
    const sessions = createSessionRegistry(bb, traces, (threadId, sessionId) => nativeConnect(bb, threadId, { action: 'stop', sessionId }));
    const { trace, changed, end, get } = sessions;
    const claude = createClaudeRunner(bb, sessions, options);
    const briefings = createBriefingCache(bb, db, async (source, signal) => synthesize(source, (await settings.get()).codexCommand, signal), memory);
    settings.onChange(next => { if (!next.cachedBriefing) briefings.cancel(); });
    function workingThreads(session: Session): string[] {
      return [...new Set([...(session.nativeWorking ? [session.threadId] : []), ...currentJobs(session).map(job => job.threadId)])];
    }
    function refreshAttention(session: Session): Promise<void> | void {
      if (session.attentionRefresh) return session.attentionRefresh;
      if (Date.now() - session.attentionCheckedAt < attentionFreshnessMs) return;
      const refresh = Promise.all(workingThreads(session).map(threadId => bb.sdk.threads.interactions.list({ threadId }).catch(() => [])))
        .then(lists => { session.attention = lists.some(pending => pending.length > 0); session.attentionCheckedAt = Date.now(); })
        .finally(() => { if (session.attentionRefresh === refresh) session.attentionRefresh = null; });
      session.attentionRefresh = refresh;
      return refresh;
    }

    bb.rpc.register(rpcContract, {
      voiceHistory: async ({ threadId }) => {
        await bb.sdk.threads.get({ threadId });
        const clears = await bb.sdk.threads.events.list({ threadId, types: ['thread/context/cleared'], order: 'desc', limit: '1' });
        return { calls: memory.read(threadId, clears[0]?.createdAt ?? 0).slice(-3).map(row => ({ startedAt: row.started_at, turns: JSON.parse(row.turns) })) };
      },
      remember: async ({ sessionId, turns, version }) => {
        const session = get(sessionId);
        const saved = session.backgroundMode === 'cached' && (await settings.get()).cachedBriefing && !session.abort.signal.aborted ? memory.save(session, turns, version) : false;
        return { saved };
      },
      trace: ({ sessionId, entries }) => ({ saved: traces.write(sessionId, 'browser', entries) }),
      traceSessions: ({ threadId }) => traces.list(threadId) as { sessionId: string; threadId: string; adapter: string; startedAt: number; diagnostics: Diagnostics; bytes: number; dropped: number }[],
      traceRead: ({ sessionId, afterId }) => traces.read(sessionId, afterId),
      briefingStatus: ({ threadId }) => briefings.inspect(threadId),
      prepareBriefing: ({ threadId }) => briefings.request(threadId),
      forgetBriefing: ({ threadId }) => { for (const session of sessions.forThread(threadId)) session.backgroundMode = 'off'; briefings.forget(threadId); return { forgotten: true }; },
      available: async ({ threadId }) => { const thread = await bb.sdk.threads.get({ threadId }); return { available: supportsVoice(thread.providerId) }; },
      start: async ({ sessionId, threadId, sdp, hubContext, replacesSessionId }) => {
        const reservation = sessions.reserve(sessionId, threadId, replacesSessionId);
        let session: Session, voice: Voice | undefined, adapter: Session['adapter'];
        try {
          const thread = await bb.sdk.threads.get({ threadId });
          if (reservation.cancelled) throw new Error('Voice call ended while connecting.');
          const callConfig = await settings.get();
          voice = selectedVoice(callConfig.voice);
          adapter = thread.providerId === 'codex' ? 'native' : 'delegated';
          if (adapter === 'native' && replacesSessionId && sessions.forThread(threadId).some(other => other.id === replacesSessionId)) throw new Error('A native Codex call cannot overlap another call on the same thread. End the current call first.');
          session = newSession({ id: sessionId, threadId, adapter, backgroundMode: callConfig.cachedBriefing ? 'cached' : 'off', diagnostics: callConfig.diagnostics as Diagnostics, warn: rateLimitedWarning(() => bb.log.warn('Voice diagnostic records could not be saved')), nativeWorking: adapter === 'native' && thread.status === 'active' });
          sessions.add(reservation, session);
          const replaced = replacesSessionId ? [...sessions.all()].find(other => other.id === replacesSessionId) : undefined;
          if (replaced) replaced.successor = session;
        } catch (error) { sessions.release(reservation); throw error; }
        try { traces.start(sessionId, threadId, adapter, session.diagnostics); trace(session, 'session.start', { state: adapter }); trace(session, 'session.voice', { state: voice ?? 'default' }); trace(session, 'context.policy', { state: session.backgroundMode }); trace(session, 'diagnostics.policy', { state: session.diagnostics }); } catch { session.warn(); }
        try {
          const startup = session.backgroundMode === 'cached' ? await briefings.startupStatus(threadId) : undefined;
          const startupBriefing = startup?.text;
          if (startup) trace(session, 'context.startup', () => ({ state: startup.state, reason: 'attempt', ...(startup.generatedAt ? { ageMs: Math.max(0, Date.now() - startup.generatedAt) } : {}), characters: startupBriefing?.length ?? 0, ...(startupBriefing ? { fingerprint: createHash('sha256').update(startupBriefing).digest('hex'), ...(session.diagnostics === 'detailed' ? { text: startupBriefing } : {}) } : {}) }));
          let answer: string;
          const ended = () => { if (session.abort.signal.aborted) throw new Error('Voice call ended while connecting.'); };
          if (adapter === 'native') {
            ended();
            const latest = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '1' }); session.nativeCursor = latest[0]?.seq ?? 0;
            ended();
            let result: { sdp: string | null };
            try { result = await nativeConnect(bb, threadId, { action: 'start', sessionId, sdp, ...(voice ? { experimental_voice: voice } : {}), experimental_startupBriefing: withHubContext(startupBriefing ?? null, hubContext) }); }
            finally {
              // Stop already ran before this start reached the bridge, so stop the session it may have opened.
              // Skip if a newer call reuses this session ID; the bridge ignores stops for other session IDs.
              if (session.abort.signal.aborted && !sessions.claimed(sessionId)) await nativeConnect(bb, threadId, { action: 'stop', sessionId }).catch(() => {});
            }
            ended();
            if (!result.sdp) throw new Error('Native Codex did not return an SDP answer');
            answer = result.sdp;
            void observeNative(bb, session, sessions).catch(error => { if (!session.abort.signal.aborted) { session.ended = String(error); trace(session, 'session.failed', { reason: failureReason(error) }); changed(session); } });
          } else { ended(); answer = await (hubContext === undefined ? openCall(sdp, startupBriefing ?? null, voice) : openCall(sdp, startupBriefing ?? null, voice, hubContext)); }
          if (session.abort.signal.aborted) throw new Error('Voice call ended while connecting.');
          trace(session, 'session.connect', { state: 'negotiated' });
          return { sdp: answer, adapter, ...(session.backgroundMode === 'cached' ? { continuity: true } : {}), diagnostics: session.diagnostics, ...(session.backgroundMode === 'cached' ? { briefing: startupBriefing ? 'ready' as const : 'lookup' as const } : {}) };
        } catch (error) { trace(session, 'session.failed', { reason: failureReason(error) }); await end(sessionId, session); throw error; }
      },
      stop: async ({ sessionId, turns, version }) => {
        const session = [...sessions.all()].find(call => call.id === sessionId);
        try {
          if (session && turns && version && session.backgroundMode === 'cached' && (await settings.get()).cachedBriefing && !session.abort.signal.aborted) memory.save(session, turns, version);
        } catch { bb.log.warn('Voice continuity could not be saved'); }
        const stopped = sessions.cancel(sessionId) || await end(sessionId);
        if (session && session.backgroundMode === 'cached' && (await settings.get()).cachedBriefing) void briefings.request(session.threadId).catch(() => bb.log.warn('Voice continuity preparation failed'));
        return { stopped };
      },
      control: async ({ sessionId }) => {
        const session = get(sessionId);
        const jobs = session.adapter === 'native' ? [] : currentJobs(session).filter(job => !job.finished);
        const unsent = jobs.filter(job => !job.submitted);
        for (const job of unsent) { job.abort.abort(); sessions.emit(session, job.id, 'Cancelled before it was sent; nothing reached that thread.', true); }
        const targets = session.adapter === 'native' ? [session.threadId] : jobs.filter(job => job.submitted).map(job => job.threadId);
        if (!targets.length) { if (unsent.length) changed(session); return { requested: unsent.length > 0 }; }
        await Promise.all([...new Set(targets)].map(threadId => bb.sdk.threads.stop({ threadId })));
        sessions.wake(session); changed(session);
        return { requested: true };
      },
      // Retired mid-call background delivery. Kept for existing callers; cached context is startup-only.
      context: async ({ sessionId }) => {
        get(sessionId);
        return { text: null };
      },
      poll: async ({ sessionId, afterSeq }) => {
        const session = get(sessionId);
        if (session.adapter === 'native') await nativeConnect(bb, session.threadId, { action: 'keepAlive', sessionId });
        if (workingThreads(session).length) await refreshAttention(session);
        if (afterSeq !== undefined && session.updates.length && afterSeq < session.updates[0]!.seq - 1) throw new Error('Voice updates expired before delivery. Restart voice and check the complete backing answer in BB.');
        const queued = [...session.lanes.values()].filter(lane => lane.queuedFor !== null).map(lane => lane.threadId);
        session.sentSeq = Math.max(session.sentSeq, session.sequence);
        return { updates: session.updates.filter(update => update.seq > (afterSeq ?? 0) && !session.superseded.has(update.id)), state: session.attention ? 'attention' as const : workingThreads(session).length ? 'working' as const : 'ready' as const, backgroundContext: null, ended: session.ended, ...(queued.length ? { queued } : {}) };
      },
      delegate: ({ sessionId, id, threadId, hubContext, whenBusy, text, turns }) => {
        const session = get(sessionId);
        if (session.adapter === 'native') throw new Error('Native Codex owns its delegations; the plugin must not execute them twice.');
        return claude.delegate(session, id, text, turns, threadId ?? session.threadId, { ...(hubContext ? { hubContext } : {}), ...(whenBusy ? { whenBusy } : {}) });
      },
    });

    bb.events.on('experimental_thread.events', ({ thread }) => { for (const session of sessions.involving(thread.id)) sessions.wake(session); });
    const wake = ({ thread }: { thread: { id: string } }) => { for (const session of sessions.involving(thread.id)) { sessions.wake(session); changed(session); } };
    bb.events.on('thread.idle', async event => { wake(event); if ((await settings.get()).cachedBriefing && briefings.watched(event.thread.id)) await briefings.request(event.thread.id); });
    bb.events.on('thread.active', event => briefings.invalidate(event.thread.id)); bb.events.on('thread.failed', wake);
    bb.events.on('interaction.pending', event => { for (const session of sessions.involving(event.thread.id)) { session.attention = true; changed(session); } });
    const warnCleanup = rateLimitedWarning(() => bb.log.warn('Voice trace retention cleanup failed'));
    const timer = setInterval(() => { try { traces.prune(); briefings.prune(); memory.prune(); } catch { warnCleanup(); } for (const session of sessions.all()) if (Date.now() - session.touched > 60000) void end(session.id); }, 10000);
    timer.unref?.();
    bb.onDispose(async () => { clearInterval(timer); sessions.close(); await briefings.dispose(); await Promise.all(sessions.ids().map(id => end(id))); });
    const terminal = async ({ thread }: { thread: { id: string } }) => {
      briefings.forget(thread.id);
      for (const session of sessions.involving(thread.id)) if (session.threadId !== thread.id) { const job = session.lanes.get(thread.id)?.job; if (job && !job.finished) { sessions.emit(session, job.id, 'That thread was archived or deleted, so this request was dropped.', true); job.abort.abort(); } session.lanes.delete(thread.id); }
      await Promise.all(sessions.forThread(thread.id).map(session => end(session.id)));
    };
    bb.events.on('thread.archived', terminal); bb.events.on('thread.deleted', terminal);
  };
}

export default createPlugin();
