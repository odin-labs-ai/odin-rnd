// MongoDB Atlas / Atlas Local adapter: a NEW, uniquely named scratch database with ONE vectorSearch index
// (vector + filter on `probe`). probe() runs an exact $vectorSearch filtered on the probe id, so a hit means
// the document went through the search index (mongot), not through the primary store.
// The adapter never removes anything: the report names the scratch database, and cleanup belongs to whoever
// owns the cluster (stop a throwaway container, or remove the database by hand; README §Cleanup).
// Lag is timed from the server's acknowledgement of each insert, so an unacknowledged write concern (w=0) is
// refused at setup and every insert result must carry acknowledged: true.
// The driver is imported lazily (loadDriver; the unit tests inject a fake) so the unit tests need no dependency installed.
const ACK = 'the server did not acknowledge the insert; the meter times lag from the acknowledgement, so it needs an acknowledged write concern (w=1 or majority)';
export function atlasVectorAdapter({ uri, dims, indexReadyTimeoutMs = 600000, dbName = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`, loadDriver = () => import('mongodb') }) {
  if (!/^[A-Za-z0-9_]{1,63}$/.test(dbName)) throw new Error('scratch database name must be [A-Za-z0-9_]');
  let client;
  let coll;
  let created = null; // set only once THIS run has written into the (previously empty) database
  const INDEX = 'settle_meter_idx';
  return {
    name: 'atlas-vectorSearch',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    get createdScratch() { return created; },
    async setup() {
      const { MongoClient } = await loadDriver();
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
      await client.connect();
      const existing = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
      if (existing.length) throw new Error(`database ${dbName} already has collections; the meter only writes into a new scratch database`);
      coll = client.db(dbName).collection('probes');
      const w = coll.writeConcern?.w;
      if (w === 0 || w === '0') throw new Error(`refused: the connection asks for unacknowledged writes (w=0). ${ACK}`);
      const seeded = await coll.insertOne({ probe: -1, embedding: Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)) });
      created = { database: dbName }; // the database had no collections, so what is in it now came from this run
      if (seeded?.acknowledged !== true) throw new Error(ACK);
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
      const r = await coll.insertOne({ probe: id, embedding: vector });
      if (r?.acknowledged !== true) throw new Error(ACK); // before the meter starts the timer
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
