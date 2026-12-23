export type * from './service/types.js';
export { tuneLocalQueries } from './service/queries.js';
import { ServiceOperations } from './service/operations.js';

// One service class in layers. Each layer uses only the ones before it:
// core, jobs, graphs, indexing, indexJobs, catalog, projects, knowledge, research, sources, then search
// (searchReads, searchGraph, searchWords, searchLanes, rerank, search), capture, operations.
export class ResearchService extends ServiceOperations {}
