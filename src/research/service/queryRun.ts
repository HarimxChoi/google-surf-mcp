import { createHash } from 'node:crypto';
import type { LocalSearchHit } from '../contracts.js';
import { ResearchQueryInterrupted } from '../queryControl.js';
import { cleanText } from './common.js';
import { fuseRankedGroups, preserveBoundedCandidates } from './ranking.js';
import type { ResearchQueryState, ResearchSearchBatchResult, RetrievalLane } from './types.js';

const now = (): string => new Date().toISOString();

// The searches of this process by request ID, for query status and cancellation.
export class QueryStates {
  private readonly states = new Map<string, ResearchQueryState>();
  private readonly controllers = new Map<string, AbortController>();

  get running(): number { return this.controllers.size; }

  get(requestId: string): ResearchQueryState | undefined { return this.states.get(requestId); }

  set(state: ResearchQueryState): void {
    this.states.set(state.request_id, state);
    if (this.states.size <= 100) return;
    for (const [requestId, candidate] of this.states) {
      if (candidate.status === 'running' || candidate.status === 'cancel_requested') continue;
      this.states.delete(requestId);
      if (this.states.size <= 100) break;
    }
  }

  status(requestId: string): ResearchQueryState {
    const state = this.states.get(cleanText(requestId, 'request_id', 200));
    if (!state) throw new Error('query request_id not found; provide the caller-supplied request_id');
    return { ...state, project_ids: [...state.project_ids], completed_lanes: [...state.completed_lanes], degraded_lanes: [...state.degraded_lanes] };
  }

  cancel(requestId: string, reason?: string): ResearchQueryState {
    const id = cleanText(requestId, 'request_id', 200), state = this.status(id);
    if (state.status !== 'running' && state.status !== 'cancel_requested') return state;
    this.states.set(id, { ...state, status: 'cancel_requested', updated_at: now(), cancel_reason: reason?.trim().slice(0, 500) || 'caller_requested' });
    this.controllers.get(id)?.abort();
    return this.status(id);
  }

  attach(requestId: string, controller: AbortController): void { this.controllers.set(requestId, controller); }

  detach(requestId: string, controller: AbortController): void {
    if (this.controllers.get(requestId) === controller) this.controllers.delete(requestId);
  }
}

export interface QueryRunInput {
  id: string;
  query: string;
  queries: string[];
  projectIds: string[];
  lanes: Set<RetrievalLane>;
  // The lanes that run for every wording; the graph follows once for all.
  baseLanes: RetrievalLane[];
  limit: number;
  candidateLimit: number;
  degraded: Set<RetrievalLane>;
  started: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}

// One search from start to answer: its reported state, cancellation and deadline, and what it has found so far,
// so that a search that is cut off still returns something.
export class QueryRun {
  readonly degraded: Set<RetrievalLane>;
  readonly counts = { exact: 0, bm25: 0, vector: 0, graph: 0, fused: 0 };
  partial: LocalSearchHit[] = [];
  graphProjects = 0;
  reranker: 'rrf_only' | 'local_vector' = 'rrf_only';
  private readonly controller = new AbortController();
  private readonly deadline?: ReturnType<typeof setTimeout>;
  private readonly laneRows: Array<Map<RetrievalLane, LocalSearchHit[]>>;
  private readonly finishedLanes: Array<Set<RetrievalLane>>;
  private embeddingPending = false;
  private embeddingFinishedAt: number;
  private retrievalFinishedAt?: number;

  constructor(private readonly states: QueryStates, private readonly input: QueryRunInput) {
    const { id, signal, deadlineMs } = input, active = states.get(id)?.status;
    if (active === 'running' || active === 'cancel_requested') throw new Error(`query request_id already active: ${id}`);
    this.degraded = input.degraded;
    this.laneRows = input.queries.map(() => new Map());
    this.finishedLanes = input.queries.map(() => new Set());
    this.embeddingFinishedAt = input.started;
    signal?.addEventListener('abort', this.cancelFromCaller, { once: true });
    if (signal?.aborted) this.controller.abort();
    if (deadlineMs !== undefined) {
      this.deadline = setTimeout(() => this.requestCancel('response_deadline'), deadlineMs);
      this.deadline.unref();
    }
    states.attach(id, this.controller);
    const startedAt = now();
    states.set({
      request_id: id,
      project_ids: input.projectIds,
      query_hash: createHash('sha256').update(input.query).digest('hex'),
      status: 'running',
      phase: 'retrieval',
      completed_lanes: [],
      degraded_lanes: [],
      started_at: startedAt,
      updated_at: startedAt,
      ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
    });
  }

  get signal(): AbortSignal { return this.controller.signal; }

  private get state(): ResearchQueryState { return this.states.get(this.input.id)!; }

  private get degradedLanes(): RetrievalLane[] { return [...this.degraded].sort(); }

  private readonly cancelFromCaller = (): void => this.requestCancel('caller_cancelled');

  private requestCancel(reason: string): void {
    const state = this.states.get(this.input.id);
    if (state?.status === 'running') this.states.set({ ...state, status: 'cancel_requested', cancel_reason: reason, updated_at: now() });
    this.controller.abort();
  }

  update(change: Partial<ResearchQueryState>): void {
    this.states.set({ ...this.state, degraded_lanes: this.degradedLanes, updated_at: now(), ...change });
  }

  embeddingStarted(): void { this.embeddingPending = true; }

  embeddingFinished(): void {
    if (this.signal.aborted) return;
    this.embeddingFinishedAt = performance.now();
    this.embeddingPending = false;
  }

  retrievalFinished(): void { this.retrievalFinishedAt = performance.now(); }

  // Keeps the rows a lane found for one wording, and what the answer would be if the search stopped now.
  publishLane(index: number, lane: RetrievalLane, rows: LocalSearchHit[], complete: boolean, degraded: boolean): void {
    const { baseLanes, limit, candidateLimit } = this.input;
    if (this.signal.aborted || this.states.get(this.input.id)?.status !== 'running') return;
    this.laneRows[index].set(lane, rows);
    if (complete) this.finishedLanes[index].add(lane);
    if (degraded) this.degraded.add(lane);
    for (const family of baseLanes) {
      this.counts[family] = this.laneRows.reduce((sum, group) => sum + (group.get(family)?.length ?? 0), 0);
    }
    const groups = this.laneRows.flatMap((group) => baseLanes.map((family) => group.get(family) ?? []));
    const expanded = fuseRankedGroups(groups, candidateLimit);
    this.partial = preserveBoundedCandidates(
      fuseRankedGroups(groups.map((rows) => rows.slice(0, limit)), limit), expanded, candidateLimit,
    ).slice(0, limit);
    this.counts.fused = expanded.length;
    this.update({
      completed_lanes: baseLanes.filter((family) => !this.degraded.has(family)
        && this.finishedLanes.every((group) => group.has(family))),
    });
  }

  // Parts of the elapsed time that do not overlap; retrieval can run while the question is being embedded.
  private timings(stopped: number): ResearchSearchBatchResult['timings'] {
    const { started } = this.input, retrievalEnd = this.retrievalFinishedAt ?? stopped;
    const embeddingEnd = Math.min(this.embeddingPending ? retrievalEnd : this.embeddingFinishedAt, retrievalEnd);
    return { embedding_ms: embeddingEnd - started, retrieval_ms: retrievalEnd - embeddingEnd, rerank_ms: stopped - retrievalEnd };
  }

  finish(results: LocalSearchHit[], preRerank?: LocalSearchHit[]): ResearchSearchBatchResult {
    const completed = this.state.completed_lanes, result = {
      request_id: this.input.id,
      queries: this.input.queries,
      results,
      reranker: this.reranker,
      ...(preRerank ? { pre_rerank_results: preRerank } : {}),
      partial: this.degraded.size > 0,
      completed_lanes: completed,
      graph_project_count: this.graphProjects,
      degraded_lanes: this.degradedLanes,
      timings: this.timings(performance.now()),
      candidate_counts: this.counts,
    };
    this.update({ status: this.degraded.size > 0 ? 'partial' : 'completed', phase: 'complete' });
    return result;
  }

  // After an error: a search that was cancelled or ran out of time answers with what it has.
  stop(error: unknown): ResearchSearchBatchResult {
    const state = this.state, cancelled = this.signal.aborted;
    if (cancelled) for (const lane of this.input.lanes) if (!state.completed_lanes.includes(lane)) this.degraded.add(lane);
    if (cancelled && (this.partial.length || state.completed_lanes.length)) {
      this.update({ status: 'partial', phase: 'complete' });
      return {
        request_id: this.input.id,
        queries: this.input.queries,
        results: this.partial,
        reranker: this.reranker === 'local_vector' ? 'not_completed' : 'rrf_only',
        partial: true,
        completed_lanes: [...state.completed_lanes],
        incomplete_reason: state.cancel_reason ?? 'caller_cancelled',
        graph_project_count: this.graphProjects,
        degraded_lanes: this.degradedLanes,
        timings: this.timings(performance.now()),
        candidate_counts: { ...this.counts },
      };
    }
    this.update({
      status: cancelled ? 'cancelled' : 'failed',
      ...(cancelled ? {} : { error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }),
    });
    if (cancelled) throw new ResearchQueryInterrupted(state.cancel_reason ?? 'caller_cancelled', this.input.id, state.phase);
    throw error;
  }

  close(): void {
    this.controller.abort();
    this.input.signal?.removeEventListener('abort', this.cancelFromCaller);
    if (this.deadline) clearTimeout(this.deadline);
    this.states.detach(this.input.id, this.controller);
  }
}
