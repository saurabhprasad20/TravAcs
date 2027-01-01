import {onDocumentCreated, onDocumentWritten} from "firebase-functions/v2/firestore";
import {getFirestore, Timestamp} from "firebase-admin/firestore";

/**
 * Admin activity log. Firestore triggers compare each document before and after
 * a write and append one `auditLogs` entry per meaningful change, so actions
 * taken by callables, scheduled jobs AND direct client writes are all covered
 * from one place.
 *
 * Entries hold ids only, never names or phone numbers: the admin app resolves
 * names from `profiles`, so deleting an account also removes it from the log.
 */

type Data = FirebaseFirestore.DocumentData;
type DetailValue = string | number | boolean | Timestamp | null;

export interface AuditEvent {
  type: string;
  category: "trips" | "payments" | "accounts";
  /** Who caused it. `system` = a scheduled job or automatic rule. */
  actorRole: "requester" | "volunteer" | "admin" | "system";
  actorId?: string | null;
  /** The account the entry is about (TravAcser on a trip, or the account). */
  subjectId?: string;
  details?: Record<string, DetailValue>;
}

/** Comparable value for a Timestamp field (null when absent). */
function ms(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/** True when a timestamp field was newly set or moved by this write. */
function stamped(before: Data | undefined, after: Data, field: string): boolean {
  const now = ms(after[field]);
  return now != null && now !== ms(before?.[field]);
}

/** Events for a write to `requests/{id}`. */
export function requestEvents(before: Data | undefined, after: Data | undefined): AuditEvent[] {
  if (!after) return [];
  const requester = {actorRole: "requester", actorId: after.requesterId ?? null} as const;
  if (!before) {
    return [{type: "trip_requested", category: "trips", ...requester}];
  }
  const events: AuditEvent[] = [];
  if (ms(before.scheduledStartAt) !== ms(after.scheduledStartAt)) {
    events.push({
      type: "trip_rescheduled",
      category: "trips",
      ...requester,
      details: {
        from: before.scheduledStartAt ?? null,
        to: after.scheduledStartAt ?? null,
      },
    });
  }
  if (before.genderWidened !== true && after.genderWidened === true) {
    events.push({type: "trip_opened_to_all", category: "trips", actorRole: "system"});
  }
  if (stamped(before, after, "noTravAcserNotifiedAt")) {
    events.push({type: "no_travacser_warning", category: "trips", actorRole: "system"});
  }
  if (before.status !== after.status) {
    if (after.status === "cancelled") {
      events.push(
        after.cancelReason === "no_travacser"
          ? {type: "trip_auto_cancelled", category: "trips", actorRole: "system"}
          : {type: "trip_cancelled", category: "trips", ...requester}
      );
    } else if (after.status === "completed") {
      events.push({
        type: "trip_completed",
        category: "trips",
        actorRole: "volunteer",
        actorId: after.completedBy ?? null,
        details: {amountInr: after.tripAmountInr ?? null},
      });
    }
  }
  if (before.paymentReviewStatus !== after.paymentReviewStatus && after.paymentReviewStatus === "ready") {
    const admin: string | undefined = after.paymentReviewFinalizedBy;
    events.push({
      type: "payment_review_finalized",
      category: "payments",
      actorRole: admin ? "admin" : "system",
      actorId: admin ?? null,
      details: {amountInr: after.tripAmountInr ?? null},
    });
  }
  if (after.razorpayOrderId && before.razorpayOrderId !== after.razorpayOrderId) {
    events.push({
      type: "payment_started",
      category: "payments",
      ...requester,
      details: {amountInr: after.razorpayAmountInr ?? null},
    });
  }
  if (!before.requesterPaidAt && after.requesterPaidAt) {
    events.push({
      type: "payment_received",
      category: "payments",
      ...requester,
      details: {
        amountInr: after.razorpayAmountInr ?? after.tripAmountInr ?? null,
        paymentId: after.razorpayPaymentId ?? null,
      },
    });
  }
  return events;
}

/** Events for a write to `requests/{id}/assignments/{volunteerId}`. */
export function assignmentEvents(
  volunteerId: string,
  before: Data | undefined,
  after: Data | undefined
): AuditEvent[] {
  if (!after) return [];
  const volunteer = {actorRole: "volunteer", actorId: volunteerId, subjectId: volunteerId} as const;
  const events: AuditEvent[] = [];

  if (before?.tripStatus !== after.tripStatus) {
    switch (after.tripStatus) {
    case "assigned":
      events.push({type: "travacser_accepted", category: "trips", ...volunteer});
      break;
    case "started":
      events.push({type: "trip_started", category: "trips", ...volunteer});
      break;
    case "closed":
      events.push({
        type: "travacser_never_started",
        category: "trips",
        actorRole: "system",
        subjectId: volunteerId,
      });
      break;
    case "cancelled":
      if (after.rescheduleStatus === "declined") {
        events.push({type: "reschedule_declined", category: "trips", ...volunteer});
      } else if (after.rescheduleStatus === "expired") {
        events.push({
          type: "reschedule_expired",
          category: "trips",
          actorRole: "system",
          subjectId: volunteerId,
        });
      } else if (after.cancelledBy !== "requester") {
        // When the User cancels, the request's own "trip_cancelled" covers it.
        events.push({type: "travacser_cancelled", category: "trips", ...volunteer});
      }
      break;
    }
  }
  if (before && before.rescheduleStatus !== "confirmed" && after.rescheduleStatus === "confirmed") {
    events.push({type: "reschedule_confirmed", category: "trips", ...volunteer});
  }
  if (stamped(before, after, "expenseSubmittedAt")) {
    events.push({
      type: "expense_submitted",
      category: "payments",
      ...volunteer,
      details: {
        amountInr: after.additionalTravelCostClaimedInr ?? null,
        hasReceipt: !!after.receiptStoragePath,
      },
    });
  }
  if (stamped(before, after, "expenseReviewedAt")) {
    events.push({
      type: "compensation_set",
      category: "payments",
      actorRole: "admin",
      actorId: after.approvedByAdmin ?? null,
      subjectId: volunteerId,
      details: {fromInr: before?.travelCostInr ?? null, toInr: after.travelCostInr ?? null},
    });
  }
  if (before?.requesterRatingStars == null && after.requesterRatingStars != null) {
    events.push({
      type: "travacser_rated",
      category: "trips",
      actorRole: "requester",
      actorId: after.requesterId ?? null,
      subjectId: volunteerId,
      details: {stars: after.requesterRatingStars},
    });
  }
  if (before?.volunteerRatingStars == null && after.volunteerRatingStars != null) {
    events.push({
      type: "user_rated",
      category: "trips",
      actorRole: "volunteer",
      actorId: volunteerId,
      subjectId: after.requesterId,
      details: {stars: after.volunteerRatingStars},
    });
  }
  return events;
}

/** Profile fields whose edits are logged (by field name, never by value). */
const LOGGED_PROFILE_FIELDS = [
  "fullName",
  "phone",
  "address",
  "homeLocationText",
  "serviceArea",
  "serviceCity",
  "emergencyContact",
];

/** Events for a write to `profiles/{uid}`. */
export function profileEvents(
  uid: string,
  before: Data | undefined,
  after: Data | undefined
): AuditEvent[] {
  const role = (after ?? before)?.role === "volunteer" ? "volunteer" : "requester";
  const self = {category: "accounts", actorRole: role, actorId: uid, subjectId: uid} as const;
  if (!after) return before ? [{type: "account_deleted", ...self}] : [];
  if (!before) return [{type: "account_created", ...self}];

  const events: AuditEvent[] = [];
  const byAdmin = (actorId: unknown) => ({
    category: "accounts",
    actorRole: "admin",
    actorId: typeof actorId === "string" ? actorId : null,
    subjectId: uid,
  } as const);

  if (stamped(before, after, "verifiedAt") || before.verificationStatus !== after.verificationStatus) {
    // `verifiedBy` is only trustworthy if this write also stamped `verifiedAt`.
    const actor = byAdmin(stamped(before, after, "verifiedAt") ? after.verifiedBy : null);
    if (after.verificationStatus === "approved") {
      events.push({type: "verification_approved", ...actor});
    } else if (after.verificationStatus === "rejected") {
      events.push({
        type: "verification_rejected",
        ...actor,
        details: {reason: after.rejectionReason ?? null},
      });
    }
  }
  if (after.bannedUntil && ms(before.bannedUntil) !== ms(after.bannedUntil)) {
    events.push({
      type: "account_suspended",
      ...byAdmin(after.bannedBy),
      details: {until: after.bannedUntil, reason: after.banReason ?? null},
    });
  } else if (before.bannedUntil && !after.bannedUntil) {
    events.push({type: "suspension_lifted", ...byAdmin(after.banLiftedBy)});
  }
  if (typeof before.isActive === "boolean" && before.isActive !== after.isActive) {
    events.push({type: "availability_changed", ...self, details: {available: after.isActive === true}});
  }
  const changed = LOGGED_PROFILE_FIELDS.filter(
    (f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null)
  );
  if (changed.length > 0) {
    events.push({type: "profile_updated", ...self, details: {fields: changed.join(",")}});
  }
  return events;
}

/**
 * Appends events to `auditLogs`. Triggers are delivered at least once, so the
 * document id comes from the event id: a redelivery overwrites the same entry
 * instead of duplicating it.
 */
export async function writeAuditEvents(
  eventId: string,
  at: Timestamp,
  events: AuditEvent[],
  requestId: string | null,
  involved: unknown[]
): Promise<void> {
  if (events.length === 0) return;
  const db = getFirestore();
  const batch = db.batch();
  events.forEach((e, i) => {
    const participants = [...involved, e.subjectId, e.actorRole === "admin" ? null : e.actorId]
      .filter((id): id is string => typeof id === "string" && id !== "");
    batch.set(db.collection("auditLogs").doc(`${eventId.replace(/\//g, "_")}_${i}`), {
      type: e.type,
      category: e.category,
      actorRole: e.actorRole,
      actorId: e.actorId ?? null,
      subjectId: e.subjectId ?? null,
      requestId,
      participants: Array.from(new Set(participants)),
      details: e.details ?? {},
      at,
    });
  });
  await batch.commit();
}

/**
 * Removes admin-written free text (suspension / rejection reasons) about a
 * deleted account. The entries themselves stay, keyed only by the old uid.
 */
export async function scrubAuditReasons(uid: string): Promise<void> {
  const db = getFirestore();
  const snap = await db.collection("auditLogs").where("subjectId", "==", uid).get();
  const writer = db.bulkWriter();
  snap.docs
    .filter((d) => d.data().details?.reason != null)
    .forEach((d) => writer.update(d.ref, {"details.reason": null}));
  await writer.close();
}

/**
 * When the change was committed. Prefer the document's own update time: event
 * times may be rounded to the second, which would scramble quick sequences.
 */
function committedAt(
  after: {updateTime?: Timestamp} | undefined,
  eventTime: string
): Timestamp {
  return after?.updateTime ?? Timestamp.fromMillis(Date.parse(eventTime));
}

export const auditRequestWrites = onDocumentWritten("requests/{id}", async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  await writeAuditEvents(
    event.id,
    committedAt(event.data?.after, event.time),
    requestEvents(before, after),
    event.params.id,
    [after?.requesterId]
  );
});

export const auditAssignmentWrites = onDocumentWritten(
  "requests/{id}/assignments/{volunteerId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    await writeAuditEvents(
      event.id,
      committedAt(event.data?.after, event.time),
      assignmentEvents(event.params.volunteerId, before, after),
      event.params.id,
      [after?.requesterId, event.params.volunteerId]
    );
  }
);

export const auditProfileWrites = onDocumentWritten("profiles/{uid}", async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  await writeAuditEvents(
    event.id,
    committedAt(event.data?.after, event.time),
    profileEvents(event.params.uid, before, after),
    null,
    []
  );
});

export const auditManualTrips = onDocumentCreated("tripLogs/{id}", async (event) => {
  const log = event.data?.data();
  if (!log) return;
  await writeAuditEvents(
    event.id,
    committedAt(event.data, event.time),
    [{
      type: "manual_trip_logged",
      category: "trips",
      actorRole: "admin",
      actorId: log.createdBy ?? null,
      details: {tripDate: log.tripDate ?? null},
    }],
    null,
    []
  );
});
