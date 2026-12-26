// ✅ NEW (PERF) — reuse already-downloaded media docs instead of downloading
// the same sites again. pickProjected gives the same result as a MongoDB
// inclusion projection (document key order kept), as a deep copy.

// "a b.c b.d" → { a: true, b: { c: true, d: true } }
const projectionTree = (projection) => {
  const tree = {};
  String(projection).split(/\s+/).filter(Boolean).forEach((p) => {
    const parts = p.split(".");
    let node = tree;
    parts.forEach((k, i) => {
      if (i === parts.length - 1) node[k] = true;
      else {
        if (node[k] === true) return;
        node[k] = node[k] || {};
        node = node[k];
      }
    });
  });
  return tree;
};

// deep copy of a lean value (ObjectId / Buffer / other BSON values shared — immutable)
const cloneLeanValue = (v) => {
  if (Array.isArray(v)) return v.map(cloneLeanValue);
  if (v instanceof Date) return new Date(v.getTime());
  if (!v || typeof v !== "object" || v._bsontype || Buffer.isBuffer(v)) return v;
  const out = {};
  Object.keys(v).forEach((k) => { out[k] = cloneLeanValue(v[k]); });
  return out;
};

const pickProjected = (value, tree) => {
  if (Array.isArray(value)) return value.map((x) => pickProjected(x, tree)).filter((x) => x !== undefined);
  if (!value || typeof value !== "object" || value instanceof Date || value._bsontype) return undefined;
  const out = {};
  Object.keys(value).forEach((k) => {
    const t = tree[k];
    if (!t) return;
    if (t === true) out[k] = cloneLeanValue(value[k]);
    else {
      const sub = pickProjected(value[k], t);
      if (sub !== undefined) out[k] = sub;
    }
  });
  return out;
};

// projection string → object for Model.hydrate ({ _id: 1, a: 1, "b.c": 1 });
// _id must be listed for hydrate (a find includes it by default)
const projectionObject = (projection) => ({
  _id: 1,
  ...Object.fromEntries(String(projection).split(/\s+/).filter(Boolean).map((p) => [p, 1])),
});

/**
 * Same docs / order / fields as Model.find(filter, projection)[.sort().skip().limit()]
 * but the data is taken from baseDocs (already downloaded lean docs holding
 * at least `projection`'s fields); only ids are queried. Docs not in baseDocs
 * are fetched with the original projection.
 * hydrate: true → mongoose documents (as a non-lean find), else lean objects.
 */
const findFromBaseDocs = async (Model, filter, projection, baseDocs, { sort, skip, limit, hydrate = false } = {}) => {
  let q = Model.find(filter).select("_id");
  if (sort) q = q.sort(sort);
  if (skip) q = q.skip(skip);
  if (limit) q = q.limit(limit);
  const ids = await q.lean();
  const tree = { _id: true, ...projectionTree(projection) };
  const baseById = new Map(baseDocs.map((d) => [String(d._id), d]));
  const missing = ids.map((d) => d._id).filter((id) => !baseById.has(String(id)));
  let missingById = new Map();
  if (missing.length) {
    const q2 = Model.find({ _id: { $in: missing } }).select(projection);
    missingById = new Map((hydrate ? await q2 : await q2.lean()).map((d) => [String(d._id), d]));
  }
  const projObj = hydrate ? projectionObject(projection) : null;
  return ids
    .map((d) => {
      const k = String(d._id);
      if (!baseById.has(k)) return missingById.get(k);
      const obj = pickProjected(baseById.get(k), tree);
      return hydrate ? Model.hydrate(obj, projObj) : obj;
    })
    .filter(Boolean);
};

module.exports = { projectionTree, cloneLeanValue, pickProjected, projectionObject, findFromBaseDocs };
