// ✅ NEW — central permission catalogue (User Access Management).
// To add a module: add an entry to MODULES (+ optional defaults below). No other
// code change is needed — the UI renders this catalogue from GET /admin/user-access/modules.

const USER_TYPE_LABELS = {
  1: "Rental Executive",
  2: "Rental Manager",
  3: "CMD",
  4: "Other",
  5: "Accounts",
  6: "Admin",
};

// Login types that can open User Access Management.
const ACCESS_MANAGER_TYPES = [3, 6];

// key = "<module>" for the module itself, "<module>.<sub>" for a submodule.
// A module with `full` set: holding "<module>.full" implies every submodule.
const MODULES = [
  { key: "media", name: "Media Master", description: "View, create and edit media records" },
  { key: "agreement", name: "Agreement Master", description: "Agreement operations including renewal" },
  {
    key: "rental",
    name: "Rental Master",
    full: "rental.full",
    submodules: [
      { key: "rental.full", name: "Full Rental Master Access", description: "All Rental Master functions, including approval" },
      { key: "rental.view", name: "View Rental Master", description: "Open Rental Master (read only)" },
      { key: "rental.newBill", name: "New Bill", description: "Create new rental bills only" },
      { key: "rental.approve", name: "Approval Access", description: "Approve / verify rental records" },
    ],
  },
  { key: "landlord", name: "Landlord Master", description: "View, add and edit landlords" },
  { key: "license", name: "License Master", description: "Create, edit and approve licenses" },
  { key: "eb", name: "EB Master", description: "Create, edit and approve EB records" },
  {
    key: "ledger",
    name: "Ledger Master",
    full: "ledger.full",
    submodules: [
      { key: "ledger.full", name: "Full Ledger Access", description: "Ledger entries and payment updates" },
      { key: "ledger.view", name: "View Ledger", description: "Open Ledger (read only)" },
    ],
  },
];

const ALL_KEYS = MODULES.flatMap((m) => [m.key, ...(m.submodules || []).map((s) => s.key)]);

// Defaults used when CMD/Admin has never saved permissions for a user. They
// reproduce the old login-type behaviour, EXCEPT Rental Master approval for
// Rental Executives, which must now be assigned per user.
const COMMON = ["media", "agreement", "landlord", "license", "eb"];
const DEFAULTS_BY_TYPE = {
  1: [...COMMON, "rental", "rental.view", "rental.newBill", "ledger", "ledger.view"],
  2: [...COMMON, "rental", "rental.full", "ledger", "ledger.view"],
  3: [...COMMON, "rental", "rental.full", "ledger", "ledger.view"],
  4: [...COMMON, "rental", "rental.view", "ledger", "ledger.view"],
  5: [...COMMON, "rental", "rental.view", "ledger", "ledger.full"],
  6: [...COMMON, "rental", "rental.full", "ledger", "ledger.view"],
};

/** Normalise a stored key list: drop unknown keys, add parent module keys,
 *  expand "full" submodules into all siblings. */
function expand(keys) {
  const set = new Set((keys || []).filter((k) => ALL_KEYS.includes(k)));
  for (const m of MODULES) {
    const subs = (m.submodules || []).map((s) => s.key);
    if (subs.some((k) => set.has(k))) set.add(m.key);
    if (!set.has(m.key)) subs.forEach((k) => set.delete(k)); // parent off → children off
    if (m.full && set.has(m.full)) subs.forEach((k) => set.add(k));
    // any write submodule implies view
    if (set.has(m.key) && subs.includes(`${m.key}.view`)) set.add(`${m.key}.view`);
  }
  return [...set];
}

function defaultsFor(userType) {
  return expand(DEFAULTS_BY_TYPE[Number(userType)] || []);
}

module.exports = {
  USER_TYPE_LABELS,
  ACCESS_MANAGER_TYPES,
  MODULES,
  ALL_KEYS,
  DEFAULTS_BY_TYPE,
  expand,
  defaultsFor,
};
