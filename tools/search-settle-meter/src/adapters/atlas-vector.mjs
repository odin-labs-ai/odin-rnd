// MongoDB Atlas / Atlas Local adapter: a NEW, uniquely named scratch database with ONE vectorSearch index
// (vector + filter on `probe`). probe() runs an exact $vectorSearch filtered on the probe id, so a hit means
// the document went through the search index (mongot), not through the primary store.
// The adapter never removes anything: the report names the scratch collection this run claimed, and cleanup
// belongs to whoever owns the cluster (stop a throwaway container, or remove that collection by hand; README §Cleanup).
// Lag is timed from the server's acknowledgement of each insert, so an unacknowledged write concern (w=0) is
// refused at setup and every insert result must carry acknowledged: true.
// A driver error is reported by class and code only (src/errors.mjs): its message can quote the host or user.
// Setup deadlines: the scratch check, the claiming createCollection and each index-status read carry the driver's maxTimeMS (a
// SERVER-side limit; the pinned driver 7.9.1 marks the client-side timeoutMS "has no effect", and createSearchIndex
// takes no options). A server that stops answering altogether is cut off by the meter's setup deadline
// (src/meter.mjs, 11 minutes), after which teardown closes the client.
// The driver is imported lazily (loadDriver; the unit tests inject a fake) so the unit tests need no dependency installed.
import { randomUUID } from 'node:crypto';
import { MeterError, driverFailure } from '../errors.mjs';

const ACK = 'the server did not acknowledge the insert; the meter times lag from the acknowledgement, so it needs an acknowledged write concern (w=1 or majority)';
// The most dimensions Atlas Vector Search documents for a `vector` field's numDimensions.
export const MAX_DIMS = 8192;
// null when `dims` is usable here, else the refusal; the constructor and the CLI's --help path both use it.
export const dimsProblem = (dims) => (Number.isInteger(dims) && dims >= 1 && dims <= MAX_DIMS ? null : `--dims for atlas must be an integer from 1 to ${MAX_DIMS} (the most Atlas Vector Search documents for numDimensions)`);
export function atlasVectorAdapter({ uri, dims, indexReadyTimeoutMs = 600000, dbName = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`, loadDriver = () => import('mongodb'), setupStepTimeoutMs = 30000 }) {
  if (!/^[A-Za-z0-9_]{1,63}$/.test(dbName)) throw new Error('scratch database name must be [A-Za-z0-9_]');
  if (dimsProblem(dims)) throw new Error(dimsProblem(dims));
  let client;
  let coll;
  let created = null; // set only once THIS run's createCollection of the probes collection succeeded
  const INDEX = 'settle_meter_idx';
  // A random id for THIS run (not derived from dbName): two runs racing for the same database name never submit
  // identical createCollection options, so a server that accepts a repeated create with identical options still
  // refuses the second run.
  const CLAIM_FIELD = `settle_meter_run_${randomUUID().replace(/-/g, '')}`;
  async function init() {
    if (client) return;
    let MongoClient;
    try { ({ MongoClient } = await loadDriver()); } catch (e) { throw driverFailure('atlas', 'driver load', e); }
    try { client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 }); } catch (e) { throw driverFailure('atlas', 'connection-string parse', e); }
  }
  return {
    name: 'atlas-vectorSearch',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    get createdScratch() { return created; },
    // Loads the driver and constructs the client, which parses the connection string; opens no connection. The CLI
    // calls it before claiming the report file, so a string the driver rejects never costs an existing report.
    init,
    async setup() {
      try {
        await init();
        await client.connect();
        const existing = await client.db(dbName).listCollections({}, { nameOnly: true, maxTimeMS: setupStepTimeoutMs }).toArray();
        if (existing.length) throw new MeterError(`database ${dbName} already has collections; the meter only writes into a new scratch database`);
        const w = client.db(dbName).collection('probes').writeConcern?.w;
        if (w === 0 || w === '0') throw new MeterError(`refused: the connection asks for unacknowledged writes (w=0). ${ACK}`);
        // The claim: an explicit create of the probes collection, which the server refuses (NamespaceExists, code 48)
        // when the collection already exists, e.g. created by another client after the check above. The options carry
        // this run's own validator (with validation off, so it checks nothing), so they can never be identical to an
        // existing collection's: a server that accepts a repeated create with identical options still refuses this one.
        // Named before the create is sent, as not confirmed: a create the server carried out but whose reply was lost
        // still leaves the name in the report, for inspection only. The server's "already exists" (code 48) clears it.
        created = { collection: `${dbName}.probes`, creation: 'not confirmed' };
        try {
          coll = await client.db(dbName).createCollection('probes', {
            validator: { [CLAIM_FIELD]: { $exists: false } }, validationLevel: 'off', maxTimeMS: setupStepTimeoutMs,
          });
        } catch (e) {
          if (e?.code === 48) { created = null; throw new MeterError(`collection ${dbName}.probes already exists (another client or run created it); the meter only writes into a new scratch collection`); }
          throw e;
        }
        created = { collection: `${dbName}.probes` }; // the create succeeded: the probes collection is this run's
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
          const [idx] = await coll.listSearchIndexes(INDEX, { maxTimeMS: setupStepTimeoutMs }).toArray();
          if (idx?.queryable) break;
          if (Date.now() - t0 > indexReadyTimeoutMs) throw new MeterError(`search index not queryable after ${indexReadyTimeoutMs} ms`);
          await new Promise((r) => setTimeout(r, 500));
        }
        const indexReadyMs = Date.now() - t0; // before the version query, which is not part of the index build
        const build = await client.db('admin').command({ buildInfo: 1 }).catch(() => null);
        return { indexReadyMs, details: { serverVersion: build?.version ?? 'unknown' } }; // report.scratch names the claimed collection
      } catch (e) { throw driverFailure('atlas', 'setup', e); }
    },
    async write(id, vector) {
      let r;
      try { r = await coll.insertOne({ probe: id, embedding: vector }); } catch (e) { throw driverFailure('atlas', 'write', e); }
      if (r?.acknowledged !== true) throw new MeterError(ACK); // before the meter starts the timer
    },
    async probe(id, vector) {
      try {
        const r = await coll.aggregate([
          { $vectorSearch: { index: INDEX, path: 'embedding', queryVector: vector, filter: { probe: { $eq: id } }, exact: true, limit: 1 } },
          { $project: { _id: 0, probe: 1 } },
        ]).toArray();
        return r.length === 1 && r[0].probe === id;
      } catch (e) { throw driverFailure('atlas', 'search', e); }
    },
    async teardown() {
      // A close that fails is reported (the meter then calls the run an error), never swallowed.
      if (client) {
        try { await client.close(); } catch (e) { throw driverFailure('atlas', 'teardown', e); }
      }
    },
  };
}
