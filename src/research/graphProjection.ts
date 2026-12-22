import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { identityKey } from './identity.js';
import type {
  AssertionRecord, CatalogAssetRecord, CatalogRevisionRecord, CodeRelationRecord, CodeSymbolRecord,
  DecisionRecord, EntityAliasRecord,
  EntityRecord, EvidenceRecord, ExperimentRunRecord, GraphEdgeRecord, GraphNodeRecord, GraphProjection,
  IntentRevisionRecord, MemorySessionRecord,
  OntologyTermRecord, PlanRevisionRecord, ProjectDocumentRecord, ProjectRecord,
  ProjectSourceEntryRecord, ProjectSourceSnapshot,
} from './contracts.js';
import { normalizeEntityName } from './entities.js';
import { exp } from './expFlags.js';

export interface ProjectGraphSource {
  project: ProjectRecord;
  source_snapshots?: ProjectSourceSnapshot[];
  source_entries: ProjectSourceEntryRecord[];
  documents: ProjectDocumentRecord[];
  plans: PlanRevisionRecord[];
  experiments: ExperimentRunRecord[];
  decisions: DecisionRecord[];
  sessions: MemorySessionRecord[];
  intents: IntentRevisionRecord[];
  entities: EntityRecord[];
  aliases?: EntityAliasRecord[];
  ontology_terms?: OntologyTermRecord[];
  evidence?: EvidenceRecord[];
  assertions: AssertionRecord[];
  symbols: CodeSymbolRecord[];
  code_relations: CodeRelationRecord[];
  catalog_assets?: CatalogAssetRecord[];
  catalog_revisions?: CatalogRevisionRecord[];
}

const twinUrlKey = (value: string): string => identityKey(value) ?? value;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function graphId(kind: string, projectId: string, sourceId: string): string {
  return `${kind}:${projectId}:${hash(sourceId)}`;
}

function canonicalRecord(value: Record<string, unknown> | undefined): string {
  if (!value) return '';
  return JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
}

const REVISION_LABEL_FIELDS = ['title', 'name', 'metric', 'label'];

function catalogLabel(revision: CatalogRevisionRecord): string {
  for (const key of REVISION_LABEL_FIELDS) {
    const value = revision.fields[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return revision.asset_id;
}

const REVISION_REFERENCE_FIELDS: Array<[string, string]> = [
  ['plan_revision_id', 'USES_PLAN'], ['plan_id', 'USES_PLAN'],
  ['task_id', 'IMPLEMENTS_TASK'], ['task_ids', 'IMPLEMENTS_TASK'],
  ['method_revision_id', 'USES_METHOD'], ['method_id', 'USES_METHOD'],
  ['experiment_id', 'BELONGS_TO_EXPERIMENT'], ['attempt_id', 'OBSERVED_IN_ATTEMPT'],
  ['arm_id', 'MEASURES_ARM'], ['parent_arm_id', 'DERIVED_FROM_ARM'],
  ['control_arm_id', 'COMPARES_TO_ARM'], ['parent_ids', 'DERIVED_FROM_PARENT'],
  ['model_id', 'MEASURES_MODEL'], ['feature_ids', 'USES_FEATURE'],
  ['training_period_id', 'TRAINED_DURING'], ['evaluation_policy_id', 'EVALUATED_UNDER'],
  ['checkpoint_id', 'HAS_CHECKPOINT'],
];
const REVISION_SCOPE_FIELDS = ['namespace', 'sport', 'folder', 'model_id'];
const GRAPH_REVISION_FIELDS = new Set([...REVISION_REFERENCE_FIELDS.map(([field]) => field), ...REVISION_SCOPE_FIELDS, ...REVISION_LABEL_FIELDS]);

// The part of a revision's fields the graph reads. Whole fields were 275 MB of JSON in one real project.
export function graphRevisionFields(fields: Record<string, unknown>): Record<string, unknown> {
  let scalars = 0;
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => (
    ['string', 'number', 'boolean'].includes(typeof value) && scalars++ < 12) || GRAPH_REVISION_FIELDS.has(key)));
}

function catalogSummary(revision: CatalogRevisionRecord): string | undefined {
  const values = Object.entries(revision.fields)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .slice(0, 12)
    .map(([key, value]) => `${key}: ${String(value)}`);
  return values.length ? values.join('\n') : undefined;
}

interface SchemaIndex {
  term_keys: Map<string, string>;
  label_keys: Map<string, string>;
}

function termLabels(term: OntologyTermRecord): string[] {
  return [...new Set([term.name, ...term.aliases].map(normalizeEntityName).filter(Boolean))];
}

export function buildSchemaIndex(terms: OntologyTermRecord[]): SchemaIndex {
  const active = terms.filter((term) => term.status === 'active');
  const parent = new Map(active.map((term) => [term.term_id, term.term_id]));
  const find = (termId: string): string => {
    const current = parent.get(termId)!;
    if (current === termId) return current;
    const root = find(current);
    parent.set(termId, root);
    return root;
  };
  const union = (left: string, right: string): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  };
  const owners = new Map<string, string>();
  for (const term of active) {
    for (const label of termLabels(term)) {
      const key = `${term.kind}\0${label}`;
      const owner = owners.get(key);
      if (owner) union(term.term_id, owner);
      else owners.set(key, term.term_id);
    }
  }
  const componentLabels = new Map<string, Set<string>>();
  const componentTerms = new Map<string, OntologyTermRecord[]>();
  for (const term of active) {
    const root = find(term.term_id);
    const labels = componentLabels.get(root) ?? new Set<string>();
    for (const label of termLabels(term)) labels.add(label);
    componentLabels.set(root, labels);
    const members = componentTerms.get(root) ?? [];
    members.push(term);
    componentTerms.set(root, members);
  }
  const termKeys = new Map<string, string>();
  const labelKeys = new Map<string, string>();
  for (const [root, members] of componentTerms) {
    const ordered = [...members].sort((a, b) => Number(Boolean(a.project_id)) - Number(Boolean(b.project_id))
      || b.version - a.version || a.name.localeCompare(b.name));
    const representative = ordered[0];
    const key = `${representative.kind}:${normalizeEntityName(representative.name)}`;
    for (const term of members) termKeys.set(term.term_id, key);
    for (const label of componentLabels.get(root)!) {
      labelKeys.set(`${representative.kind}\0${label}`, key);
    }
  }
  return { term_keys: termKeys, label_keys: labelKeys };
}

export function stableIdentityAliases(entity: EntityRecord, aliases: EntityAliasRecord[]): EntityAliasRecord[] {
  return aliases.filter((alias) => {
    if (alias.status !== 'active') return false;
    if (alias.source === 'explicit') return true;
    const raw = alias.alias.trim();
    if (/^https?:\/\//i.test(raw)) return true;
    if (/^(?:doi:|arxiv:|pmid:|pmcid:|s2:|scholar:|github:|10\.\d{4,9}\/)/i.test(raw)) return true;
    return alias.normalized_alias !== entity.normalized_name
      && !/\s/.test(raw) && raw.length >= 8;
  });
}

export function assertionNode(projectId: string, assertion: AssertionRecord): GraphNodeRecord {
  return {
    node_id: graphId('assertion', projectId, assertion.assertion_id),
    project_id: projectId,
    kind: 'assertion',
    label: assertion.predicate,
    text: [assertion.subject, assertion.predicate, assertion.object,
      assertion.value === undefined ? '' : String(assertion.value), assertion.unit,
      assertion.context ? JSON.stringify(assertion.context) : ''].filter(Boolean).join(' ') || undefined,
    source_id: assertion.assertion_id,
    ...(assertion.context ? { assertion_context: assertion.context } : {}),
  };
}

export function buildGraphProjection(sources: ProjectGraphSource[]): GraphProjection {
  const nodes = new Map<string, GraphNodeRecord>();
  const edges = new Map<string, GraphEdgeRecord>();
  const linkedEntities: Array<{
    project_id: string;
    node_id: string;
    entity: EntityRecord;
    aliases: EntityAliasRecord[];
    schema_key: string;
  }> = [];
  const addNode = (node: GraphNodeRecord): void => {
    if (!nodes.has(node.node_id)) nodes.set(node.node_id, node);
  };
  const addEdge = (
    projectId: string,
    source: string,
    target: string,
    type: string,
    weight = 1,
    options: {
      evidence_ids?: string[];
      qualifiers?: Record<string, string | number | boolean | null>;
      effective_at?: string;
      recorded_at?: string;
    } = {},
  ): void => {
    const evidenceIds = [...new Set(options.evidence_ids ?? [])].sort();
    const edgeId = hash([
      projectId, source, target, type, canonicalRecord(options.qualifiers),
      options.effective_at ?? '', options.recorded_at ?? '', evidenceIds.join('\0'),
    ].join('\0'));
    if (!edges.has(edgeId)) {
      edges.set(edgeId, {
        edge_id: edgeId,
        project_id: projectId,
        source,
        target,
        type,
        weight,
        ...(evidenceIds?.length ? { evidence_ids: evidenceIds } : {}),
        ...(options.qualifiers ? { qualifiers: options.qualifiers } : {}),
        ...(options.effective_at ? { effective_at: options.effective_at } : {}),
        ...(options.recorded_at ? { recorded_at: options.recorded_at } : {}),
      });
    }
  };

  const ontologyTerms = [...new Map(sources.flatMap((source) => source.ontology_terms ?? [])
    .map((term) => [term.term_id, term])).values()];
  const schemaIndex = buildSchemaIndex(ontologyTerms);
  const schemaNodes = new Map<string, string>();
  const ensureSchemaNode = (schemaKey: string): string => {
    const existing = schemaNodes.get(schemaKey);
    if (existing) return existing;
    const node = graphId('schema', 'shared', schemaKey);
    schemaNodes.set(schemaKey, node);
    addNode({
      node_id: node,
      project_id: 'shared',
      kind: 'schema',
      label: schemaKey.slice(schemaKey.indexOf(':') + 1),
      source_id: schemaKey,
    });
    return node;
  };
  const ontologyNodes = new Map<string, string>();
  for (const term of ontologyTerms) {
    const scope = term.project_id ?? 'core';
    const node = graphId('ontology', scope, term.term_id);
    ontologyNodes.set(term.term_id, node);
    addNode({
      node_id: node,
      project_id: scope,
      kind: 'ontology',
      label: term.name,
      text: `${term.kind} v${term.version}`,
      source_id: term.term_id,
    });
    const schemaKey = schemaIndex.term_keys.get(term.term_id)
      ?? `${term.kind}:${normalizeEntityName(term.name)}`;
    addEdge(scope, node, ensureSchemaNode(schemaKey), 'ALIGNS_TO_SCHEMA', 2);
  }
  for (const term of ontologyTerms) {
    const node = ontologyNodes.get(term.term_id)!;
    const prior = term.supersedes_term_id
      ? ontologyNodes.get(term.supersedes_term_id)
      : undefined;
    if (prior) addEdge(term.project_id ?? 'core', node, prior, 'SUPERSEDES_TERM', 2);
  }
  const addInstanceOf = (projectId: string, node: string, type: string): void => {
    const schemaKey = schemaIndex.label_keys.get(`entity_type\0${normalizeEntityName(type)}`);
    if (schemaKey) addEdge(projectId, node, ensureSchemaNode(schemaKey), 'INSTANCE_OF', 2);
  };

  for (const source of sources) {
    const projectId = source.project.project_id;
    const projectNode = graphId('project', projectId, projectId);
    addNode({
      node_id: projectNode,
      project_id: projectId,
      kind: 'project',
      label: source.project.name,
      source_id: projectId,
    });
    addInstanceOf(projectId, projectNode, 'project');
    for (const term of source.ontology_terms ?? []) {
      const termNode = ontologyNodes.get(term.term_id);
      if (termNode && term.status === 'active') {
        addEdge(projectId, projectNode, termNode, 'USES_ONTOLOGY', 1.5);
      }
    }

    const snapshotNodes = new Map<string, string>();
    for (const snapshot of source.source_snapshots ?? []) {
      const node = graphId('snapshot', projectId, snapshot.snapshot_id);
      snapshotNodes.set(snapshot.snapshot_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'snapshot',
        label: snapshot.snapshot_id.slice(0, 12),
        text: `${snapshot.policy} ${snapshot.inventory_digest}`,
        source_id: snapshot.snapshot_id,
      });
      addInstanceOf(projectId, node, 'source_snapshot');
      addEdge(projectId, projectNode, node, 'HAS_SOURCE_SNAPSHOT', 1.5);
    }
    for (const snapshot of source.source_snapshots ?? []) {
      const node = snapshotNodes.get(snapshot.snapshot_id)!;
      const parent = snapshot.parent_snapshot_id
        ? snapshotNodes.get(snapshot.parent_snapshot_id)
        : undefined;
      if (parent) addEdge(projectId, node, parent, 'SUPERSEDES_SNAPSHOT', 2);
    }

    const sourceNodes = new Map<string, string>();
    for (const entry of source.source_entries) {
      const rootNode = graphId('root', projectId, entry.root);
      addNode({
        node_id: rootNode,
        project_id: projectId,
        kind: 'root',
        label: entry.root,
        source_id: entry.root,
      });
      addInstanceOf(projectId, rootNode, 'directory');
      addEdge(projectId, projectNode, rootNode, 'CONTAINS', 1);
      const parts = entry.path.replace(/\\/g, '/').split('/').filter(Boolean);
      let parent = rootNode;
      for (let index = 0; index < parts.length - 1; index++) {
        const directoryPath = parts.slice(0, index + 1).join('/');
        const directoryNode = graphId('directory', projectId, `${entry.root}/${directoryPath}`);
        addNode({
          node_id: directoryNode,
          project_id: projectId,
          kind: 'directory',
          label: parts[index],
          source_id: `${entry.root}/${directoryPath}`,
        });
        addInstanceOf(projectId, directoryNode, 'directory');
        addEdge(projectId, parent, directoryNode, 'CONTAINS', 1);
        parent = directoryNode;
      }
      const sourceNode = graphId('source', projectId, entry.entry_id);
      sourceNodes.set(entry.entry_id, sourceNode);
      addNode({
        node_id: sourceNode,
        project_id: projectId,
        kind: 'source',
        label: `${entry.root}/${entry.path}`,
        text: [entry.kind, entry.experiment_key].filter(Boolean).join(' '),
        url: `surf://projects/${projectId}/files/${entry.entry_id}`,
        source_id: entry.entry_id,
      });
      addInstanceOf(projectId, sourceNode, 'source_file');
      addEdge(projectId, parent, sourceNode, 'CONTAINS', 1);
      const snapshot = snapshotNodes.get(
        entry.updated_snapshot_id ?? source.project.active_source_snapshot_id ?? '',
      );
      if (snapshot) addEdge(projectId, snapshot, sourceNode, 'CONTAINS_ENTRY', 2);
      if (entry.experiment_key) {
        const experimentNode = graphId('experiment', projectId, `group:${entry.experiment_key}`);
        addNode({
          node_id: experimentNode,
          project_id: projectId,
          kind: 'experiment',
          label: posix.basename(entry.experiment_key),
          source_id: entry.experiment_key,
        });
        addInstanceOf(projectId, experimentNode, 'experiment');
        addEdge(projectId, sourceNode, experimentNode, 'PART_OF_EXPERIMENT', 1.5);
      }
    }

    const symbolNodes = new Map<string, string>();
    for (const symbol of source.symbols) {
      const node = graphId('symbol', projectId, symbol.symbol_id);
      symbolNodes.set(symbol.symbol_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'symbol',
        label: symbol.name,
        text: `${symbol.language} ${symbol.kind}`,
        source_id: symbol.symbol_id,
      });
      addInstanceOf(projectId, node, 'code_symbol');
      const file = sourceNodes.get(symbol.source_entry_id);
      if (file) addEdge(projectId, file, node, 'DEFINES', 2);
    }
    for (const relation of source.code_relations) {
      const from = relation.source_symbol_id
        ? symbolNodes.get(relation.source_symbol_id)
        : sourceNodes.get(relation.source_entry_id);
      if (!from) continue;
      let target = relation.target_symbol_id
        ? symbolNodes.get(relation.target_symbol_id)
        : undefined;
      if (!target) {
        target = graphId('entity', projectId, `code:${relation.target_name}`);
        addNode({
          node_id: target,
          project_id: projectId,
          kind: 'entity',
          label: relation.target_name,
          source_id: relation.target_name,
        });
        addInstanceOf(projectId, target, 'code_dependency');
      }
      addEdge(projectId, from, target, relation.kind.toUpperCase(), relation.confidence);
    }

    const documentNodes = new Map<string, string>();
    const twinMode = exp.titleTwin();
    const documentByUrl = new Map<string, string>();
    const documentByTitle = new Map<string, string>();
    for (const document of source.documents) {
      const node = graphId('document', projectId, document.document_id);
      documentNodes.set(document.document_id, node);
      if (twinMode) {
        if (document.url) documentByUrl.set(twinUrlKey(document.url), node);
        if (document.title) documentByTitle.set(normalizeEntityName(document.title), node);
      }
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'document',
        label: document.title,
        text: document.text,
        url: document.url,
        source_id: document.document_id,
      });
      addInstanceOf(projectId, node, 'document');
      addEdge(projectId, projectNode, node, 'HAS_DOCUMENT', 1);
    }

    const planNodes = new Map<string, string>();
    for (const plan of source.plans) {
      const node = graphId('plan', projectId, plan.plan_revision_id);
      planNodes.set(plan.plan_revision_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'plan',
        label: plan.title,
        text: plan.body,
        source_id: plan.plan_revision_id,
      });
      addInstanceOf(projectId, node, 'plan');
      addEdge(projectId, projectNode, node, 'HAS_PLAN', 1.5);
      if (plan.parent_revision_id) {
        addEdge(projectId, node, graphId('plan', projectId, plan.parent_revision_id), 'SUPERSEDES', 2);
      }
    }

    const experimentNodes = new Map<string, string>();
    for (const experiment of source.experiments) {
      const node = graphId('experiment', projectId, experiment.experiment_id);
      experimentNodes.set(experiment.experiment_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'experiment',
        label: experiment.name,
        text: `${experiment.hypothesis} ${experiment.summary ?? ''}`,
        source_id: experiment.experiment_id,
      });
      addInstanceOf(projectId, node, 'experiment');
      addEdge(projectId, projectNode, node, 'HAS_EXPERIMENT', 1.5);
      const plan = planNodes.get(experiment.plan_revision_id);
      if (plan) addEdge(projectId, node, plan, 'USES_PLAN', 2);
    }

    for (const plan of source.plans) {
      if (plan.based_on_experiment_id) {
        const experiment = experimentNodes.get(plan.based_on_experiment_id);
        const node = planNodes.get(plan.plan_revision_id);
        if (experiment && node) addEdge(projectId, node, experiment, 'BASED_ON', 2);
      }
    }

    const decisionNodes = new Map<string, string>();
    for (const decision of source.decisions) {
      const node = graphId('decision', projectId, decision.decision_id);
      decisionNodes.set(decision.decision_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'decision',
        label: decision.title,
        text: decision.summary,
        source_id: decision.decision_id,
      });
      addInstanceOf(projectId, node, 'decision');
      addEdge(projectId, projectNode, node, 'HAS_DECISION', 1.5);
      if (decision.plan_revision_id && planNodes.has(decision.plan_revision_id)) {
        addEdge(projectId, node, planNodes.get(decision.plan_revision_id)!, 'DECIDES_PLAN', 2);
      }
      if (decision.experiment_id && experimentNodes.has(decision.experiment_id)) {
        addEdge(projectId, node, experimentNodes.get(decision.experiment_id)!, 'DECIDES_EXPERIMENT', 2);
      }
    }

    const evidenceNodes = new Map<string, string>();
    for (const evidence of source.evidence ?? []) {
      const node = graphId('evidence', projectId, evidence.evidence_id);
      evidenceNodes.set(evidence.evidence_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'evidence',
        label: evidence.locator ?? evidence.source_type,
        text: evidence.quote,
        source_id: evidence.evidence_id,
      });
      addInstanceOf(projectId, node, 'evidence');
      const sourceNode = evidence.source_type === 'document'
        ? documentNodes.get(evidence.source_id)
        : evidence.source_type === 'source'
          ? sourceNodes.get(evidence.source_id)
          : evidence.source_type === 'experiment'
            ? experimentNodes.get(evidence.source_id)
            : evidence.source_type === 'decision'
              ? decisionNodes.get(evidence.source_id)
              : undefined;
      if (sourceNode) addEdge(projectId, node, sourceNode, 'DERIVED_FROM', 2);
    }

    const sessionNodes = new Map<string, string>();
    for (const session of source.sessions) {
      const node = graphId('session', projectId, session.memory_handle);
      sessionNodes.set(session.memory_handle, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'session',
        label: session.memory_handle.slice(0, 8),
        source_id: session.memory_handle,
      });
      addInstanceOf(projectId, node, 'session');
      addEdge(projectId, projectNode, node, 'HAS_SESSION', 1);
    }
    for (const intent of source.intents) {
      const node = graphId('intent', projectId, intent.intent_revision_id);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'intent',
        label: intent.intent.slice(0, 120),
        text: intent.intent,
        source_id: intent.intent_revision_id,
      });
      addInstanceOf(projectId, node, 'intent');
      const session = sessionNodes.get(intent.memory_handle);
      if (session) addEdge(projectId, session, node, 'HAS_INTENT', 1.5);
    }

    const catalogAssetNodes = new Map<string, string>();
    const catalogRevisionNodes = new Map<string, string>();
    for (const asset of source.catalog_assets ?? []) {
      const node = graphId('catalog_asset', projectId, asset.asset_id);
      catalogAssetNodes.set(asset.asset_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'catalog_asset',
        label: asset.asset_id,
        text: `${asset.kind} ${asset.status} ${asset.access_tier}`,
        source_id: asset.asset_id,
        record_id: asset.asset_id,
      });
      addEdge(projectId, projectNode, node, 'HAS_CATALOG_RECORD', 1);
    }
    for (const evidence of source.evidence ?? []) {
      const target = evidence.source_type === 'catalog' ? catalogAssetNodes.get(evidence.source_id) : undefined;
      const node = evidenceNodes.get(evidence.evidence_id);
      if (target && node) addEdge(projectId, node, target, 'DERIVED_FROM', 2);
    }
    for (const revision of source.catalog_revisions ?? []) {
      const node = graphId('catalog_revision', projectId, revision.revision_id);
      catalogRevisionNodes.set(revision.revision_id, node);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: revision.kind,
        label: catalogLabel(revision),
        text: catalogSummary(revision),
        source_id: revision.revision_id,
        record_id: revision.asset_id,
        revision_id: revision.revision_id,
        search_scope: Object.fromEntries(REVISION_SCOPE_FIELDS
          .filter(key => revision.fields[key] !== undefined).map(key => [key, revision.fields[key]])),
      });
      addInstanceOf(projectId, node, revision.kind);
    }
    const resolveCatalogReference = (value: string): string => {
      const resolved = catalogRevisionNodes.get(value)
        ?? catalogAssetNodes.get(value)
        ?? planNodes.get(value)
        ?? experimentNodes.get(value)
        ?? decisionNodes.get(value)
        ?? sessionNodes.get(value);
      if (resolved) return resolved;
      const node = graphId('catalog_asset', projectId, value);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'catalog_asset',
        label: value,
        source_id: value,
      });
      return node;
    };
    for (const revision of source.catalog_revisions ?? []) {
      const revisionNode = catalogRevisionNodes.get(revision.revision_id)!;
      const assetNode = catalogAssetNodes.get(revision.asset_id)
        ?? resolveCatalogReference(revision.asset_id);
      const temporal = {
        evidence_ids: revision.evidence_ids,
        effective_at: revision.effective_at,
        recorded_at: revision.recorded_at,
      };
      addEdge(projectId, assetNode, revisionNode, 'HAS_REVISION', 2, {
        ...temporal,
        qualifiers: {
          revision: revision.revision,
          operation: revision.operation,
        },
      });
      const asset = (source.catalog_assets ?? []).find((item) => item.asset_id === revision.asset_id);
      if (asset?.current_revision_id === revision.revision_id) {
        addEdge(projectId, assetNode, revisionNode, 'CURRENT_REVISION', 2, temporal);
      }
      if (revision.parent_revision_id) {
        addEdge(
          projectId,
          revisionNode,
          resolveCatalogReference(revision.parent_revision_id),
          'SUPERSEDES_REVISION',
          2,
          temporal,
        );
      }
      for (const [field, relation] of REVISION_REFERENCE_FIELDS) {
        const raw = revision.fields[field];
        const values = Array.isArray(raw) ? raw : [raw];
        for (const value of values) {
          if (typeof value !== 'string' || !value.trim()) continue;
          addEdge(projectId, revisionNode, resolveCatalogReference(value), relation, 2, {
            ...temporal,
            qualifiers: { field },
          });
        }
      }
      for (const evidenceId of revision.evidence_ids) {
        let evidenceNode = evidenceNodes.get(evidenceId);
        if (!evidenceNode) {
          evidenceNode = graphId('evidence', projectId, evidenceId);
          evidenceNodes.set(evidenceId, evidenceNode);
          addNode({
            node_id: evidenceNode,
            project_id: projectId,
            kind: 'evidence',
            label: evidenceId,
            source_id: evidenceId,
          });
        }
        addEdge(projectId, revisionNode, evidenceNode, 'SUPPORTED_BY', 2, {
          evidence_ids: [evidenceId],
          effective_at: revision.effective_at,
          recorded_at: revision.recorded_at,
        });
      }
      if (revision.artifact_manifest_id) {
        const manifestNode = graphId('artifact', projectId, `manifest:${revision.artifact_manifest_id}`);
        addNode({
          node_id: manifestNode,
          project_id: projectId,
          kind: 'artifact',
          label: `Artifact manifest (${revision.artifact_reference_count ?? 0})`,
          text: 'content-addressed artifact manifest',
          source_id: revision.artifact_manifest_id,
        });
        addInstanceOf(projectId, manifestNode, 'artifact');
        addEdge(projectId, revisionNode, manifestNode, 'REFERENCES_ARTIFACT_MANIFEST', 2, {
          ...temporal,
          qualifiers: { reference_count: revision.artifact_reference_count ?? 0 },
        });
      }
      for (const artifact of revision.artifact_references) {
        const artifactNode = graphId('artifact', projectId, artifact.artifact_id);
        addNode({
          node_id: artifactNode,
          project_id: projectId,
          kind: 'artifact',
          label: artifact.member ?? artifact.path ?? artifact.artifact_id,
          text: [artifact.role, artifact.media_type, artifact.verification].filter(Boolean).join(' '),
          source_id: artifact.artifact_id,
        });
        addInstanceOf(projectId, artifactNode, 'artifact');
        const qualifiers = Object.fromEntries(Object.entries({
          role: artifact.role,
          verification: artifact.verification,
          available: artifact.available,
          size: artifact.size,
          media_type: artifact.media_type,
        }).filter(([, value]) => value !== undefined)) as Record<string, string | number | boolean | null>;
        addEdge(projectId, revisionNode, artifactNode, 'REFERENCES_ARTIFACT', 2, {
          ...temporal,
          qualifiers,
        });
      }
    }

    const entityNodes = new Map<string, string>();
    const nameToEntity = new Map<string, string>();
    const aliasesByEntity = new Map<string, EntityAliasRecord[]>();
    for (const alias of source.aliases ?? []) {
      const aliases = aliasesByEntity.get(alias.entity_id) ?? [];
      aliases.push(alias);
      aliasesByEntity.set(alias.entity_id, aliases);
    }
    for (const entity of source.entities.filter((row) => row.status !== 'merged')) {
      const twin = twinMode ? ((aliasesByEntity.get(entity.entity_id) ?? [])
        .map(alias => /^https?:\/\//i.test(alias.alias) ? documentByUrl.get(twinUrlKey(alias.alias)) : undefined)
        .find(Boolean) ?? documentByTitle.get(normalizeEntityName(entity.canonical_name))) : undefined;
      if (twin && twinMode === 'fold') {
        entityNodes.set(entity.entity_id, twin);
        nameToEntity.set(entity.normalized_name, twin);
        continue;
      }
      const node = graphId('entity', projectId, entity.entity_id);
      entityNodes.set(entity.entity_id, node);
      nameToEntity.set(entity.normalized_name, node);
      if (twin) addEdge(projectId, node, twin, 'SAME_AS', 2);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'entity',
        label: entity.canonical_name,
        source_id: entity.entity_id,
      });
      addEdge(projectId, projectNode, node, 'HAS_ENTITY', 1);
      const kind = normalizeEntityName(entity.kind);
      const schemaKey = schemaIndex.label_keys.get(`entity_type\0${kind}`)
        ?? `entity_type:${kind}`;
      addEdge(projectId, node, ensureSchemaNode(schemaKey), 'INSTANCE_OF', 2);
      linkedEntities.push({
        project_id: projectId,
        node_id: node,
        entity,
        aliases: aliasesByEntity.get(entity.entity_id) ?? [],
        schema_key: schemaKey,
      });
    }

    const resolveEntityNode = (value: string): string => {
      const direct = entityNodes.get(value) ?? nameToEntity.get(normalizeEntityName(value));
      if (direct) return direct;
      const node = graphId('entity', projectId, `unresolved:${value}`);
      addNode({
        node_id: node,
        project_id: projectId,
        kind: 'entity',
        label: value,
        source_id: value,
      });
      return node;
    };
    for (const assertion of source.assertions) {
      const { node_id: node } = assertionNode(projectId, assertion);
      addNode(assertionNode(projectId, assertion));
      addInstanceOf(projectId, node, 'assertion');
      addEdge(projectId, resolveEntityNode(assertion.subject), node, 'ASSERTS', 2, {
        evidence_ids: assertion.evidence_ids,
        effective_at: assertion.valid_from,
        recorded_at: assertion.recorded_at,
      });
      if (assertion.object !== undefined) {
        addEdge(projectId, node, resolveEntityNode(assertion.object), assertion.predicate, 2, {
          evidence_ids: assertion.evidence_ids,
          effective_at: assertion.valid_from,
          recorded_at: assertion.recorded_at,
        });
      }
      for (const evidenceId of assertion.evidence_ids) {
        const evidence = evidenceNodes.get(evidenceId);
        if (evidence) addEdge(projectId, node, evidence, 'SUPPORTED_BY', 2, {
          evidence_ids: [evidenceId],
          effective_at: assertion.valid_from,
          recorded_at: assertion.recorded_at,
        });
      }
      const predicate = normalizeEntityName(assertion.predicate);
      const schemaKey = schemaIndex.label_keys.get(`relation\0${predicate}`)
        ?? `relation:${predicate}`;
      addEdge(projectId, node, ensureSchemaNode(schemaKey), 'USES_RELATION', 1.5);
      addEdge(projectId, projectNode, node, 'HAS_ASSERTION', 1);
    }
  }

  const identityGroups = new Map<string, typeof linkedEntities>();
  for (const linked of linkedEntities) {
    const aliases = stableIdentityAliases(linked.entity, linked.aliases);
    for (const alias of aliases) {
      const key = `${linked.schema_key}\0${alias.normalized_alias}`;
      const group = identityGroups.get(key) ?? [];
      group.push(linked);
      identityGroups.set(key, group);
    }
  }
  const linkedSignatures = new Set<string>();
  for (const [key, group] of [...identityGroups].sort(([a], [b]) => a.localeCompare(b))) {
    const byProject = new Map<string, typeof linkedEntities>();
    for (const linked of group) {
      const members = byProject.get(linked.project_id) ?? [];
      if (!members.some((member) => member.node_id === linked.node_id)) members.push(linked);
      byProject.set(linked.project_id, members);
    }
    if (byProject.size < 2 || [...byProject.values()].some((members) => members.length !== 1)) continue;
    const members = [...byProject.values()].map(([member]) => member)
      .sort((a, b) => a.node_id.localeCompare(b.node_id));
    const signature = members.map((member) => member.node_id).join('\0');
    if (linkedSignatures.has(signature)) continue;
    linkedSignatures.add(signature);
    const alias = key.slice(key.indexOf('\0') + 1);
    const node = graphId('identity', 'shared', key);
    addNode({
      node_id: node,
      project_id: 'shared',
      kind: 'identity',
      label: alias,
      text: members[0].schema_key,
      source_id: key,
    });
    for (const member of members) {
      addEdge(member.project_id, member.node_id, node, 'IDENTITY_LINK', 3);
    }
  }

  const sortedNodes = [...nodes.values()].sort((a, b) => a.node_id.localeCompare(b.node_id));
  const sortedEdges = [...edges.values()].sort((a, b) => a.edge_id.localeCompare(b.edge_id));
  const sourceVersions = Object.fromEntries(sources.map((source) => [
    source.project.project_id,
    source.project.graph_dirty_at ?? source.project.updated_at,
  ]).sort(([a], [b]) => a.localeCompare(b)));
  const sourceHash = createHash('sha256').update(JSON.stringify({
    storage: 'content-addressed-artifact-v3',
    analysis: 'louvain-validated-v3',
    source_versions: sourceVersions,
    ...(exp.recordText() ? { record_text: true } : {}),
    nodes: sortedNodes.map((node) => [
      node.node_id, node.kind, node.label, node.text, node.url, node.source_id,
    ]),
    edges: sortedEdges.map((edge) => [
      edge.edge_id, edge.source, edge.target, edge.type, edge.weight, edge.evidence_ids,
      edge.qualifiers, edge.effective_at, edge.recorded_at,
    ]),
  })).digest('hex');
  return {
    projection_id: `graph-${sourceHash.slice(0, 24)}`,
    schema_version: 'graph-v3',
    source_hash: sourceHash,
    source_versions: sourceVersions,
    project_ids: sources.map((source) => source.project.project_id).sort(),
    nodes: sortedNodes,
    edges: sortedEdges,
  };
}
