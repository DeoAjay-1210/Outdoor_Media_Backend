/**
 * GCC location dropdowns (Zone → Ward → Area → Location → Street), served from the
 * official GCC ERP hoardings module via utils/gccErpClient.
 *
 * Response: { success: true, data: [{ label, value }] }  (label = ERP Text, value = ERP Value, both strings)
 * Errors:   400 missing/invalid parent id, 502/503/504 ERP failure → { success: false, message }
 */
const gcc = require("../../../utils/gccErpClient");

const ERP_ID = /^\d{1,12}$/;

function handler(name, param, load) {
  return async (req, res) => {
    let id;
    if (param) {
      id = String(req.query?.[param] ?? "").trim();
      if (!id) {
        return res.status(400).json({ success: false, message: `${param} is required` });
      }
      if (!ERP_ID.test(id)) {
        return res.status(400).json({ success: false, message: `${param} must be a GCC ERP id (digits only)` });
      }
    }
    try {
      const data = await load(id);
      return res.json({ success: true, data });
    } catch (err) {
      const status = err instanceof gcc.GccErpError ? err.status : 500;
      console.error(`[Location ${name}]${id ? ` ${param}=${id}` : ""} ${err.message}`);
      return res.status(status).json({ success: false, message: `Failed to load ${name} from GCC ERP: ${err.message}` });
    }
  };
}

/** GET /api/location/zones */
exports.getZones = handler("zones", null, () => gcc.getZones());
/** GET /api/location/wards?zoneId= */
exports.getWards = handler("wards", "zoneId", (id) => gcc.getWards(id));
/** GET /api/location/areas?wardId= */
exports.getAreas = handler("areas", "wardId", (id) => gcc.getAreas(id));
/** GET /api/location/locations?areaId= */
exports.getLocations = handler("locations", "areaId", (id) => gcc.getLocations(id));
/** GET /api/location/streets?locationId= */
exports.getStreets = handler("streets", "locationId", (id) => gcc.getStreets(id));

/**
 * GET /api/location/application?applicationNo=2/00981/2026-27
 * Details of a hoarding application from the GCC ERP account (for auto-filling Site & App Details).
 */
exports.getGccApplication = async (req, res) => {
  const applicationNo = String(req.query?.applicationNo ?? "").trim();
  if (!applicationNo) {
    return res.status(400).json({ success: false, message: "applicationNo is required" });
  }
  if (!/^[A-Za-z0-9/-]{3,40}$/.test(applicationNo)) {
    return res.status(400).json({ success: false, message: "applicationNo may only contain letters, digits, / and -" });
  }
  try {
    const data = await gcc.fetchApplication(applicationNo);
    return res.json({ success: true, data });
  } catch (err) {
    const status = err instanceof gcc.GccErpError ? err.status : 500;
    console.error(`[Location application] ${applicationNo} ${err.message}`);
    return res.status(status).json({ success: false, message: err.message });
  }
};
