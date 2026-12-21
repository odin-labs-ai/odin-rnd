// OpenSearch target: an index.knn index with a knn_vector (method hnsw, engine lucene, space_type cosinesimil) + a knn
// query with a term filter on the probe id. The shared implementation, the refresh semantics and the teardown rules
// are in ./es-family.mjs.
import { dimsProblemFor, esFamilyAdapter, FLAVORS } from './es-family.mjs';

export const MAX_DIMS = FLAVORS.opensearch.maxDims; // 16000, see the doc URLs in ./es-family.mjs
export const dimsProblem = (dims) => dimsProblemFor('opensearch', dims);
export const opensearchAdapter = (opts) => esFamilyAdapter('opensearch', opts);
