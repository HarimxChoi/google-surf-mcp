export * from './store/common.js';
import { SearchStore } from './store/search.js';

// One database class in layers. Each layer uses only the ones before it:
// base, projects, catalog, knowledge, jobs, sources, graphs, retrieval, search.
export class ResearchStore extends SearchStore {}
