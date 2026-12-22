const https = require("https");

const GCC_BASE_URL =
  process.env.GCC_ARCGIS_URL ||
  "https://gisgcc.chennaicorporation.gov.in/server/rest/services/GCCDepts/EDPMobile2025/FeatureServer/0/query";

const DEFAULT_CACHE_TTL_MS = (parseInt(process.env.GCC_CACHE_TTL_MINUTES, 10) || 60) * 60 * 1000;
const REQUEST_TIMEOUT_MS = parseInt(process.env.GCC_TIMEOUT_MS, 10) || 10000;

// Simple in-memory cache
const cacheMap = new Map();

function getCached(key) {
  const cached = cacheMap.get(key);
  if (cached && Date.now() - cached.timestamp < DEFAULT_CACHE_TTL_MS) {
    return cached.data;
  }
  cacheMap.delete(key);
  return null;
}

function setCache(key, data) {
  cacheMap.set(key, { timestamp: Date.now(), data });
}

/**
 * Escapes single quotes for SQL WHERE clause in ArcGIS REST API.
 */
function escapeSql(str) {
  if (str === undefined || str === null) return "";
  return String(str).replace(/'/g, "''").trim();
}

/**
 * Normalizes zone input. e.g. "Zone 09" or "9" -> "09".
 */
function normalizeZoneCode(zoneStr) {
  if (!zoneStr) return "";
  let val = String(zoneStr).trim();
  if (/^zone\s+/i.test(val)) {
    val = val.replace(/^zone\s+/i, "").trim();
  }
  if (/^\d+$/.test(val)) {
    return val.padStart(2, "0");
  }
  return val;
}

/**
 * Normalizes ward input. e.g. "Ward 109" -> "109".
 */
function normalizeWardCode(wardStr) {
  if (!wardStr) return "";
  let val = String(wardStr).trim();
  if (/^ward\s+/i.test(val)) {
    val = val.replace(/^ward\s+/i, "").trim();
  }
  return val;
}

/**
 * Queries the GCC ArcGIS REST service with pagination support and timeouts.
 */
async function queryArcGIS({ where, outFields, orderByFields, offset = 0, limit = 1000 }) {
  let allFeatures = [];
  let currentOffset = offset;

  while (true) {
    const params = new URLSearchParams({
      where: where || "1=1",
      outFields: outFields || "*",
      returnDistinctValues: "true",
      returnGeometry: "false",
      f: "json",
      resultOffset: String(currentOffset),
      resultRecordCount: String(limit),
    });

    if (orderByFields) {
      params.append("orderByFields", orderByFields);
    }

    const requestUrl = `${GCC_BASE_URL}?${params.toString()}`;

    const data = await new Promise((resolve, reject) => {
      const req = https.get(requestUrl, (res) => {
        let rawData = "";
        res.on("data", (chunk) => (rawData += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(rawData));
          } catch (err) {
            reject(new Error("Invalid JSON response from ArcGIS server"));
          }
        });
      });

      req.on("error", (err) => reject(err));
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.destroy();
        reject(new Error("Request timeout fetching data from ArcGIS server"));
      });
    });

    if (data.error) {
      console.error("[GCC ArcGIS Error]", data.error);
      throw new Error(data.error.message || "ArcGIS query error");
    }

    const features = data.features || [];
    allFeatures = allFeatures.concat(features);

    if (data.exceededTransferLimit && features.length > 0) {
      currentOffset += features.length;
    } else {
      break;
    }
  }

  return allFeatures;
}

/**
 * GET /api/location/zones
 */
exports.getZones = async (req, res) => {
  try {
    const cacheKey = "zones";
    const cached = getCached(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    const features = await queryArcGIS({
      where: "new_zone IS NOT NULL AND new_zone <> ''",
      outFields: "new_zone",
      orderByFields: "new_zone",
    });

    const zoneMap = new Map();

    features.forEach((f) => {
      const rawZone = f.attributes?.new_zone;
      if (!rawZone) return;
      const cleanZone = String(rawZone).trim();
      if (!cleanZone) return;

      const code = normalizeZoneCode(cleanZone);
      const name = cleanZone.toLowerCase().startsWith("zone")
        ? cleanZone
        : `Zone ${code}`;

      if (!zoneMap.has(code)) {
        zoneMap.set(code, {
          code: code,
          name: name,
          display_name: name,
          raw: cleanZone,
        });
      }
    });

    const zones = Array.from(zoneMap.values()).sort((a, b) => {
      const numA = parseInt(a.code, 10);
      const numB = parseInt(b.code, 10);
      if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
      return a.code.localeCompare(b.code);
    });

    setCache(cacheKey, zones);
    return res.json({ success: true, data: zones });
  } catch (err) {
    console.error("[getZones error]", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch zones from government server.",
      data: [],
    });
  }
};

/**
 * GET /api/location/wards?zone=
 */
exports.getWards = async (req, res) => {
  try {
    const zoneRaw = req.query.zone;
    if (!zoneRaw || !String(zoneRaw).trim()) {
      return res.json({ success: true, data: [] });
    }

    const zoneCode = normalizeZoneCode(zoneRaw);
    const escapedZoneCode = escapeSql(zoneCode);
    const escapedZoneRaw = escapeSql(zoneRaw);

    const cacheKey = `wards:${zoneCode}`;
    const cached = getCached(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    // Try matching normalized code ("09") or raw value ("Zone 09")
    const whereClause = `(new_zone = '${escapedZoneCode}' OR new_zone = '${escapedZoneRaw}' OR new_zone = 'Zone ${escapedZoneCode}') AND new_ward IS NOT NULL AND new_ward <> ''`;

    const features = await queryArcGIS({
      where: whereClause,
      outFields: "new_ward",
      orderByFields: "new_ward",
    });

    const wardMap = new Map();

    features.forEach((f) => {
      const rawWard = f.attributes?.new_ward;
      if (!rawWard) return;
      const cleanWard = String(rawWard).trim();
      if (!cleanWard) return;

      const code = normalizeWardCode(cleanWard);
      const name = cleanWard.toLowerCase().startsWith("ward")
        ? cleanWard
        : `Ward ${code}`;

      if (!wardMap.has(code)) {
        wardMap.set(code, {
          code: code,
          name: name,
          display_name: name,
          raw: cleanWard,
        });
      }
    });

    const wards = Array.from(wardMap.values()).sort((a, b) => {
      const numA = parseInt(a.code, 10);
      const numB = parseInt(b.code, 10);
      if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
      return a.code.localeCompare(b.code);
    });

    setCache(cacheKey, wards);
    return res.json({ success: true, data: wards });
  } catch (err) {
    console.error("[getWards error]", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch wards from government server.",
      data: [],
    });
  }
};

/**
 * GET /api/location/areas?zone=&ward=
 */
exports.getAreas = async (req, res) => {
  try {
    const { zone: zoneRaw, ward: wardRaw } = req.query;
    if (!zoneRaw || !wardRaw || !String(zoneRaw).trim() || !String(wardRaw).trim()) {
      return res.json({ success: true, data: [] });
    }

    const zoneCode = normalizeZoneCode(zoneRaw);
    const wardCode = normalizeWardCode(wardRaw);

    const escapedZoneCode = escapeSql(zoneCode);
    const escapedZoneRaw = escapeSql(zoneRaw);
    const escapedWardCode = escapeSql(wardCode);
    const escapedWardRaw = escapeSql(wardRaw);

    const cacheKey = `areas:${zoneCode}:${wardCode}`;
    const cached = getCached(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    const whereClause = `(new_zone = '${escapedZoneCode}' OR new_zone = '${escapedZoneRaw}' OR new_zone = 'Zone ${escapedZoneCode}') AND (new_ward = '${escapedWardCode}' OR new_ward = '${escapedWardRaw}' OR new_ward = 'Ward ${escapedWardCode}') AND area_name IS NOT NULL AND area_name <> ''`;

    const features = await queryArcGIS({
      where: whereClause,
      outFields: "area_name",
      orderByFields: "area_name",
    });

    const areaSet = new Set();
    const areas = [];

    features.forEach((f) => {
      const name = (f.attributes?.area_name || "").trim();
      if (!name) return;
      const key = name.toLowerCase();
      if (!areaSet.has(key)) {
        areaSet.add(key);
        areas.push({ name: name, display_name: name });
      }
    });

    areas.sort((a, b) => a.name.localeCompare(b.name));

    setCache(cacheKey, areas);
    return res.json({ success: true, data: areas });
  } catch (err) {
    console.error("[getAreas error]", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch areas from government server.",
      data: [],
    });
  }
};

/**
 * GET /api/location/localities?zone=&ward=&area=
 */
exports.getLocalities = async (req, res) => {
  try {
    const { zone: zoneRaw, ward: wardRaw, area: areaRaw } = req.query;
    if (!zoneRaw || !wardRaw || !areaRaw || !String(zoneRaw).trim() || !String(wardRaw).trim() || !String(areaRaw).trim()) {
      return res.json({ success: true, data: [] });
    }

    const zoneCode = normalizeZoneCode(zoneRaw);
    const wardCode = normalizeWardCode(wardRaw);
    const areaName = String(areaRaw).trim();

    const escapedZoneCode = escapeSql(zoneCode);
    const escapedZoneRaw = escapeSql(zoneRaw);
    const escapedWardCode = escapeSql(wardCode);
    const escapedWardRaw = escapeSql(wardRaw);
    const escapedArea = escapeSql(areaName);

    const cacheKey = `localities:${zoneCode}:${wardCode}:${areaName.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    const whereClause = `(new_zone = '${escapedZoneCode}' OR new_zone = '${escapedZoneRaw}' OR new_zone = 'Zone ${escapedZoneCode}') AND (new_ward = '${escapedWardCode}' OR new_ward = '${escapedWardRaw}' OR new_ward = 'Ward ${escapedWardCode}') AND area_name = '${escapedArea}' AND locality IS NOT NULL AND locality <> ''`;

    const features = await queryArcGIS({
      where: whereClause,
      outFields: "locality,locality_id",
      orderByFields: "locality",
    });

    const locMap = new Map();

    features.forEach((f) => {
      const name = (f.attributes?.locality || "").trim();
      const localityId = f.attributes?.locality_id != null ? String(f.attributes.locality_id).trim() : "";
      if (!name) return;

      const dedupeKey = `${name.toLowerCase()}:${localityId}`;
      if (!locMap.has(dedupeKey)) {
        locMap.set(dedupeKey, {
          name: name,
          locality: name,
          locality_id: localityId,
          localityId: localityId,
          display_name: name,
        });
      }
    });

    const localities = Array.from(locMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    setCache(cacheKey, localities);
    return res.json({ success: true, data: localities });
  } catch (err) {
    console.error("[getLocalities error]", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch localities from government server.",
      data: [],
    });
  }
};

/**
 * GET /api/location/streets?zone=&ward=&area=&locality=
 */
exports.getStreets = async (req, res) => {
  try {
    const { zone: zoneRaw, ward: wardRaw, area: areaRaw, locality: localityRaw } = req.query;
    if (!zoneRaw || !wardRaw || !areaRaw || !localityRaw || !String(zoneRaw).trim() || !String(wardRaw).trim() || !String(areaRaw).trim() || !String(localityRaw).trim()) {
      return res.json({ success: true, data: [] });
    }

    const zoneCode = normalizeZoneCode(zoneRaw);
    const wardCode = normalizeWardCode(wardRaw);
    const areaName = String(areaRaw).trim();
    const localityName = String(localityRaw).trim();

    const escapedZoneCode = escapeSql(zoneCode);
    const escapedZoneRaw = escapeSql(zoneRaw);
    const escapedWardCode = escapeSql(wardCode);
    const escapedWardRaw = escapeSql(wardRaw);
    const escapedArea = escapeSql(areaName);
    const escapedLocality = escapeSql(localityName);

    const cacheKey = `streets:${zoneCode}:${wardCode}:${areaName.toLowerCase()}:${localityName.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    const whereClause = `(new_zone = '${escapedZoneCode}' OR new_zone = '${escapedZoneRaw}' OR new_zone = 'Zone ${escapedZoneCode}') AND (new_ward = '${escapedWardCode}' OR new_ward = '${escapedWardRaw}' OR new_ward = 'Ward ${escapedWardCode}') AND area_name = '${escapedArea}' AND locality = '${escapedLocality}' AND road_name IS NOT NULL AND road_name <> ''`;

    const features = await queryArcGIS({
      where: whereClause,
      outFields: "road_name,road_id,street_location",
      orderByFields: "road_name",
    });

    const streetMap = new Map();

    features.forEach((f) => {
      const roadName = (f.attributes?.road_name || "").trim();
      const roadId = f.attributes?.road_id != null ? String(f.attributes.road_id).trim() : "";
      const streetLocation = (f.attributes?.street_location || "").trim();
      if (!roadName) return;

      const dedupeKey = `${roadName.toLowerCase()}:${roadId}`;
      if (!streetMap.has(dedupeKey)) {
        streetMap.set(dedupeKey, {
          name: roadName,
          road_name: roadName,
          roadId: roadId,
          road_id: roadId,
          street_location: streetLocation,
          streetLocation: streetLocation,
          display_name: roadName,
        });
      }
    });

    const streets = Array.from(streetMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    setCache(cacheKey, streets);
    return res.json({ success: true, data: streets });
  } catch (err) {
    console.error("[getStreets error]", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch streets from government server.",
      data: [],
    });
  }
};
