const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const H = require("../../../utils/licenseFlowHelpers");
const A = require("../../../utils/recceAgreement");

const { round2, badRequest, forbidden, notFound, isId, userIdOf } = H;

/** the recce, when this user may open it (Site Executive: only their own) */
const findRecce = (req, id) => Recce.findOne({ _id: id, ...Recce.ownedBy(req.user) });
/** + who made it */
const findWithUser = (req, id) => findRecce(req, id).populate("createdUser", "userName userPhone");

// SAVE STEP 01: SITE CAPTURE. isDraft true: saved as it is; else every site must be complete.
const saveStep1 = async (req, res) => {
  try {
    let sitesData = [];
    const rawSites = req.body.sites || req.body.data;

    if (typeof rawSites === "string") {
      try {
        sitesData = JSON.parse(rawSites);
      } catch (e) {
        return errorResponse(res, "Invalid sites JSON format", null, 400);
      }
    } else if (Array.isArray(rawSites)) {
      sitesData = rawSites;
    }

    if (!sitesData || sitesData.length === 0) {
      return errorResponse(res, "At least one site is required for Step 01 Site Capture", null, 400);
    }

    const processFileFn = req.processFile;
    const files = req.files || [];

    const isUrl = (v) => /^https?:\/\//.test(v || ""); // not a path on the phone

    // Process files for each site index if uploaded via multipart
    for (let i = 0; i < sitesData.length; i++) {
      const site = sitesData[i];
      if (!isUrl(site.frontViewUrl)) site.frontViewUrl = "";
      site.additionalImageUrls = (site.additionalImageUrls || []).filter(isUrl);

      // Check for frontView file for index i
      const frontFile = files.find((f) => f.fieldname === `frontView_${i}` || f.fieldname === `frontView[${i}]`);
      if (frontFile && processFileFn) {
        site.frontViewUrl = processFileFn(frontFile).filePath;
      }

      // Check for additional images for index i
      const addFiles = files.filter(
        (f) =>
          f.fieldname === `additionalImages_${i}` ||
          f.fieldname === `additionalImages[${i}]` ||
          f.fieldname.startsWith(`additionalImages_${i}_`) ||
          f.fieldname.startsWith(`additionalImages[${i}]`)
      );

      if (addFiles.length > 0 && processFileFn) {
        site.additionalImageUrls.push(...addFiles.map((f) => processFileFn(f).filePath));
      }

      // Calculate area
      const w = Number(site.widthFt) || 0;
      const h = Number(site.heightFt) || 0;
      site.areaSqFt = w * h;
    }

    const recceId = req.body.recceId || req.body.id;
    let recceDoc = null;

    if (recceId && recceId !== "new" && recceId.length === 24) {
      recceDoc = await findRecce(req, recceId);
      if (!recceDoc) return errorResponse(res, "Recce not found", null, 404);
    }

    if (recceDoc) {
      takeBack(recceDoc);
      recceDoc.sites = sitesData;
    } else {
      recceDoc = new Recce({ sites: sitesData, createdUser: req.user?.userId || null });
    }
    await saveStep(recceDoc, 1, isDraftOf(req.body), req.user); // steps 2–5 already filled stay as they are

    return successResponse(res, isDraftOf(req.body) ? "Site Capture saved as draft" : "Site Capture saved", {
      recceId: recceDoc._id,
      ...flowView(recceDoc),
    }, 200);
  } catch (err) {
    if (err.statusCode || err.name === "ValidationError") return errorResponse(res, err.message, null, 400);
    if (err.name === "VersionError") return errorResponse(res, CHANGED, null, 409);
    console.error("Save Step 1 Error:", err);
    return errorResponse(res, "Server error while saving Step 01", null, 500);
  }
};

// GET RECCE DETAILS
const getRecceDetails = async (req, res) => {
  try {
    const recceId = req.query.id || req.query.recceId;
    if (!recceId || recceId === "new") {
      return successResponse(res, "New Recce session", { recce: null });
    }

    const recce = await findRecce(req, recceId).lean();
    if (!recce) {
      return errorResponse(res, "Recce application not found", null, 404);
    }

    return successResponse(res, "Recce details retrieved successfully", flowView(recce));
  } catch (err) {
    console.error("Get Recce Details Error:", err);
    return errorResponse(res, "Server error while retrieving Recce details", null, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// STEPS 02–05: Landlord, Negotiation, Agreement, Advance — Site Executive (7)
//   GET  /admin/recce/flow?id=            the recce + what is still missing in each step
//   POST /admin/recce/save-step2          landlords: status, follow-up, meetings / calls
//   POST /admin/recce/save-step3          negotiation: offers of both sides → final amount
//   POST /admin/recce/save-step4          agreement dates, share and KYC of every landlord (form-data)
//   POST /admin/recce/agreement/preview   PDF of the saved details; nothing is stored
//   POST /admin/recce/agreement/save      stores the generated PDF
//   POST /admin/recce/agreement/upload    stores another agreement (PDF) instead
//   POST /admin/recce/save-step5          advance of every landlord → submit
//   POST /admin/recce/approve             Rental Manager (2), then CMD (3)
// isDraft true: saved as it is. false: the step must be complete.
// A submitted recce can be saved again until the CMD approves (update): complete = it goes for approval again.
// ─────────────────────────────────────────────────────────────
const SITE_EXECUTIVE_ROLE = 7;
const STEPS = ["", "Site Capture", "Landlord", "Negotiation", "Agreement", "Advance Request"];
const KYC_FILES = ["aadhaar", "pan", "bank"];

const CHANGED = "This recce was changed just now. Reload and try again.";

const str = (v) => String(v ?? "").trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const sum = (list) => round2(list.reduce((t, v) => t + (Number(v) || 0), 0));
const isDraftOf = (body) => body.isDraft === true || body.isDraft === "true";
const listOf = (body, key) => { const v = H.readJson(body, key); if (!Array.isArray(v)) throw badRequest(`${key} is required`); return v; };

// ── what is missing in a step (null = complete) ──────────────
const missingOfSite = (s, no) => {
  if (!s.siteName) return `Site Name is required for Site ${no}`;
  if (!s.state) return `State is required for Site ${no}`;
  if (!s.city) return `City is required for Site ${no}`;
  if (!s.address) return `Address is required for Site ${no}`;
  if (!(s.widthFt > 0) || !(s.heightFt > 0)) return `Valid dimensions (width and height) are required for Site ${no}`;
  if (!s.frontViewUrl) return `Front View photo is mandatory for Site ${no}`;
  return null;
};
const missing1 = (r) => {
  if (!r.sites?.length) return "Complete Site Capture first";
  return r.sites.map((s, i) => missingOfSite(s, i + 1)).find(Boolean) || null;
};

const missing2 = (r) => {
  if (!r.landlords?.length) return "Add a landlord";
  for (const [i, l] of r.landlords.entries()) {
    const who = l.name || `Landlord ${i + 1}`;
    if (!l.name) return `Enter the name of Landlord ${i + 1}`;
    if (!/^\d{10}$/.test(l.phone)) return `${who}: mobile number must be 10 digits`;
    if (!l.status) return `${who}: select the status`;
    if (["Not Available", "Future"].includes(l.status) && !isDate(l.followUpDate)) return `${who}: select the follow-up date`;
    if (l.status === "Interested" && !l.address) return `${who}: enter the address`;
  }
  return A.interested(r).length ? null : "No landlord is interested yet. Save as Draft and follow up.";
};

const missing3 = ({ negotiation: n = {} }) => {
  if (!(n.finalRent > 0)) return "Enter the final rent";
  if (!(n.tenureValue > 0)) return "Enter the tenure";
  return null;
};

/** dates and shares: enough to make the agreement */
const missingTerms = (r) => {
  const { startDate, endDate } = r.agreement || {};
  if (!isDate(startDate || "")) return "Select the agreement start date";
  if (!isDate(endDate || "")) return "Select the agreement end date";
  if (endDate <= startDate) return "Agreement end date must be after the start date";
  const list = A.interested(r);
  const none = list.find((l) => !(l.shareAmount > 0));
  if (none) return `Enter the share of ${none.name}`;
  if (sum(list.map((l) => l.sharePercent)) !== 100 || sum(list.map((l) => l.shareAmount)) !== round2(r.negotiation.finalRent)) {
    return r.agreement.shareMode === "amount" ? "The shares must add up to the final rent" : "The shares must add up to 100%";
  }
  return null;
};

const isAgreementCurrent = (r) => {
  const a = r.agreement || {};
  return !!a.file?.filePath && (a.source === "uploaded" || a.dataKey === A.dataKeyOf(r));
};

const missing4 = (r) => {
  const terms = missingTerms(r);
  if (terms) return terms;
  for (const l of A.interested(r)) {
    if (!/^\d{12}$/.test(l.aadhaarNumber)) return `${l.name}: Aadhaar number must be 12 digits`;
    if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(l.panNumber)) return `${l.name}: PAN is not valid (e.g. ABCDE1234F)`;
    const b = l.bank || {};
    if (!b.accountName || !b.bankName || !/^\d{6,18}$/.test(b.accountNumber || "")) return `${l.name}: enter the account holder, bank name and account number`;
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(b.ifsc || "")) return `${l.name}: IFSC is not valid`;
    if (!l.documents?.aadhaar?.filePath) return `${l.name}: upload the Aadhaar card`;
    if (!l.documents?.pan?.filePath) return `${l.name}: upload the PAN card`;
    if (!l.documents?.bank?.filePath) return `${l.name}: upload the passbook or cancelled cheque`;
  }
  if (!r.agreement.file?.filePath) return "Generate and save the agreement";
  return isAgreementCurrent(r) ? null : "The details have changed after the agreement was saved. Generate and save it again.";
};

const missing5 = (r) => {
  const items = r.advance?.items || [];
  const ids = A.interested(r).map((l) => String(l._id)).sort().join();
  if (items.map((i) => String(i.landlordId)).sort().join() !== ids) return "Enter the advance of every landlord";
  return sum(items.map((i) => i.amount)) === round2(r.negotiation.advanceAmount || 0) ? null : "The advances must add up to the total advance";
};

const MISSING = [null, missing1, missing2, missing3, missing4, missing5];
/** first problem of the steps before [step] (and of [step] itself when it is not a draft) */
const assertSteps = (r, from, to) => {
  for (let n = from; n <= to; n++) {
    const m = MISSING[n](r);
    if (m) throw badRequest(m);
  }
};

// ── shared ───────────────────────────────────────────────────
const isLocked = (r) => ["Pending Approval", "Approved"].includes(r.status);
const plain = (d) => (d.toObject ? d.toObject() : d);

const flowView = (doc) => {
  const recce = plain(doc);
  return {
    recce,
    missing: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, MISSING[n](recce)])),
    agreementCurrent: isAgreementCurrent(recce),
    locked: isLocked(recce),
  };
};

/** a submitted recce leaves the approval when it is changed; saveStep puts it back when it is complete */
const takeBack = (doc) => {
  if (doc.status === "Approved") throw badRequest("The CMD has approved this recce. It cannot be changed.");
  if (doc.status !== "Pending Approval") return;
  setStatus(doc, "In Progress");
  doc.approvalSteps = [];
  doc.resubmitCount += 1;
};

const openRecce = async (req) => {
  if (Number(req.user?.userType) !== SITE_EXECUTIVE_ROLE) throw forbidden("Only Site Executive can do this");
  const id = req.body?.recceId;
  if (!isId(id)) throw badRequest("recceId is required");
  const doc = await findRecce(req, id);
  if (!doc) throw notFound("Recce not found");
  takeBack(doc);
  assertSteps(plain(doc), 1, 1);
  return doc;
};

const setStatus = (doc, status) => {
  doc.recceStatus = status;
  doc.status = status;
  doc.isDraft = status === "Draft";
};

/** saves [doc] after [step]: a draft stays at the step, a complete step moves to the first one still open; the last one submits */
const saveStep = async (doc, step, isDraft, user) => {
  const r = plain(doc);
  const again = doc.resubmitCount > 0; // an update: it was submitted before
  // nobody agreed yet: the list shows whom to go back to
  const statuses = r.landlords.map((l) => l.status);
  const followUp = statuses.length > 0 && !statuses.includes("Interested") && !statuses.includes("");
  if (!isDraft && !(again && step === 2 && followUp)) assertSteps(r, 1, step);
  const open = [2, 3, 4, 5].find((n) => MISSING[n](r)) || 5;
  doc.currentStepNumber = isDraft ? step : open;
  doc.currentStep = STEPS[doc.currentStepNumber];
  setStatus(doc, isDraft && !again ? "Draft" : "In Progress");
  if (followUp) setStatus(doc, statuses.every((s) => s === "Not Interested") ? "Rejected" : "Follow-up");
  // submitted with step 5; an update goes back from any step
  if (!isDraft && (step === 5 || again) && [1, 2, 3, 4, 5].every((n) => !MISSING[n](r))) {
    const at = nowIST();
    Object.assign(doc.advance, { submittedBy: user.userName || "", submittedAt: at });
    doc.approvalSteps = newApprovalSteps(user, at);
    setStatus(doc, "Pending Approval");
  }
  await doc.save();
};

const handle = (fn) => async (req, res) => {
  try {
    const { message, data } = await fn(req);
    return successResponse(res, message, data, 200);
  } catch (error) {
    if (error.name === "VersionError") return errorResponse(res, CHANGED, null, 409);
    const code = error.statusCode || (error.name === "ValidationError" ? 400 : 500);
    if (code === 500) console.error("Recce flow error:", error);
    return errorResponse(res, code === 500 ? "Server error while saving the recce" : error.message, null, code);
  }
};

// ── view ─────────────────────────────────────────────────────
const getFlow = handle(async (req) => {
  if (!isId(req.query.id)) throw badRequest("id is required");
  const doc = await findWithUser(req, req.query.id);
  if (!doc) throw notFound("Recce not found");
  return { message: "Recce details", data: flowView(doc) };
});

// ── step 2 — landlords ───────────────────────────────────────
const saveStep2 = handle(async (req) => {
  const doc = await openRecce(req);
  const body = req.body;
  const by = { by: req.user.userName || "", byUserId: userIdOf(req.user) };
  const saved = new Map(plain(doc).landlords.map((l) => [String(l._id), l]));
  doc.landlords = listOf(body, "landlords").map((raw) => {
    const old = saved.get(String(raw._id)) || {}; // keeps the KYC details of step 4
    const status = str(raw.status);
    if (status && !Recce.LANDLORD_STATUSES.includes(status)) throw badRequest("Landlord status is not valid");
    const added = (raw.newHistory || []).map((h) => {
      const date = new Date(h.date);
      if (Number.isNaN(date.getTime())) throw badRequest("Select the date of the meeting / call");
      return { type: h.type === "Call" ? "Call" : "Meeting", date, status, remark: str(h.remark), ...by };
    });
    const later = ["Not Available", "Future"].includes(status);
    return {
      ...old,
      name: str(raw.name),
      phone: str(raw.phone),
      email: str(raw.email),
      address: str(raw.address),
      status,
      followUpDate: later ? str(raw.followUpDate) : "",
      followUpRemark: str(raw.followUpRemark),
      otherContact: { name: str(raw.otherContact?.name), phone: str(raw.otherContact?.phone), relation: str(raw.otherContact?.relation) },
      history: [...(old.history || []), ...added],
    };
  });
  applyShares(doc); // one landlord left = 100%
  await saveStep(doc, 2, isDraftOf(body), req.user);
  return { message: isDraftOf(body) ? "Landlord details saved" : "Landlord step completed", data: flowView(doc) };
});

// ── step 3 — negotiation ─────────────────────────────────────
const saveStep3 = handle(async (req) => {
  const doc = await openRecce(req);
  const n = H.readJson(req.body, "negotiation") || {};
  if (n.rentPeriod && !Recce.RENT_PERIODS.includes(n.rentPeriod)) throw badRequest("Rent period is not valid");
  const saved = new Map((plain(doc).negotiation?.offers || []).map((o) => [String(o._id), o]));
  doc.negotiation = {
    // a saved offer stays as it was said; it can only be removed
    offers: (n.offers || []).map((o) => {
      const old = saved.get(String(o._id));
      if (old) return old;
      if (!isDate(str(o.date))) throw badRequest("Select the date of the offer");
      if (!num(o.landlordAsked) && !num(o.weOffered)) throw badRequest("Enter the amount asked or offered");
      return { date: str(o.date), landlordAsked: num(o.landlordAsked), weOffered: num(o.weOffered), remark: str(o.remark), by: req.user.userName || "" };
    }),
    rentPeriod: n.rentPeriod || "Monthly",
    finalRent: num(n.finalRent),
    advanceAmount: num(n.advanceAmount),
    depositAmount: num(n.depositAmount),
    tenureValue: Math.round(num(n.tenureValue)),
    tenureUnit: n.tenureUnit === "Months" ? "Months" : "Years",
    escalationPercent: Math.min(100, num(n.escalationPercent)),
    remark: str(n.remark),
  };
  applyShares(doc);
  await saveStep(doc, 3, isDraftOf(req.body), req.user);
  return { message: isDraftOf(req.body) ? "Negotiation saved" : "Negotiation completed", data: flowView(doc) };
});

/** the other half of every share: amount from the percentage, or percentage from the amount; the last one takes the rounding */
const applyShares = (doc) => {
  const rent = doc.negotiation.finalRent || 0;
  const list = doc.landlords.filter((l) => l.status === "Interested");
  if (list.length === 1) Object.assign(list[0], { sharePercent: 100, shareAmount: rent });
  else if (doc.agreement.shareMode === "amount") {
    const full = rent > 0 && sum(list.map((l) => l.shareAmount)) === round2(rent);
    let left = 100;
    list.forEach((l, i) => {
      l.sharePercent = full && i === list.length - 1 ? round2(left) : rent > 0 ? Math.min(100, round2((l.shareAmount / rent) * 100)) : 0;
      left -= l.sharePercent;
    });
  } else {
    const full = sum(list.map((l) => l.sharePercent)) === 100;
    let left = rent;
    list.forEach((l, i) => {
      l.shareAmount = full && i === list.length - 1 ? round2(left) : Math.round((rent * l.sharePercent) / 100);
      left -= l.shareAmount;
    });
  }
};

// ── step 4 — agreement ───────────────────────────────────────
const kycFile = (req, name) => {
  const f = (req.files || []).find((x) => x.fieldname === name);
  if (!f) return null;
  if (!/^image\/|^application\/pdf$/.test(req.fileOf(f).mimeType || "") && !/\.(jpe?g|png|webp|pdf)$/i.test(f.originalname)) throw badRequest("Upload an image or a PDF");
  return req.fileOf(f);
};

const saveStep4 = handle(async (req) => {
  const doc = await openRecce(req);
  const body = req.body;
  assertSteps(plain(doc), 2, 3);
  const a = H.readJson(body, "agreement") || {};
  doc.agreement.language = a.language === "en" ? "en" : "ta";
  doc.agreement.startDate = str(a.startDate);
  doc.agreement.endDate = str(a.endDate);
  doc.agreement.shareMode = a.shareMode === "amount" ? "amount" : "percentage";
  doc.agreement.stampSpace = a.stampSpace !== false;
  for (const raw of listOf(body, "landlords")) {
    const l = isId(raw._id) ? doc.landlords.id(raw._id) : null;
    if (!l) throw badRequest("Landlord not found in this recce");
    l.sharePercent = Math.min(100, num(raw.sharePercent));
    l.shareAmount = num(raw.shareAmount);
    l.aadhaarNumber = str(raw.aadhaarNumber);
    l.panNumber = str(raw.panNumber).toUpperCase();
    l.bank = { accountName: str(raw.bank?.accountName), bankName: str(raw.bank?.bankName), accountNumber: str(raw.bank?.accountNumber), ifsc: str(raw.bank?.ifsc).toUpperCase() };
    for (const k of KYC_FILES) {
      const file = kycFile(req, `${k}_${raw._id}`);
      if (file) l.documents[k] = file;
    }
  }
  applyShares(doc);
  await saveStep(doc, 4, isDraftOf(body), req.user);
  return { message: isDraftOf(body) ? "Agreement details saved" : "Agreement step completed", data: flowView(doc) };
});

const readAgreementText = (raw) => {
  const text = { title: str(raw.title), dateLine: str(raw.dateLine), parties: str(raw.parties), subject: str(raw.subject), clauses: (Array.isArray(raw.clauses) ? raw.clauses : []).map(str).filter(Boolean), closing: str(raw.closing) };
  if (!text.title || !text.parties || !text.clauses.length) throw badRequest("The agreement needs a title, the parties and at least one clause");
  return text;
};
const agreementReady = (r) => {
  assertSteps(r, 2, 3);
  const terms = missingTerms(r);
  if (terms) throw badRequest(terms);
};

/** text: the edited one; else the saved one while its details are the same; else (or with fresh) the standard text */
const previewAgreement = handle(async (req) => {
  const r = plain(await openRecce(req));
  agreementReady(r);
  const d = A.agreementData(r);
  const dataKey = A.dataKeyOf(r);
  const savedText = r.agreement.source === "generated" && r.agreement.dataKey === dataKey ? r.agreement.text : null;
  const edited = H.readJson(req.body, "text");
  const text = edited ? readAgreementText(edited) : (!req.body.fresh && savedText) || A.standardText(d);
  const pdf = await A.renderAgreementPdf(d, text);
  return { message: "Agreement preview", data: { text, dataKey, pdf: pdf.toString("base64") } };
});

const setAgreementFile = async (doc, req, fields) => {
  Object.assign(doc.agreement, fields, { savedBy: req.user.userName || "", savedAt: nowIST() });
  await saveStep(doc, 4, true);
};

const saveAgreement = handle(async (req) => {
  const doc = await openRecce(req);
  const r = plain(doc);
  agreementReady(r);
  const text = readAgreementText(H.readJson(req.body, "text") || {});
  const dataKey = A.dataKeyOf(r);
  // the text was made from other details (changed in another tab): never store a PDF that does not match
  if (req.body.dataKey !== dataKey) throw badRequest("The details have changed. Generate the agreement again.");
  const pdf = await A.renderAgreementPdf(A.agreementData(r), text);
  const file = await A.saveRecceFile(pdf, `Agreement-${doc._id}.pdf`);
  await setAgreementFile(doc, req, { source: "generated", file, text, dataKey });
  return { message: "Agreement saved", data: flowView(doc) };
});

const uploadAgreement = handle(async (req) => {
  const doc = await openRecce(req);
  assertSteps(plain(doc), 2, 3);
  const f = (req.files || []).find((x) => x.fieldname === "agreement");
  if (!f || !/\.pdf$/i.test(f.originalname)) throw badRequest("Upload the agreement as a PDF");
  await setAgreementFile(doc, req, { source: "uploaded", file: req.fileOf(f), text: null, dataKey: "" });
  return { message: "Agreement uploaded", data: flowView(doc) };
});

// ── step 5 — advance ─────────────────────────────────────────
const saveStep5 = handle(async (req) => {
  const doc = await openRecce(req);
  const isDraft = isDraftOf(req.body);
  assertSteps(plain(doc), 2, 4);
  const ids = new Set(A.interested(plain(doc)).map((l) => String(l._id)));
  const items = listOf(req.body, "items").map((i) => {
    if (!ids.has(String(i.landlordId))) throw badRequest("Landlord not found in this recce");
    return { landlordId: i.landlordId, amount: num(i.amount) };
  });
  doc.advance = { items, remark: str(req.body.remark) };
  await saveStep(doc, 5, isDraft, req.user);
  return { message: isDraft ? "Advance request saved" : "Recce submitted for approval", data: flowView(doc) };
});

// ── approval — Rental Manager, then CMD; the CMD can also approve first. No reject. ──
const newApprovalSteps = (user, at) => [
  { role: SITE_EXECUTIVE_ROLE, roleName: "Site Executive", status: "Approved", by: user.userName || "", byUserId: userIdOf(user), at },
  { role: 2, roleName: "Rental Manager" },
  { role: 3, roleName: "CMD" },
];

const approveRecce = handle(async (req) => {
  const role = Number(req.user?.userType);
  if (![2, 3].includes(role)) throw forbidden("Only Rental Manager or CMD can approve");
  const { recceId, action } = req.body || {};
  if (!isId(recceId)) throw badRequest("recceId is required");
  if (Number(action) !== 1) throw badRequest("action must be 1 (Approve)");
  const doc = await findWithUser(req, recceId);
  if (!doc) throw notFound("Recce not found");
  if (doc.status !== "Pending Approval") throw badRequest(`This recce is not waiting for approval. Status: ${doc.status}`);
  // updated after this page was opened: nobody approves what they have not seen
  if (Number(req.body.resubmitCount ?? doc.resubmitCount) !== doc.resubmitCount) throw Object.assign(new Error(CHANGED), { statusCode: 409 });
  // submitted before this approval was added
  if (!doc.approvalSteps.length) doc.approvalSteps = newApprovalSteps({ userName: doc.advance.submittedBy }, doc.advance.submittedAt);

  const at = nowIST();
  const stepOf = (r) => doc.approvalSteps.find((s) => s.role === r);
  const mine = stepOf(role);
  if (mine.status !== "Pending") throw badRequest("You have already approved this recce");
  Object.assign(mine, { status: "Approved", by: req.user.userName || "", byUserId: userIdOf(req.user), at, remark: str(req.body.remark) });
  if (role === 3) {
    const manager = stepOf(2);
    if (manager.status === "Pending") Object.assign(manager, { status: "Skipped", at });
    setStatus(doc, "Approved");
  }
  await doc.save();
  return { message: "Recce approved", data: flowView(doc) };
});

module.exports = {
  saveStep1,
  getRecceDetails,
  getFlow,
  saveStep2,
  saveStep3,
  saveStep4,
  previewAgreement,
  saveAgreement,
  uploadAgreement,
  saveStep5,
  approveRecce,
};
