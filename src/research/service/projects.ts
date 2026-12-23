import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectDetail, ProjectForgetPreview, ProjectRecord } from '../contracts.js';
import { previewProjectFiles, type ProjectRootInput } from '../projectInventory.js';
import { cleanProjectId, cleanTime } from './common.js';
import { ServiceCatalog } from './catalog.js';

// What a project holds: overview, context, current view, and forgetting it.
export abstract class ServiceProjects extends ServiceCatalog {
  async projectContext(
    projectIdValue: string,
    budgetBytes = 12_000,
    sinceRevision?: number,
    asOf?: string,
  ): Promise<Record<string, unknown>> {
    const project = await this.ensureProject(projectIdValue);
    const cutoff = asOf ? cleanTime(asOf, 'as_of') : undefined;
    const [summary, plans, timeline, catalogPlan, planAssets, intents, experiments, catalogExperiments] = await Promise.all([
      this.getProjectSummary(project.project_id),
      this.store.listPlans(project.project_id),
      this.store.listCatalogTimeline(project.project_id, { before: cutoff, limit: 200 }),
      cutoff
        ? this.store.findCatalogPlanAt(project.project_id, cutoff)
        : project.current_plan_asset_id
          ? this.store.getCatalogRecord(project.project_id, project.current_plan_asset_id, undefined, 0, 256 * 1024)
          : Promise.resolve(undefined),
      this.store.listCatalogAssets(project.project_id, { kind: 'plan', limit: 200 }),
      this.store.listProjectIntents(project.project_id),
      this.store.listExperiments(project.project_id),
      this.store.listCurrentCatalogRevisions(project.project_id, 'experiment', 200),
    ]);
    const legacyPlan = cutoff
      ? [...plans].filter((plan) => (plan.effective_at ?? plan.recorded_at ?? plan.created_at) <= cutoff)
        .sort((left, right) => (right.effective_at ?? right.recorded_at ?? right.created_at)
          .localeCompare(left.effective_at ?? left.recorded_at ?? left.created_at))[0]
      : plans.find((plan) => plan.plan_revision_id === project.active_plan_revision_id);
    const activePlan = catalogPlan && !('legacy' in catalogPlan) ? {
      plan_revision_id: catalogPlan.revision.revision_id,
      asset_id: catalogPlan.asset.asset_id,
      revision: catalogPlan.revision.revision,
      title: typeof catalogPlan.revision.fields.title === 'string'
        ? catalogPlan.revision.fields.title : catalogPlan.asset.asset_id,
      body: catalogPlan.body ?? '',
      effective_at: catalogPlan.revision.effective_at,
      recorded_at: catalogPlan.revision.recorded_at,
    } : legacyPlan ? {
      plan_revision_id: legacyPlan.plan_revision_id,
      revision: legacyPlan.revision,
      title: legacyPlan.title,
      body: legacyPlan.body,
      effective_at: legacyPlan.effective_at,
      recorded_at: legacyPlan.recorded_at ?? legacyPlan.created_at,
    } : undefined;
    const protectedParents = (await Promise.all((project.protected_parent_ids ?? []).slice(0, 50)
      .map(async (recordId) => {
        const record = await this.store.getCatalogRecord(project.project_id, recordId, undefined, 0, 1);
        if (!record) return { record_id: recordId, missing: true };
        const label = record.revision.fields.title ?? record.revision.fields.name ?? record.asset.asset_id;
        return {
          record_id: record.asset.asset_id,
          revision: record.revision.revision,
          kind: record.asset.kind,
          label,
          access_tier: record.asset.access_tier,
          body_handle: record.revision.body_blob_id ? record.asset.asset_id : undefined,
        };
      })));
    const changes = timeline.filter((event) => event.revision > (sinceRevision ?? 0)).slice(-20);
    const latestPlanAsset = [...planAssets].sort((left, right) => right.updated_at.localeCompare(left.updated_at))[0];
    const stalePlanWarning = !cutoff && latestPlanAsset
      && latestPlanAsset.current_revision_id !== project.current_plan_revision_id
      ? `A newer plan revision exists but is not the selected current plan: ${latestPlanAsset.current_revision_id}`
      : undefined;
    const latestConfirmedIntent = intents.filter((intent) => intent.status === 'confirmed').at(-1);
    const latestQueryIntent = intents.filter((intent) => intent.status === 'provisional').at(-1);
    const legacyExperiments = new Map(experiments.map((experiment) => [experiment.experiment_id, experiment]));
    const typedExperimentIds = new Set(catalogExperiments.map((revision) => revision.asset_id));
    const workHistory = [
      ...catalogExperiments.map((revision) => {
        const legacy = legacyExperiments.get(revision.asset_id);
        const state = typeof revision.fields.status === 'string'
          ? revision.fields.status : legacy?.status ?? 'unknown';
        const liveness = typeof revision.fields.process_liveness === 'string'
          ? revision.fields.process_liveness : 'unknown';
        const observedAtValue = revision.fields.process_observed_at ?? revision.fields.observed_at;
        const observedAt = typeof observedAtValue === 'string' && !Number.isNaN(new Date(observedAtValue).getTime())
          ? new Date(observedAtValue).toISOString() : revision.recorded_at;
        return {
          experiment_id: revision.asset_id,
          plan_revision_id: revision.fields.plan_revision_id ?? legacy?.plan_revision_id,
          name: revision.fields.name ?? legacy?.name ?? revision.asset_id,
          hypothesis: revision.fields.hypothesis ?? legacy?.hypothesis,
          historical_status: legacy?.status ?? null,
          latest_scientific_state: state,
          process_liveness: liveness,
          process_observed_at: observedAt,
          observation_age_ms: Math.max(0, Date.now() - new Date(observedAt).getTime()),
          status_source: `catalog:${revision.revision_id}`,
          schedulable: state === 'running' && liveness === 'running',
        };
      }),
      ...experiments.filter((experiment) => !typedExperimentIds.has(experiment.experiment_id)).map((experiment) => ({
        experiment_id: experiment.experiment_id,
        plan_revision_id: experiment.plan_revision_id,
        name: experiment.name,
        hypothesis: experiment.hypothesis,
        historical_status: experiment.status,
        latest_scientific_state: experiment.status,
        process_liveness: 'unknown',
        process_observed_at: experiment.recorded_at ?? experiment.finished_at ?? experiment.started_at,
        observation_age_ms: Math.max(0, Date.now() - new Date(
          experiment.recorded_at ?? experiment.finished_at ?? experiment.started_at,
        ).getTime()),
        status_source: `legacy:${experiment.experiment_id}`,
        schedulable: false,
      })),
    ].slice(-40);
    const activeWork = workHistory.filter((work) => work.schedulable).slice(-20);
    const context = {
      project: {
        project_id: project.project_id,
        name: project.name,
        purpose: project.purpose,
        user_constraints: project.user_constraints ?? [],
        protected_parent_ids: project.protected_parent_ids ?? [],
        catalog_generation: project.catalog_generation ?? 0,
      },
      active_plan: activePlan ? {
        plan_revision_id: activePlan.plan_revision_id,
        ...('asset_id' in activePlan ? { asset_id: activePlan.asset_id } : {}),
        revision: activePlan.revision,
        title: activePlan.title,
        body: activePlan.body,
        effective_at: activePlan.effective_at,
        recorded_at: activePlan.recorded_at,
      } : null,
      project_intent: project.purpose ? {
        intent: project.purpose,
        source: 'project_profile',
        revision_id: project.project_profile_revision_id ?? null,
      } : null,
      session_intent: latestConfirmedIntent ? {
        intent_revision_id: latestConfirmedIntent.intent_revision_id,
        intent: latestConfirmedIntent.intent,
        source: latestConfirmedIntent.source,
        status: latestConfirmedIntent.status,
        recorded_at: latestConfirmedIntent.created_at,
      } : null,
      current_intent: latestConfirmedIntent ? {
        intent_revision_id: latestConfirmedIntent.intent_revision_id,
        intent: latestConfirmedIntent.intent,
        source: latestConfirmedIntent.source,
        status: latestConfirmedIntent.status,
        recorded_at: latestConfirmedIntent.created_at,
      } : null,
      recent_query_intent: latestQueryIntent ? {
        intent_revision_id: latestQueryIntent.intent_revision_id,
        intent: latestQueryIntent.intent,
        status: latestQueryIntent.status,
        recorded_at: latestQueryIntent.created_at,
      } : null,
      active_work: activeWork,
      work_history: workHistory,
      protected_parents: protectedParents,
      counts: summary,
      changes,
      ...(cutoff ? { as_of: cutoff } : {}),
      ...(stalePlanWarning ? { warnings: [stalePlanWarning] } : {}),
    };
    const encoded = JSON.stringify(context);
    if (Buffer.byteLength(encoded, 'utf8') <= budgetBytes) return { ...context, truncated: false };
    return {
      project: context.project,
      active_plan: activePlan ? {
        plan_revision_id: activePlan.plan_revision_id,
        ...('asset_id' in activePlan ? { asset_id: activePlan.asset_id } : {}),
        revision: activePlan.revision,
        title: activePlan.title,
        body_handle: activePlan.plan_revision_id,
      } : null,
      current_intent: context.current_intent,
      project_intent: context.project_intent,
      session_intent: context.session_intent,
      recent_query_intent: context.recent_query_intent,
      active_work: context.active_work.slice(-5),
      work_history: context.work_history.slice(-5),
      counts: summary,
      protected_parents: protectedParents,
      changes: changes.slice(-5),
      truncated: true,
      budget_bytes: budgetBytes,
      ...(cutoff ? { as_of: cutoff } : {}),
      ...(stalePlanWarning ? { warnings: [stalePlanWarning] } : {}),
    };
  }

  async materializeCurrentView(projectIdValue: string): Promise<{
    path: string;
    catalog_generation: number;
    bytes: number;
  }> {
    const context = await this.projectContext(projectIdValue, 64 * 1024) as {
      project: { project_id: string; name: string; purpose?: string; user_constraints?: string[]; catalog_generation: number };
      active_plan: null | { plan_revision_id: string; asset_id?: string; title: string; body?: string; body_handle?: string };
      current_intent?: null | { intent_revision_id: string; intent: string; status: string };
      active_work?: Array<{ experiment_id: string; plan_revision_id: string; name: string; hypothesis: string }>;
      protected_parents?: Array<{ record_id: string; revision?: number; kind?: string; label?: unknown; missing?: boolean }>;
      warnings?: string[];
    };
    const oneLine = (value: unknown): string => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    const lines = [
      `# ${oneLine(context.project.name)}: Current Research Context`,
      '',
      '> Generated from the authoritative Google Surf catalog. Do not edit this view directly.',
      '',
      `- Project: \`${context.project.project_id}\``,
      `- Catalog generation: ${context.project.catalog_generation}`,
      `- Generated at: ${new Date().toISOString()}`,
      ...(context.project.purpose ? [`- Purpose: ${oneLine(context.project.purpose)}`] : []),
      '',
      '## Current Intent',
      '',
      context.current_intent
        ? `${context.current_intent.intent}\n\nRecord: \`${context.current_intent.intent_revision_id}\``
        : 'No current intent is recorded.',
      '',
      '## Active Plan',
      '',
      context.active_plan
        ? `**${oneLine(context.active_plan.title)}**  \nRecord: \`${context.active_plan.asset_id ?? context.active_plan.plan_revision_id}\`  \nRevision: \`${context.active_plan.plan_revision_id}\`${context.active_plan.body ? `\n\n${context.active_plan.body.slice(0, 4_000)}${context.active_plan.body.length > 4_000 ? '\n\n[Body preview truncated; fetch the record by ID.]' : ''}` : ''}`
        : 'No active plan is selected.',
      '',
      '## Protected Parents',
      '',
      ...(context.protected_parents?.length
        ? context.protected_parents.map((parent) => `- \`${parent.record_id}\`${parent.missing ? ' (missing)' : `: ${oneLine(parent.label)}`}`)
        : ['- None recorded.']),
      '',
      '## Active Work',
      '',
      ...(context.active_work?.length
        ? context.active_work.map((work) => `- \`${work.experiment_id}\`: ${oneLine(work.name)} (plan \`${work.plan_revision_id}\`)`)
        : ['- No running experiment is recorded.']),
      ...(context.warnings?.length ? ['', '## Preservation Gaps', '', ...context.warnings.map((warning) => `- ${oneLine(warning)}`)] : []),
      '',
    ];
    const content = lines.join('\n');
    const directory = join(this.options.root, 'exports');
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${context.project.project_id}-CURRENT.md`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, path);
    return {
      path,
      catalog_generation: context.project.catalog_generation,
      bytes: Buffer.byteLength(content, 'utf8'),
    };
  }

  async previewProjectImport(roots: ProjectRootInput[]) { return await previewProjectFiles(roots); }
  async projectReadiness(projectId: string) {
    const project = await this.ensureProject(projectId);
    return { ...await this.store.projectReadiness(project.project_id), vector_enabled: this.embeddings.enabled() };
  }

  async previewForgetProject(projectIdValue: string): Promise<ProjectForgetPreview> {
    await this.ready();
    const projectId = cleanProjectId(projectIdValue);
    if (projectId === 'inbox') throw new Error('Inbox cannot be forgotten');
    const project = await this.store.getProject(projectId);
    if (!project) throw new Error(`project not found: ${projectId}`);
    if (project.status === 'forgotten') throw new Error(`project already forgotten: ${projectId}`);
    const [plans, experiments, decisions, counts, assertionCounts] = await Promise.all([
      this.store.listPlans(projectId),
      this.store.listExperiments(projectId),
      this.store.listDecisions(projectId),
      this.store.counts(projectId),
      this.store.assertionCounts(projectId),
    ]);
    const preview = {
      project_id: projectId,
      name: project.name,
      documents: counts.documents,
      source_entries: counts.sourceEntries,
      records: plans.length + experiments.length + decisions.length
        + assertionCounts.assertions + assertionCounts.corrections,
      sessions: counts.sessions,
    };
    return {
      ...preview,
      confirm_token: createHash('sha256')
        .update(JSON.stringify({ ...preview, updated_at: project.updated_at, counts }))
        .digest('hex')
        .slice(0, 16),
    };
  }

  async forgetProject(projectIdValue: string, confirmToken: string): Promise<ProjectRecord> {
    const preview = await this.previewForgetProject(projectIdValue);
    if (confirmToken !== preview.confirm_token) throw new Error('forget confirmation expired');
    const project = await this.store.getProject(preview.project_id);
    if (!project) throw new Error(`project not found: ${preview.project_id}`);
    const now = new Date().toISOString();
    return await this.store.forgetProject(project.project_id, now);
  }

  async restoreProject(projectIdValue: string): Promise<ProjectRecord> {
    await this.ready();
    const projectId = cleanProjectId(projectIdValue);
    const project = await this.store.getProject(projectId);
    if (!project) throw new Error(`project not found: ${projectId}`);
    if (project.status !== 'forgotten') throw new Error(`project is active: ${projectId}`);
    return await this.store.restoreProject(project.project_id, new Date().toISOString());
  }

  async getProject(projectIdValue: string): Promise<ProjectDetail> {
    const project = await this.ensureProject(projectIdValue);
    const [
      plans, experiments, decisions, counts, assertionCounts, entityCounts, jobCounts,
      activeSourceSnapshot,
    ] = await Promise.all([
      this.store.listPlans(project.project_id),
      this.store.listExperiments(project.project_id),
      this.store.listDecisions(project.project_id),
      this.store.counts(project.project_id),
      this.store.assertionCounts(project.project_id),
      this.store.entityCounts(project.project_id),
      this.store.knowledgeJobCounts(project.project_id),
      project.active_source_snapshot_id
        ? this.store.getSourceSnapshot(project.active_source_snapshot_id)
        : Promise.resolve(undefined),
    ]);
    return {
      project,
      plans,
      experiments,
      decisions,
      assertion_count: assertionCounts.assertions,
      correction_count: assertionCounts.corrections,
      entity_count: entityCounts.entities,
      entity_operation_count: entityCounts.operations,
      job_counts: jobCounts,
      session_count: counts.sessions,
      search_event_count: counts.searchEvents,
      document_count: counts.documents,
      citation_observation_count: counts.citationObservations,
      source_entry_count: activeSourceSnapshot?.file_count ?? 0,
      ...(activeSourceSnapshot ? { active_source_snapshot: activeSourceSnapshot } : {}),
    };
  }

  async getProjectSummary(projectIdValue: string) {
    const project = await this.ensureProject(projectIdValue);
    const [counts, assertionCounts, entityCounts, jobCounts, activeSourceSnapshot] = await Promise.all([
      this.store.counts(project.project_id),
      this.store.assertionCounts(project.project_id),
      this.store.entityCounts(project.project_id),
      this.store.knowledgeJobCounts(project.project_id),
      project.active_source_snapshot_id
        ? this.store.getSourceSnapshot(project.active_source_snapshot_id)
        : Promise.resolve(undefined),
    ]);
    return {
      project,
      plan_count: counts.plans,
      experiment_count: counts.experiments,
      decision_count: counts.decisions,
      assertion_count: assertionCounts.assertions,
      correction_count: assertionCounts.corrections,
      entity_count: entityCounts.entities,
      entity_operation_count: entityCounts.operations,
      job_counts: jobCounts,
      session_count: counts.sessions,
      search_event_count: counts.searchEvents,
      document_count: counts.documents,
      citation_observation_count: counts.citationObservations,
      source_entry_count: activeSourceSnapshot?.file_count ?? counts.sourceEntries,
      ...(activeSourceSnapshot ? {
        active_source_snapshot: {
          snapshot_id: activeSourceSnapshot.snapshot_id,
          status: activeSourceSnapshot.status,
          file_count: activeSourceSnapshot.file_count,
          searchable_file_count: activeSourceSnapshot.searchable_file_count,
          total_bytes: activeSourceSnapshot.total_bytes,
          created_at: activeSourceSnapshot.created_at,
          activated_at: activeSourceSnapshot.activated_at,
        },
      } : {}),
    };
  }
}
