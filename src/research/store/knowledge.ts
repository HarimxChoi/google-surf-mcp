import { RecordId, Table, type Surreal, type SurrealTransaction } from 'surrealdb';
import type {
  AssertionAggregateInput, AssertionCorrectionRecord, AssertionRecord, DecisionRecord, EvidenceRecord,
  EntityAliasRecord, EntityOperationRecord, EntityRecord, ExperimentRunRecord, OntologyTermRecord, PlanRevisionRecord, ProjectRecord
} from '../contracts.js';
import { ASSERTION_CONTEXT_FIELDS } from '../answerEvidence.js';
import { summarizeAssertionAggregate, type NumericGroup } from '../aggregate.js';
import { normalizeEntityName } from '../entities.js';
import { type RecordWithId, withoutId, catalogRecordId, type KnowledgeWriteKey, stableJson } from './common.js';
import { CatalogStore } from './catalog.js';

const AGGREGATE_CONTEXT_FIELDS = ASSERTION_CONTEXT_FIELDS.filter(field => field !== 'source_observed_at' && field !== 'media')
  .map(field => `context.${field}`).join(', ');

type KnowledgeWriteKind = 'assertion' | 'ontology';
interface KnowledgeWriteReceipt {
  project_id: string;
  kind: KnowledgeWriteKind;
  record_id: string;
  request_hash: string;
}

// Plans, experiments, decisions, ontology terms, entities, evidence and assertions.
export abstract class KnowledgeStore extends CatalogStore {
  async listPlans(projectId: string): Promise<PlanRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[PlanRevisionRecord[]]>(
      'SELECT plan_revision_id, project_id, revision, title, body, change_reason, parent_revision_id, based_on_experiment_id, created_at FROM plan_revision WHERE project_id = $project_id ORDER BY revision ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async getPlan(planRevisionId: string): Promise<PlanRevisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<PlanRevisionRecord>(new RecordId('plan_revision', planRevisionId));
    return value ? withoutId(value as RecordWithId<PlanRevisionRecord>) : undefined;
  }

  async putPlan(project: ProjectRecord, plan: PlanRevisionRecord): Promise<void> {
    const db = await this.open();
    const nextProject = {
      ...project,
      active_plan_revision_id: plan.plan_revision_id,
      updated_at: plan.created_at,
    };
    await this.transaction(db, async (tx) => {
      await tx.create(new RecordId('plan_revision', plan.plan_revision_id))
        .content(plan as unknown as Record<string, unknown>);
      await tx.update(new RecordId('project', project.project_id)).merge({
        active_plan_revision_id: nextProject.active_plan_revision_id,
        updated_at: nextProject.updated_at,
      });
    });
  }

  async getExperiment(experimentId: string): Promise<ExperimentRunRecord | undefined> {
    const db = await this.open();
    const value = await db.select<ExperimentRunRecord>(new RecordId('experiment_run', experimentId));
    return value ? withoutId(value as RecordWithId<ExperimentRunRecord>) : undefined;
  }

  async putExperiment(experiment: ExperimentRunRecord): Promise<ExperimentRunRecord> {
    const db = await this.open();
    const value = await db.upsert<ExperimentRunRecord>(
      new RecordId('experiment_run', experiment.experiment_id),
    ).content(experiment as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<ExperimentRunRecord>);
  }

  async listExperiments(projectId: string): Promise<ExperimentRunRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ExperimentRunRecord[]]>(
      'SELECT experiment_id, project_id, plan_revision_id, name, hypothesis, status, summary, metrics, artifacts, started_at, finished_at FROM experiment_run WHERE project_id = $project_id ORDER BY started_at ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putDecision(decision: DecisionRecord): Promise<DecisionRecord> {
    const db = await this.open();
    const value = await db.create<DecisionRecord>(
      new RecordId('decision', decision.decision_id),
    ).content(decision as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<DecisionRecord>);
  }

  async getDecision(decisionId: string): Promise<DecisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<DecisionRecord>(new RecordId('decision', decisionId));
    return value ? withoutId(value as RecordWithId<DecisionRecord>) : undefined;
  }

  async listDecisions(projectId: string): Promise<DecisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[DecisionRecord[]]>(
      'SELECT decision_id, project_id, plan_revision_id, experiment_id, title, summary, created_at FROM decision WHERE project_id = $project_id ORDER BY created_at ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putOntologyTerm(term: OntologyTermRecord): Promise<OntologyTermRecord> {
    const db = await this.open();
    const value = await db.upsert<OntologyTermRecord>(
      new RecordId('ontology_term', term.term_id),
    ).content(term as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<OntologyTermRecord>);
  }

  async getOntologyTerm(termId: string): Promise<OntologyTermRecord | undefined> {
    const db = await this.open();
    const value = await db.select<OntologyTermRecord>(new RecordId('ontology_term', termId));
    return value ? withoutId(value as RecordWithId<OntologyTermRecord>) : undefined;
  }

  async listOntologyTerms(projectId: string): Promise<OntologyTermRecord[]> {
    const db = await this.open();
    const rows = await db.select<OntologyTermRecord>(new Table('ontology_term'));
    return rows.map((row) => withoutId(row as RecordWithId<OntologyTermRecord>))
      .filter((row) => !row.project_id || row.project_id === projectId)
      .sort((a, b) => a.name.localeCompare(b.name) || a.version - b.version);
  }

  async findOntologyTerms(projectId: string, labels: string[]): Promise<OntologyTermRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[RecordWithId<OntologyTermRecord>[]]>(
      `SELECT * FROM ontology_term
       WHERE (project_id = $project OR project_id = NONE) AND status = 'active'
       AND (string::lowercase(name) IN $labels
         OR array::any(aliases, |$alias| string::lowercase($alias) IN $labels))
       ORDER BY name, version DESC LIMIT 12;`,
      { project: projectId, labels },
    ).collect();
    return rows.map((row) => withoutId(row));
  }

  async putOntologyRevision(
    prior: OntologyTermRecord | undefined,
    term: OntologyTermRecord,
    key?: KnowledgeWriteKey,
  ): Promise<OntologyTermRecord> {
    const db = await this.open();
    if (key) {
      return await this.transaction(db, async tx => {
        const existing = await this.knowledgeWriteReplay(tx, term.project_id ?? 'core', 'ontology', key);
        if (existing) return existing as OntologyTermRecord;
        const current = await tx.select<OntologyTermRecord>(new RecordId('ontology_term', term.term_id));
        if (current) {
          const { created_at: _currentTime, ...currentContent } = withoutId(current as RecordWithId<OntologyTermRecord>);
          const { created_at: _nextTime, ...nextContent } = term;
          if (stableJson(currentContent) !== stableJson(nextContent)) {
            throw new Error('ontology revision already exists; use supersedes_term_id to record a new definition or review');
          }
        }
        if (prior) await tx.update(new RecordId('ontology_term', prior.term_id)).merge({ status: 'superseded' });
        if (!current) await tx.create(new RecordId('ontology_term', term.term_id)).content(term as unknown as Record<string, unknown>);
        await this.putKnowledgeWriteReceipt(tx, term.project_id ?? 'core', 'ontology', term.term_id, key);
        return current ? withoutId(current as RecordWithId<OntologyTermRecord>) : term;
      });
    }
    if (!prior) {
      await this.putOntologyTerm(term);
      return term;
    }
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE $prior_id CONTENT $prior_data;
       UPSERT $term_id CONTENT $term_data;
       COMMIT TRANSACTION;`,
      {
        prior_id: new RecordId('ontology_term', prior.term_id),
        prior_data: { ...prior, status: 'superseded' },
        term_id: new RecordId('ontology_term', term.term_id),
        term_data: term,
      },
    ).collect();
    return term;
  }

  async putEntity(entity: EntityRecord): Promise<EntityRecord> {
    const db = await this.open();
    const value = await db.upsert<EntityRecord>(new RecordId('entity', entity.entity_id))
      .content(entity as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EntityRecord>);
  }

  async getEntity(entityId: string): Promise<EntityRecord | undefined> {
    const db = await this.open();
    const value = await db.select<EntityRecord>(new RecordId('entity', entityId));
    return value ? withoutId(value as RecordWithId<EntityRecord>) : undefined;
  }

  async listEntities(projectId: string): Promise<EntityRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EntityRecord[]]>(
      `SELECT * OMIT id FROM entity
       WHERE project_id = $project_id ORDER BY canonical_name ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async listEntityAliases(projectId: string, normalizedAlias?: string): Promise<EntityAliasRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EntityAliasRecord[]]>(
      `SELECT * OMIT id FROM entity_alias
       WHERE project_id = $project_id AND status = 'active'
         AND ($normalized_alias = NONE OR normalized_alias = $normalized_alias)
       ORDER BY alias ASC`,
      { project_id: projectId, normalized_alias: normalizedAlias },
    ).collect();
    return rows;
  }

  // An entity by its ID, or by a name that only one entity of the project has.
  async findEntity(projectId: string, idOrName: string): Promise<EntityRecord | undefined> {
    const entity = await this.getEntity(idOrName);
    if (entity) return entity.project_id === projectId ? entity : undefined;
    const [rows] = await (await this.open()).query<[EntityRecord[]]>(
      'SELECT * OMIT id FROM entity WHERE project_id = $project_id AND normalized_name = $name',
      { project_id: projectId, name: normalizeEntityName(idOrName) },
    ).collect();
    const active = rows.filter((row) => row.status !== 'merged');
    return active.length === 1 ? active[0] : undefined;
  }

  // Current facts about an entity, whether they name it by ID or by name.
  async listEntityAssertions(entity: EntityRecord): Promise<AssertionRecord[]> {
    const pages = await (await this.open()).query<AssertionRecord[][]>(
      [entity.entity_id, entity.canonical_name].map((_, n) => `SELECT * OMIT id FROM assertion WHERE project_id = $project_id AND subject = $s${n}`).join(';'),
      { project_id: entity.project_id, s0: entity.entity_id, s1: entity.canonical_name },
    ).collect();
    return pages.flat().filter((row) => row.status === 'suggested' || row.status === 'confirmed');
  }

  async putEntityAlias(alias: EntityAliasRecord): Promise<EntityAliasRecord> {
    const db = await this.open();
    const value = await db.upsert<EntityAliasRecord>(new RecordId('entity_alias', alias.alias_id))
      .content(alias as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EntityAliasRecord>);
  }

  async putEntityOperation(input: {
    entities: EntityRecord[];
    endedAliases: EntityAliasRecord[];
    aliases: EntityAliasRecord[];
    operation: EntityOperationRecord;
  }): Promise<EntityOperationRecord> {
    const db = await this.open();
    await this.transaction(db, async (tx) => {
      for (const entity of input.entities) {
        await tx.upsert(new RecordId('entity', entity.entity_id))
          .content(entity as unknown as Record<string, unknown>);
      }
      for (const alias of input.endedAliases) {
        await tx.upsert(new RecordId('entity_alias', alias.alias_id))
          .content(alias as unknown as Record<string, unknown>);
      }
      for (const alias of input.aliases) {
        await tx.create(new RecordId('entity_alias', alias.alias_id))
          .content(alias as unknown as Record<string, unknown>);
      }
      await tx.create(new RecordId('entity_operation', input.operation.operation_id))
        .content(input.operation as unknown as Record<string, unknown>);
    });
    return input.operation;
  }

  async entityCounts(projectId: string): Promise<{ entities: number; operations: number }> {
    const db = await this.open();
    const [entities, operations] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM entity
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed'] GROUP ALL;
       SELECT count() AS count FROM entity_operation
       WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      entities: Number(entities[0]?.count ?? 0),
      operations: Number(operations[0]?.count ?? 0),
    };
  }

  async putEvidence(evidence: EvidenceRecord): Promise<EvidenceRecord> {
    const db = await this.open();
    const value = await db.create<EvidenceRecord>(
      new RecordId('evidence', evidence.evidence_id),
    ).content(evidence as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EvidenceRecord>);
  }

  async getEvidence(evidenceId: string): Promise<EvidenceRecord | undefined> {
    const db = await this.open();
    const value = await db.select<EvidenceRecord>(new RecordId('evidence', evidenceId));
    return value ? withoutId(value as RecordWithId<EvidenceRecord>) : undefined;
  }

  async listEvidence(projectId: string): Promise<EvidenceRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EvidenceRecord[]]>(
      `SELECT * OMIT id FROM evidence
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async sourceBelongsToProject(
    projectId: string,
    sourceType: EvidenceRecord['source_type'],
    sourceId: string,
  ): Promise<boolean> {
    if (sourceType === 'manual') return true;
    if (sourceType === 'catalog') return Boolean(await this.getCatalogRecord(projectId, sourceId, undefined, 0, 0));
    const db = await this.open();
    if (sourceType === 'document') {
      return Boolean(await db.select(new RecordId('project_document', `${projectId}_${sourceId}`)));
    }
    if (sourceType === 'experiment' || sourceType === 'decision') {
      const table = sourceType === 'experiment' ? 'experiment_run' : 'decision';
      const row = await db.select<Record<string, unknown>>(new RecordId(table, sourceId));
      return row?.project_id === projectId;
    }
    const [rows] = await db.query<[Array<{ entry_id: string }>]>(
      `SELECT entry_id FROM project_source_entry
       WHERE project_id = $project_id AND entry_id = $source_id`,
      { project_id: projectId, source_id: sourceId },
    ).collect();
    return rows.length > 0;
  }

  private async knowledgeWriteReplay(
    db: Surreal | SurrealTransaction, projectId: string, kind: KnowledgeWriteKind, key: KnowledgeWriteKey,
  ): Promise<AssertionRecord | OntologyTermRecord | undefined> {
    const receipt = await db.select<KnowledgeWriteReceipt>(
      catalogRecordId('knowledge_write_receipt', `${projectId}\0${kind}\0${key.key}`));
    if (!receipt) return undefined;
    if (receipt.project_id !== projectId || receipt.kind !== kind || receipt.request_hash !== key.request_hash) {
      throw new Error('idempotency key conflict: the key was already committed with different content');
    }
    const row = await db.select<AssertionRecord | OntologyTermRecord>(
      new RecordId(kind === 'assertion' ? 'assertion' : 'ontology_term', receipt.record_id));
    if (!row) throw new Error('idempotency receipt points to a missing knowledge record');
    return withoutId(row as RecordWithId<AssertionRecord | OntologyTermRecord>);
  }

  private async putKnowledgeWriteReceipt(
    tx: SurrealTransaction, projectId: string, kind: KnowledgeWriteKind, recordId: string, key: KnowledgeWriteKey,
  ): Promise<void> {
    await tx.create(catalogRecordId('knowledge_write_receipt', `${projectId}\0${kind}\0${key.key}`))
      .content({ project_id: projectId, kind, record_id: recordId, request_hash: key.request_hash });
  }

  async getKnowledgeWrite(projectId: string, kind: KnowledgeWriteKind, key: KnowledgeWriteKey) {
    return await this.knowledgeWriteReplay(await this.open(), projectId, kind, key);
  }

  async putAssertion(assertion: AssertionRecord, evidence: EvidenceRecord[] = [], key?: KnowledgeWriteKey): Promise<AssertionRecord> {
    const db = await this.open();
    if (evidence.length || key) {
      return await this.transaction(db, async tx => {
        if (key) {
          const existing = await this.knowledgeWriteReplay(tx, assertion.project_id, 'assertion', key);
          if (existing) return existing as AssertionRecord;
        }
        for (const row of evidence) {
          await tx.create(new RecordId('evidence', row.evidence_id)).content(row as unknown as Record<string, unknown>);
        }
        const value = await tx.create<AssertionRecord>(new RecordId('assertion', assertion.assertion_id))
          .content(assertion as unknown as Record<string, unknown>);
        if (key) await this.putKnowledgeWriteReceipt(tx, assertion.project_id, 'assertion', assertion.assertion_id, key);
        return withoutId(value as RecordWithId<AssertionRecord>);
      });
    }
    const value = await db.create<AssertionRecord>(
      new RecordId('assertion', assertion.assertion_id),
    ).content(assertion as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<AssertionRecord>);
  }

  async updateAssertion(assertion: AssertionRecord): Promise<AssertionRecord> {
    const db = await this.open();
    const value = await db.upsert<AssertionRecord>(
      new RecordId('assertion', assertion.assertion_id),
    ).content(assertion as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<AssertionRecord>);
  }

  async getAssertion(assertionId: string): Promise<AssertionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<AssertionRecord>(new RecordId('assertion', assertionId));
    return value ? withoutId(value as RecordWithId<AssertionRecord>) : undefined;
  }

  async putAssertionCorrection(
    target: AssertionRecord,
    replacement: AssertionRecord,
    correction: AssertionCorrectionRecord,
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE $target_id CONTENT $target_data;
       CREATE ONLY $replacement_id CONTENT $replacement_data;
       CREATE ONLY $correction_id CONTENT $correction_data;
       COMMIT TRANSACTION;`,
      {
        target_id: new RecordId('assertion', target.assertion_id),
        target_data: target,
        replacement_id: new RecordId('assertion', replacement.assertion_id),
        replacement_data: replacement,
        correction_id: new RecordId('assertion_correction', correction.correction_id),
        correction_data: correction,
      },
    ).collect();
  }

  async assertionCounts(projectId: string): Promise<{ assertions: number; corrections: number }> {
    const db = await this.open();
    const [assertions, corrections] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM assertion
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed'] GROUP ALL;
       SELECT count() AS count FROM assertion_correction
       WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      assertions: Number(assertions[0]?.count ?? 0),
      corrections: Number(corrections[0]?.count ?? 0),
    };
  }

  async createMetadataObservation(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.create(
      new RecordId('metadata_observation', String(data.metadata_observation_id)),
    ).content(data);
  }

  async listAssertions(projectId: string): Promise<AssertionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed']
       ORDER BY recorded_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async findContextAssertions(projectId: string, labels: string[]): Promise<AssertionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion WHERE project_id = $project_id
       AND status IN ['suggested', 'confirmed'] AND (string::lowercase(subject) IN $labels OR string::lowercase(predicate) IN $labels)
       ORDER BY recorded_at DESC LIMIT 6`, { project_id: projectId, labels },
    ).collect();
    return rows;
  }

  async aggregateAssertions(projectIds: string[], input: AssertionAggregateInput) {
    const db = await this.open();
    const observedAt = new Date().toISOString();
    const selectors = ASSERTION_CONTEXT_FIELDS.filter(field => input.context?.[field] !== undefined);
    const scope = `project_id IN $project_ids AND ($predicate = NONE OR predicate = $predicate)
      AND ($subject = NONE OR subject = $subject)
      ${input.subjects ? 'AND subject IN $subjects' : ''}
      ${selectors.map(field => `AND context.${field} = $context.${field}`).join(' ')}
      AND (valid_from = NONE OR valid_from <= $valid_at) AND (valid_to = NONE OR valid_to > $valid_at)`;
    const where = `${scope}
      AND (status = $status OR ($historical = true AND status = 'superseded' AND superseded_from_status = $status))
      AND recorded_at <= $recorded_as_of AND (recorded_until = NONE OR recorded_until > $recorded_as_of)`;
    const params = { project_ids: projectIds, predicate: input.predicate, subject: input.subject, subjects: input.subjects,
      context: input.context, status: input.status ?? 'confirmed',
      historical: Boolean(input.recorded_as_of), recorded_as_of: input.recorded_as_of ?? observedAt, valid_at: input.valid_at ?? observedAt };
    const data = await this.transaction(db, async tx => {
      if (input.recorded_as_of) {
        const [unknown] = await tx.query<[Array<{ count: number }>]>(`SELECT count() AS count FROM assertion WHERE ${scope}
          AND recorded_at <= $recorded_as_of AND (recorded_until = NONE OR recorded_until > $recorded_as_of)
          AND (status = 'forgotten' OR (status = 'superseded' AND superseded_from_status = NONE)) GROUP ALL`,params).collect();
        if (unknown[0]?.count) throw new Error('historical assertion status is unavailable for legacy or forgotten records; inspect their revisions instead of treating an incomplete population as complete');
      }
      const [counts] = await tx.query<[Array<{ matched:number }>]>(`SELECT count() AS matched FROM assertion WHERE ${where} GROUP ALL`,params).collect();
      const matched = counts[0]?.matched ?? 0;
      if (matched > 1 && !input.allow_mixed_contexts) {
        const [scopes] = await tx.query<[unknown[]]>(`SELECT ${AGGREGATE_CONTEXT_FIELDS} FROM assertion
          WHERE ${where} GROUP BY ${AGGREGATE_CONTEXT_FIELDS} LIMIT 2`, params).collect();
        if (scopes.length > 1) return summarizeAssertionAggregate(input, matched, [], 'mixed_contexts');
      }
      if (input.subjects) {
        const [cohort] = await tx.query<[Array<{ subject: string; matches: number }>]>(`SELECT subject, count() AS matches
          FROM assertion WHERE ${where} GROUP BY subject`, params).collect();
        const covered = new Map(cohort.map(row => [row.subject, row.matches]));
        const missing = input.subjects.filter(subject => !covered.has(subject));
        const duplicates = cohort.filter(row => row.matches > 1).map(row => row.subject);
        if (missing.length || duplicates.length) {
          return { ...summarizeAssertionAggregate(input, matched, [], 'incomplete_cohort'),
            cohort_gaps: { missing: missing.length, duplicates: duplicates.length,
              missing_examples: missing.slice(0, 5), duplicate_examples: duplicates.slice(0, 5) } };
        }
      }
      if (input.require_complete_candidates) {
        const [incomplete] = await tx.query<[Array<{ matched: number }>]>(`SELECT count() AS matched FROM assertion
          WHERE ${where} AND (context.candidate_scope.coverage = NONE OR context.candidate_scope.coverage != 'complete') GROUP ALL`, params).collect();
        if (!matched || incomplete[0]?.matched) return summarizeAssertionAggregate(input, matched, [], 'incomplete_candidates');
      }
      if (input.operation === 'count') return summarizeAssertionAggregate(input, matched, []);
      const [groups] = await tx.query<[NumericGroup[]]>(`SELECT unit, count() AS numeric_count, math::sum(value) AS sum, math::min(value) AS min, math::max(value) AS max
         FROM assertion WHERE ${where} AND type::is_number(value) GROUP BY unit LIMIT 101`,params).collect();
      return summarizeAssertionAggregate(input, matched, groups);
    });
    return { ...data, population: { scope: 'all_matching_assertions',
      complete: !['mixed_contexts', 'incomplete_cohort', 'incomplete_candidates'].includes(data.status), project_ids: projectIds,
      predicate: input.predicate ?? null, subject: input.subject ?? null, status: input.status ?? 'confirmed',
      ...(input.subjects ? { requested_subject_count: input.subjects.length } : {}),
      ...(input.context ? { context: input.context } : {}),
      recorded_as_of: params.recorded_as_of, valid_at: params.valid_at }, observed_at: observedAt, source: 'database_aggregate', top_k_used: false };
  }

  // No LIMIT here or in any query that adds conditions to an indexed one: engine 3.0.2 cuts the rows before it checks
  // the added conditions, unless the query also has ORDER BY.
  async findAssertion(input: {
    projectId: string;
    subject: string;
    predicate: string;
    object?: string;
    value?: string | number | boolean | null;
  }): Promise<AssertionRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion
       WHERE project_id = $project_id AND subject = $subject AND predicate = $predicate
         AND object = $object AND value = $value
         AND status IN ['suggested', 'confirmed']`,
      {
        project_id: input.projectId,
        subject: input.subject,
        predicate: input.predicate,
        object: input.object,
        value: input.value,
      },
    ).collect();
    return rows[0];
  }
}
