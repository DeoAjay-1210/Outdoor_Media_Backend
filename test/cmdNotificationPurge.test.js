// ✅ NEW — CMD notifications purge: approval notifications (normalApproval / reminder) older than 5 days
// (read or unread) deleted, CMD pending approvals kept; overdue remarks / billing date revert never deleted. Models stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const CmdNotification = require("../models/Admin/NotificationSchema/CmdNotificationSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { purgeOldCmdNotifications } = require("../controllers/Admin/NotificationController/CmdNotificationController");

const oid = () => new mongoose.Types.ObjectId();
const q = (v) => ({ lean: async () => v });
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([o, k]) => [o, k, o[k]]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { return await fn(); } finally { saved.forEach(([o, k, v]) => { o[k] = v; }); }
};

test("NP1 older than 5 days: deleted read or unread, except CMD pending approvals; read rule keeps pending too", async () => {
  const mediaId = oid();
  const pendingBill = oid();
  const approvedBill = oid();
  const arrearsPending = oid();
  const n = (extra) => ({ _id: oid(), mediaId, targetRole: 3, notificationType: "normalApproval", ...extra });
  const old = {
    pendingApproval: n({ rentalDueId: pendingBill }), // keep
    approvedApproval: n({ rentalDueId: approvedBill }), // delete
    pendingReminder: n({ notificationType: "reminder", rentalDueId: pendingBill }), // keep
    arrearsApproval: n({ rentalDueId: arrearsPending }), // keep (revision bill not approved)
    missingBill: n({ rentalDueId: oid() }), // delete (bill gone)
    revertPending: n({ notificationType: "billingDateRevert", revertStatus: 1 }), // keep
    remark: n({ notificationType: "overdueRemark", rentalDueId: pendingBill }), // keep (remarks never deleted)
    revertDecided: n({ notificationType: "billingDateRevert", revertStatus: 2 }), // keep (revert never deleted)
    toExecutive: n({ targetRole: 1, rentalDueId: pendingBill }), // delete (not CMD's)
  };
  const readOld = { readPending: n({ rentalDueId: pendingBill }), readApproved: n({ rentalDueId: approvedBill }) };
  const deleted = [];
  const filters = [];
  const res = await withStubs([
    [CmdNotification, "find", (f) => {
      filters.push(f);
      const rows = f.updatedAt ? Object.values(old) : Object.values(readOld);
      const skip = f.notificationType?.$nin || [];
      return q(rows.filter((r) => !skip.includes(r.notificationType)));
    }],
    [CmdNotification, "deleteMany", async (f) => {
      if (f._id) { deleted.push(...f._id.$in.map(String)); return { deletedCount: f._id.$in.length }; }
      return { deletedCount: 0 }; // decided revert copies
    }],
    [MediaOnboarding, "find", () => q([{ _id: mediaId, rentalDue: [{ _id: pendingBill, approvalStatus: 2 }, { _id: approvedBill, approvalStatus: 3 }], arrearsDue: [{ _id: arrearsPending, approvalStatus: 1 }] }])],
  ], () => purgeOldCmdNotifications());

  const name = Object.fromEntries([...Object.entries(old), ...Object.entries(readOld)].map(([k, v]) => [String(v._id), k]));
  assert.deepStrictEqual(deleted.map((id) => name[id]).sort(), ["approvedApproval", "missingBill", "readApproved", "toExecutive"]);
  assert.strictEqual(res.olderThanDaysDeleted, 3);
  assert.strictEqual(res.deleted, 4);
  // both rules only ever look at approval notifications
  assert.ok(filters.every((f) => JSON.stringify(f.notificationType) === JSON.stringify({ $nin: ["overdueRemark", "billingDateRevert"] })));

  // age cutoff: start of (today − 4 days), IST date
  const ageFilter = filters.find((f) => f.updatedAt);
  const cut = ageFilter.updatedAt.$lt;
  const istNow = new Date(Date.now() + 330 * 60000);
  const expected = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() - 4));
  assert.strictEqual(cut.getTime(), expected.getTime());
});

test("NP2 CMD_NOTIFICATION_MAX_AGE_DAYS changes the window", async () => {
  const prev = process.env.CMD_NOTIFICATION_MAX_AGE_DAYS;
  process.env.CMD_NOTIFICATION_MAX_AGE_DAYS = "7";
  let cut = null;
  try {
    await withStubs([
      [CmdNotification, "find", (f) => { if (f.updatedAt) cut = f.updatedAt.$lt; return q([]); }],
      [CmdNotification, "deleteMany", async () => ({ deletedCount: 0 })],
    ], () => purgeOldCmdNotifications());
  } finally {
    if (prev === undefined) delete process.env.CMD_NOTIFICATION_MAX_AGE_DAYS; else process.env.CMD_NOTIFICATION_MAX_AGE_DAYS = prev;
  }
  const istNow = new Date(Date.now() + 330 * 60000);
  assert.strictEqual(cut.getTime(), Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() - 6));
});
