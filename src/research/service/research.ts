import { createHash, randomUUID } from 'node:crypto';
import type {
  ArtifactReference, DecisionRecord, ExperimentRunRecord, ExperimentStatus, IntentRevisionRecord, MemorySessionRecord, PlanRevisionRecord
} from '../contracts.js';
import { cleanProjectId, cleanText, cleanTime } from './common.js';
import { ServiceKnowledge } from './knowledge.js';

interface DecisionInput {
  project_id: string;
  title: string;
  summary: string;
  body?: string;
  plan_revision_id?: string;
  experiment_id?: string;
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  missing_fields?: string[];
  idempotency_key?: string;
}

interface PlanInput {
  project_id: string;
  title: string;
  body: string;
  change_reason?: string;
  based_on_experiment_id?: string;
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  missing_fields?: string[];
  idempotency_key?: string;
}

interface ExperimentStartInput {
  project_id: string;
  name: string;
  hypothesis: string;
  body?: string;
  plan_revision_id?: string;
  artifacts?: string[];
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  missing_fields?: string[];
  idempotency_key?: string;
}

interface ExperimentFinishInput {
  project_id: string;
  experiment_id: string;
  status: Exclude<ExperimentStatus, 'running'>;
  summary: string;
  metrics?: Record<string, string | number | boolean | null>;
  artifacts?: string[];
  body?: string;
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  missing_fields?: string[];
  idempotency_key?: string;
}

function hostMemoryHandle(projectId: string, sessionId: string): string {
  const value = createHash('sha256').update(`${projectId}\0${sessionId}`).digest('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}`;
}

function artifactReferences(values: string[] = []): ArtifactReference[] {
  return values.map((value) => ({
    artifact_id: createHash('sha256').update(value).digest('hex'),
    path: value,
    verification: 'declared',
  }));
}

// Plans, experiments, decisions and memory sessions.
export abstract class ServiceResearch extends ServiceKnowledge {
  async createPlan(input: PlanInput, revise: boolean): Promise<PlanRevisionRecord> {
    const projectId = cleanProjectId(input.project_id);
    return await this.locked(projectId, async () => {
      const project = await this.ensureProject(projectId);
      const plans = await this.store.listPlans(projectId);
      if (revise && plans.length === 0) throw new Error('plan_revise requires an existing plan');
      if (!revise && plans.length > 0) throw new Error('plan_create requires a project without a plan');
      if (input.based_on_experiment_id) {
        const experiment = await this.store.getExperiment(input.based_on_experiment_id);
        if (!experiment || experiment.project_id !== projectId) {
          throw new Error('based_on_experiment_id must belong to the project');
        }
      }
      const revision = plans.length + 1;
      const plan: PlanRevisionRecord = {
        plan_revision_id: `${projectId}-v${revision}`,
        project_id: projectId,
        revision,
        title: cleanText(input.title, 'title', 200),
        body: cleanText(input.body, 'body', 50_000),
        ...(input.change_reason
          ? { change_reason: cleanText(input.change_reason, 'change_reason', 2_000) }
          : {}),
        ...(plans.length ? { parent_revision_id: plans.at(-1)!.plan_revision_id } : {}),
        ...(input.based_on_experiment_id
          ? { based_on_experiment_id: input.based_on_experiment_id }
          : {}),
        ...(cleanTime(input.effective_at, 'effective_at')
          ? { effective_at: cleanTime(input.effective_at, 'effective_at') }
          : {}),
        recorded_at: new Date().toISOString(),
        ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
        ...(input.source_reference
          ? { source_reference: cleanText(input.source_reference, 'source_reference', 2_000) }
          : {}),
        ...(input.missing_fields?.length ? { missing_fields: [...new Set(input.missing_fields)] } : {}),
        created_at: new Date().toISOString(),
      };
      await this.store.putPlan(project, plan);
      await this.writeCatalogRecord({
        project_id: projectId,
        kind: 'plan',
        operation: revision === 1 ? 'create' : 'patch',
        asset_id: `${projectId}:plan`,
        expected_revision: revision - 1,
        idempotency_key: input.idempotency_key ?? `legacy-plan:${plan.plan_revision_id}`,
        body: plan.body,
        fields: {
          title: plan.title,
          plan_revision_id: plan.plan_revision_id,
          change_reason: plan.change_reason,
          based_on_experiment_id: plan.based_on_experiment_id,
        },
        aliases: revision === 1 ? [`${projectId}:master-plan`] : [],
        missing_fields: plan.missing_fields,
        effective_at: plan.effective_at,
        source_sequence: plan.source_sequence,
        source_reference: plan.source_reference,
      });
      await this.invalidateGraph(projectId);
      return plan;
    });
  }

  async startExperiment(input: ExperimentStartInput): Promise<ExperimentRunRecord> {
    const project = await this.ensureProject(input.project_id);
    const planRevisionId = input.plan_revision_id ?? project.active_plan_revision_id;
    if (!planRevisionId) throw new Error('experiment_start requires an active plan revision');
    const plans = await this.store.listPlans(project.project_id);
    if (!plans.some((plan) => plan.plan_revision_id === planRevisionId)) {
      throw new Error('plan_revision_id must belong to the project');
    }
    const experiment: ExperimentRunRecord = {
      experiment_id: randomUUID(),
      project_id: project.project_id,
      plan_revision_id: planRevisionId,
      name: cleanText(input.name, 'name', 200),
      hypothesis: cleanText(input.hypothesis, 'hypothesis', 5_000),
      ...(input.body ? { body: cleanText(input.body, 'body', 4 * 1024 * 1024) } : {}),
      status: 'running',
      ...(input.artifacts?.length ? { artifacts: [...input.artifacts] } : {}),
      ...(cleanTime(input.effective_at, 'effective_at')
        ? { effective_at: cleanTime(input.effective_at, 'effective_at') }
        : {}),
      recorded_at: new Date().toISOString(),
      ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
      ...(input.source_reference
        ? { source_reference: cleanText(input.source_reference, 'source_reference', 2_000) }
        : {}),
      ...(input.missing_fields?.length ? { missing_fields: [...new Set(input.missing_fields)] } : {}),
      started_at: new Date().toISOString(),
    };
    const stored = await this.store.putExperiment(experiment);
    await this.writeCatalogRecord({
      project_id: project.project_id,
      kind: 'experiment',
      operation: 'create',
      asset_id: stored.experiment_id,
      expected_revision: 0,
      idempotency_key: input.idempotency_key ?? `legacy-experiment-start:${stored.experiment_id}`,
      body: stored.body ?? stored.hypothesis,
      fields: {
        name: stored.name,
        hypothesis: stored.hypothesis,
        status: stored.status,
        plan_revision_id: stored.plan_revision_id,
      },
      artifact_references: artifactReferences(stored.artifacts),
      missing_fields: stored.missing_fields,
      effective_at: stored.effective_at,
      source_sequence: stored.source_sequence,
      source_reference: stored.source_reference,
    });
    await this.invalidateGraph(project.project_id);
    return stored;
  }

  async finishExperiment(input: ExperimentFinishInput): Promise<ExperimentRunRecord> {
    const projectId = cleanProjectId(input.project_id);
    const experiment = await this.store.getExperiment(input.experiment_id);
    if (!experiment || experiment.project_id !== projectId) {
      throw new Error('experiment_id must belong to the project');
    }
    if (experiment.status !== 'running') throw new Error('experiment already finished');
    const stored = await this.store.putExperiment({
      ...experiment,
      status: input.status,
      summary: cleanText(input.summary, 'summary', 10_000),
      ...(input.body ? { body: cleanText(input.body, 'body', 4 * 1024 * 1024) } : {}),
      ...(input.metrics ? { metrics: input.metrics } : {}),
      ...(input.artifacts?.length
        ? { artifacts: [...(experiment.artifacts ?? []), ...input.artifacts] }
        : {}),
      ...(cleanTime(input.effective_at, 'effective_at')
        ? { effective_at: cleanTime(input.effective_at, 'effective_at') }
        : {}),
      recorded_at: new Date().toISOString(),
      ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
      ...(input.source_reference
        ? { source_reference: cleanText(input.source_reference, 'source_reference', 2_000) }
        : {}),
      ...(input.missing_fields?.length ? { missing_fields: [...new Set(input.missing_fields)] } : {}),
      finished_at: new Date().toISOString(),
    });
    await this.writeCatalogRecord({
      project_id: projectId,
      kind: 'experiment',
      operation: 'patch',
      asset_id: stored.experiment_id,
      expected_revision: 1,
      idempotency_key: input.idempotency_key ?? `legacy-experiment-finish:${stored.experiment_id}`,
      body: stored.body ?? stored.summary,
      fields: {
        name: stored.name,
        hypothesis: stored.hypothesis,
        status: stored.status,
        summary: stored.summary,
        metrics: stored.metrics,
        plan_revision_id: stored.plan_revision_id,
      },
      artifact_references: artifactReferences(input.artifacts),
      missing_fields: stored.missing_fields,
      effective_at: stored.effective_at,
      source_sequence: stored.source_sequence,
      source_reference: stored.source_reference,
    });
    await this.invalidateGraph(projectId);
    return stored;
  }

  async recordDecision(input: DecisionInput): Promise<DecisionRecord> {
    const project = await this.ensureProject(input.project_id);
    const planRevisionId = input.plan_revision_id ?? project.active_plan_revision_id;
    if (planRevisionId) {
      const plans = await this.store.listPlans(project.project_id);
      if (!plans.some((plan) => plan.plan_revision_id === planRevisionId)) {
        throw new Error('plan_revision_id must belong to the project');
      }
    }
    if (input.experiment_id) {
      const experiment = await this.store.getExperiment(input.experiment_id);
      if (!experiment || experiment.project_id !== project.project_id) {
        throw new Error('experiment_id must belong to the project');
      }
    }
    const stored = await this.store.putDecision({
      decision_id: randomUUID(),
      project_id: project.project_id,
      ...(planRevisionId ? { plan_revision_id: planRevisionId } : {}),
      ...(input.experiment_id ? { experiment_id: input.experiment_id } : {}),
      title: cleanText(input.title, 'title', 200),
      summary: cleanText(input.summary, 'summary', 10_000),
      ...(input.body ? { body: cleanText(input.body, 'body', 4 * 1024 * 1024) } : {}),
      ...(cleanTime(input.effective_at, 'effective_at')
        ? { effective_at: cleanTime(input.effective_at, 'effective_at') }
        : {}),
      recorded_at: new Date().toISOString(),
      ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
      ...(input.source_reference
        ? { source_reference: cleanText(input.source_reference, 'source_reference', 2_000) }
        : {}),
      ...(input.missing_fields?.length ? { missing_fields: [...new Set(input.missing_fields)] } : {}),
      created_at: new Date().toISOString(),
    });
    await this.writeCatalogRecord({
      project_id: project.project_id,
      kind: 'decision',
      operation: 'create',
      asset_id: stored.decision_id,
      expected_revision: 0,
      idempotency_key: input.idempotency_key ?? `legacy-decision:${stored.decision_id}`,
      body: stored.body ?? stored.summary,
      fields: {
        title: stored.title,
        summary: stored.summary,
        plan_revision_id: stored.plan_revision_id,
        experiment_id: stored.experiment_id,
      },
      missing_fields: stored.missing_fields,
      effective_at: stored.effective_at,
      source_sequence: stored.source_sequence,
      source_reference: stored.source_reference,
    });
    await this.invalidateGraph(project.project_id);
    return stored;
  }

  async ensureMemorySession(
    projectIdValue: string,
    memoryHandle?: string,
    provisionalIntent?: string,
    hostSessionIdValue?: string,
    hostIntentValue?: string,
  ): Promise<{ session: MemorySessionRecord; intent?: IntentRevisionRecord }> {
    const project = await this.ensureProject(projectIdValue);
    const hostSessionId = hostSessionIdValue
      ? cleanText(hostSessionIdValue, 'session_id', 200)
      : undefined;
    const hostIntent = hostIntentValue?.trim();
    const resolvedHandle = memoryHandle
      ?? (hostSessionId ? hostMemoryHandle(project.project_id, hostSessionId) : undefined);
    if (resolvedHandle) {
      const session = await this.store.getMemorySession(resolvedHandle);
      if (!session && memoryHandle) throw new Error('memory_handle must belong to the project');
      if (session) {
        if (session.project_id !== project.project_id
          || (hostSessionId && session.host_session_id && session.host_session_id !== hostSessionId)) {
          throw new Error('memory_handle must belong to the project');
        }
        const revisions = await this.store.listIntentRevisions(resolvedHandle);
        const currentIntent = revisions.at(-1);
        if (hostIntent && currentIntent?.intent !== hostIntent) {
          const updatedSession = {
            ...session,
            continuity: 'host' as const,
            ...(hostSessionId ? { host_session_id: hostSessionId } : {}),
          };
          const intent = await this.appendIntent(updatedSession, hostIntent, 'host', 'confirmed');
          return {
            session: { ...updatedSession, current_intent_revision_id: intent.intent_revision_id },
            intent,
          };
        }
        return { session, intent: currentIntent };
      }
    }

    const now = new Date().toISOString();
    const session = await this.store.putMemorySession({
      memory_handle: resolvedHandle ?? randomUUID(),
      project_id: project.project_id,
      ...(hostSessionId ? { host_session_id: hostSessionId } : {}),
      continuity: hostSessionId ? 'host' : 'request',
      created_at: now,
      updated_at: now,
    });
    const initialIntent = hostIntent || provisionalIntent?.trim();
    if (!initialIntent) return { session };
    const intent = await this.appendIntent(
      session,
      initialIntent,
      hostIntent ? 'host' : 'query',
      hostIntent ? 'confirmed' : 'provisional',
    );
    return { session: { ...session, current_intent_revision_id: intent.intent_revision_id }, intent };
  }

  async recordSessionIntent(input: {
    project_id: string;
    memory_handle?: string;
    intent: string;
    source?: 'explicit' | 'host';
  }): Promise<{ session: MemorySessionRecord; intent: IntentRevisionRecord }> {
    const current = await this.ensureMemorySession(input.project_id, input.memory_handle);
    const session = input.source === 'host'
      ? { ...current.session, continuity: 'host' as const }
      : current.session;
    const intent = await this.appendIntent(
      session,
      input.intent,
      input.source ?? 'explicit',
      'confirmed',
    );
    return {
      session: { ...session, current_intent_revision_id: intent.intent_revision_id },
      intent,
    };
  }

  private async appendIntent(
    session: MemorySessionRecord,
    intentValue: string,
    source: IntentRevisionRecord['source'],
    status: IntentRevisionRecord['status'],
  ): Promise<IntentRevisionRecord> {
    const revisions = await this.store.listIntentRevisions(session.memory_handle);
    const now = new Date().toISOString();
    const revision: IntentRevisionRecord = {
      intent_revision_id: `${session.memory_handle}-v${revisions.length + 1}`,
      memory_handle: session.memory_handle,
      project_id: session.project_id,
      revision: revisions.length + 1,
      intent: cleanText(intentValue, 'intent', 2_000),
      source,
      status,
      created_at: now,
    };
    await this.store.putIntentRevision({
      ...session,
      current_intent_revision_id: revision.intent_revision_id,
      updated_at: now,
    }, revision);
    await this.invalidateGraph(session.project_id);
    return revision;
  }
}
