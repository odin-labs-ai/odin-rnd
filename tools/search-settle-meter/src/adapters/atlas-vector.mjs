// MongoDB Atlas / Atlas Local adapter: a NEW, uniquely named scratch database with ONE vectorSearch index
// (vector + filter on `probe`). probe() runs an exact $vectorSearch filtered on the probe id, so a hit means
// the document went through the search index (mongot), not through the primary store.
// The adapter never removes anything: the report names the scratch database, and cleanup belongs to whoever
// owns the cluster (stop a throwaway container, or remove the database by hand; README §Cleanup).
// The driver is imported lazily so the unit tests need no dependency installed.
export function atlasVectorAdapter({ uri, dims, indexReadyTimeoutMs = 600000, dbName = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}` }) {
  if (!/^[A-Za-z0-9_]{1,63}$/.test(dbName)) throw new Error('scratch database name must be [A-Za-z0-9_]');
  let client;
  let coll;
  const INDEX = 'settle_meter_idx';
  return {
    name: 'atlas-vectorSearch',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    scratch: { database: dbName },
    async setup() {
      const { MongoClient } = await import('mongodb');
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
      await client.connect();
      const existing = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
      if (existing.length) throw new Error(`database ${dbName} already has collections; the meter only writes into a new scratch database`);
      coll = client.db(dbName).collection('probes');
      await coll.insertOne({ probe: -1, embedding: Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)) });
      const t0 = Date.now();
      await coll.createSearchIndex({
        name: INDEX,
        type: 'vectorSearch',
        definition: { fields: [
          { type: 'vector', path: 'embedding', numDimensions: dims, similarity: 'cosine' },
          { type: 'filter', path: 'probe' },
        ] },
      });
      for (;;) {
        const [idx] = await coll.listSearchIndexes(INDEX).toArray();
        if (idx?.queryable) break;
        if (Date.now() - t0 > indexReadyTimeoutMs) throw new Error(`search index not queryable after ${indexReadyTimeoutMs} ms`);
        await new Promise((r) => setTimeout(r, 500));
      }
      const build = await client.db('admin').command({ buildInfo: 1 }).catch(() => null);
      return { indexReadyMs: Date.now() - t0, details: { serverVersion: build?.version ?? 'unknown', scratchDatabase: dbName } };
    },
    async write(id, vector) {
      await coll.insertOne({ probe: id, embedding: vector });
    },
    async probe(id, vector) {
      const r = await coll.aggregate([
        { $vectorSearch: { index: INDEX, path: 'embedding', queryVector: vector, filter: { probe: { $eq: id } }, exact: true, limit: 1 } },
        { $project: { _id: 0, probe: 1 } },
      ]).toArray();
      return r.length === 1 && r[0].probe === id;
    },
    async teardown() {
      if (client) await client.close().catch(() => {});
    },
  };
}
