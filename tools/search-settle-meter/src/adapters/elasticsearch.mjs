// Elasticsearch target: dense_vector (hnsw, cosine) + the knn search option filtered on the probe id. The shared
// implementation, the refresh semantics and the teardown rules are in ./es-family.mjs.
import { dimsProblemFor, esFamilyAdapter, FLAVORS } from './es-family.mjs';

export const MAX_DIMS = FLAVORS.elasticsearch.maxDims; // 4096, see the doc URL in ./es-family.mjs
export const dimsProblem = (dims) => dimsProblemFor('elasticsearch', dims);
export const elasticsearchAdapter = (opts) => esFamilyAdapter('elasticsearch', opts);
