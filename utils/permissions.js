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

// Login types a manager can NOT see or change in User Access Management.
//   CMD   → cannot manage CMD or Admin
//   Admin → cannot manage Admin (can manage CMD)
const HIDDEN_TYPES_BY_MANAGER = {
  3: [3, 6],
  6: [6],
};

/** Login types the given manager may view / edit (users and login-type access). */
function manageableTypes(actorType) {
  const t = Number(actorType);
  if (!ACCESS_MANAGER_TYPES.includes(t)) return [];
  const hidden = HIDDEN_TYPES_BY_MANAGER[t] || [];
  return Object.keys(USER_TYPE_LABELS)
    .map(Number)
    .filter((x) => !hidden.includes(x));
}

// key = "<module>" for the module itself, "<module>.<sub>" for a submodule.
// Every module has three access levels (shown in the UI):
//   No access  → module key absent      (screen hidden, APIs blocked)
//   View only  → "<module>" + ".view"   (screen shown, no create / edit / delete)
//   Full       → "<module>.full"        (implies every submodule)
// Other submodules (e.g. rental.newBill) are extra rights on top of View only.
// ✅ CHANGED — simple modules now have view / full levels too.
const levels = (key, label, fullDesc) => ({
  full: `${key}.full`,
  submodules: [
    { key: `${key}.full`, name: "Full Access", description: fullDesc },
    { key: `${key}.view`, name: "View Only", description: `See ${label}, no create / edit / delete` },
  ],
});

const MODULES = [
  {
    key: "media",
    name: "Media Master",
    description: "Media / site records",
    ...levels("media", "media records", "Create, edit, delete and upload media"),
  },
  {
    key: "agreement",
    name: "Agreement Master",
    description: "Agreements and renewals",
    ...levels("agreement", "agreements", "Update and renew agreements"),
  },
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
  {
    key: "landlord",
    name: "Landlord Master",
    description: "Landlord / land owner records",
    ...levels("landlord", "landlords", "Add, edit and delete landlords"),
  },
  {
    key: "license",
    name: "License Master",
    description: "License applications and renewals",
    ...levels("license", "licenses", "Create, edit and approve licenses"),
  },
  {
    key: "eb",
    name: "EB Master",
    description: "EB connections and bills",
    ...levels("eb", "EB records", "Create, edit and approve EB records"),
  },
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
// ✅ CHANGED — Other / Accounts / Admin only viewed Media, Agreement and Landlord
// (the screens hid New / Edit / Renewal for them) → View only by default.
const COMMON = ["media.full", "agreement.full", "landlord.full", "license.full", "eb.full"];
const COMMON_VIEW = ["media.view", "agreement.view", "landlord.view", "license.full", "eb.full"];
const DEFAULTS_BY_TYPE = {
  1: [...COMMON, "rental", "rental.view", "rental.newBill", "ledger", "ledger.view"],
  2: [...COMMON, "rental", "rental.full", "ledger", "ledger.view"],
  3: [...COMMON, "rental", "rental.full", "ledger", "ledger.view"],
  4: [...COMMON_VIEW, "rental", "rental.view", "ledger", "ledger.view"],
  // Accounts edits landlord bank details from the Ledger payment dialog → Landlord full
  5: [...COMMON_VIEW.filter((k) => k !== "landlord.view"), "landlord.full", "rental", "rental.view", "ledger", "ledger.full"],
  6: [...COMMON_VIEW, "rental", "rental.full", "ledger", "ledger.view"],
};

/** Normalise a stored key list: drop unknown keys, add parent module keys,
 *  expand "full" submodules into all siblings. */
function expand(keys) {
  const set = new Set((keys || []).filter((k) => ALL_KEYS.includes(k)));
  for (const m of MODULES) {
    const subs = (m.submodules || []).map((s) => s.key);
    if (subs.some((k) => set.has(k))) set.add(m.key);
    if (!set.has(m.key)) subs.forEach((k) => set.delete(k)); // parent off → children off
    // ✅ NEW — backward compatible: module key alone (saved before view/full
    // levels existed, and the COMMON defaults) means full access.
    if (set.has(m.key) && m.full && !subs.some((k) => set.has(k))) set.add(m.full);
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
  HIDDEN_TYPES_BY_MANAGER,
  manageableTypes,
  MODULES,
  ALL_KEYS,
  DEFAULTS_BY_TYPE,
  expand,
  defaultsFor,
};
