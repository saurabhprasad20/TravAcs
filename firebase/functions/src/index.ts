import {onDocumentCreated} from "firebase-functions/v2/firestore";
import {onCall, HttpsError, onRequest} from "firebase-functions/v2/https";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {logger} from "firebase-functions/v2";
import {defineSecret} from "firebase-functions/params";
import {initializeApp} from "firebase-admin/app";
import {getAuth} from "firebase-admin/auth";
import {getFirestore, FieldValue, Timestamp} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";
import * as crypto from "crypto";
import {scrubAuditReasons} from "./auditLog";

export {
  auditRequestWrites,
  auditAssignmentWrites,
  auditProfileWrites,
  auditManualTrips,
} from "./auditLog";

initializeApp();
const db = getFirestore();

// Razorpay API credentials — set via `firebase functions:secrets:set`. The
// secret NEVER ships to the client; the client only receives the order id + key
// id from createRazorpayOrder at runtime.
const RAZORPAY_KEY_ID = defineSecret("RAZORPAY_KEY_ID");
const RAZORPAY_KEY_SECRET = defineSecret("RAZORPAY_KEY_SECRET");
// Razorpay Webhook secret (configured in the Razorpay dashboard) — used to
// verify inbound webhook signatures for server-side payment reconciliation.
const RAZORPAY_WEBHOOK_SECRET = defineSecret("RAZORPAY_WEBHOOK_SECRET");

const REGION = "asia-south2";
// Cloud Scheduler is not offered in asia-south2 (Delhi), so the two scheduled
// functions run in asia-south1 (Mumbai). Callables stay in asia-south2 to match
// the client (functionsProvider).
const SCHEDULER_REGION = "asia-south1";
/** Per-hour service charge for a TravAcser serving one traveller. */
const RATE_SOLO_INR = 149;
/** Per-hour service charge for a TravAcser serving two travellers. */
const RATE_PAIR_INR = 210;
/** Flat travel cost (INR) charged PER TravAcser (× number of TravAcsers). */
const TRAVEL_COST_INR = 100;
/** Time after trip completion for expense submission and admin review. */
const PAYMENT_REVIEW_MS = 90 * 60 * 1000;

/**
 * Billed hours for `minutes` under the company rounding rule: minimum 1 hour,
 * then after the first hour extra minutes past each whole hour round as ≤14→0,
 * 15–40→+0.5h, 41–60→+1h (applies to every subsequent hour).
 */
function billedHours(minutes: number): number {
  if (minutes <= 60) return 1;
  const whole = Math.floor(minutes / 60);
  const extra = minutes - whole * 60;
  const add = extra <= 14 ? 0 : extra <= 40 ? 0.5 : 1;
  return whole + add;
}

/**
 * How many of `n` TravAcsers serve two travellers (the ₹210 rate) given
 * `travellers` on the trip, distributed as evenly as possible (≤2 each).
 */
function pairServingCount(travellers: number, n: number): number {
  if (n <= 0) return 0;
  return Math.min(Math.max(travellers - n, 0), n);
}

/** India Standard Time offset (UTC+5:30) in milliseconds. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Calendar-date key (YYYY-M-D) for a timestamp in IST, used to compare whether
 * two trips fall on the "same day" for the caller. Returns null for a missing
 * timestamp.
 */
function istDateKey(
  ts: FirebaseFirestore.Timestamp | undefined | null
): string | null {
  if (!ts) return null;
  const d = new Date(ts.toMillis() + IST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}

async function assertNotBanned(uid: string): Promise<void> {
  const profile = (await db.collection("profiles").doc(uid).get()).data();
  const until = profile?.bannedUntil as FirebaseFirestore.Timestamp | undefined;
  if (until && until.toMillis() > Date.now()) {
    throw new HttpsError(
      "permission-denied",
      "Your account is temporarily suspended.",
      {code: "ACCOUNT_BANNED"}
    );
  }
}

/** Max tokens per sendEachForMulticast call (Admin SDK hard limit). */
const FCM_BATCH = 500;

/**
 * Sends a multicast message to many tokens, chunked to the Admin SDK's 500-token
 * limit (a single call rejects beyond that), and prunes tokens the FCM backend
 * reports as permanently invalid. `refByToken` maps each token to its Firestore
 * doc ref so dead tokens can be deleted.
 */
async function sendMulticastChunked(
  tokens: string[],
  refByToken: Record<string, FirebaseFirestore.DocumentReference>,
  notification: {title: string; body: string},
  data: Record<string, string>
): Promise<number> {
  const unique = Array.from(new Set(tokens));
  let successCount = 0;
  const deletions: Promise<unknown>[] = [];
  for (let i = 0; i < unique.length; i += FCM_BATCH) {
    const batch = unique.slice(i, i + FCM_BATCH);
    const resp = await getMessaging().sendEachForMulticast({
      tokens: batch,
      notification,
      data,
      android: {priority: "high"},
    });
    successCount += resp.successCount;
    resp.responses.forEach((r, j) => {
      if (
        !r.success &&
        (r.error?.code === "messaging/registration-token-not-registered" ||
          r.error?.code === "messaging/invalid-registration-token")
      ) {
        const ref = refByToken[batch[j]];
        if (ref) deletions.push(ref.delete());
      }
    });
  }
  await Promise.all(deletions);
  return successCount;
}

/** Sends a data+notification message to all of a user's device tokens. */
async function pushToUser(
  uid: string,
  notification: {title: string; body: string},
  data: Record<string, string>
): Promise<void> {
  const toks = await db.collection("devices").doc(uid).collection("tokens").get();
  if (toks.empty) return;
  const tokens: string[] = [];
  const refByToken: Record<string, FirebaseFirestore.DocumentReference> = {};
  toks.docs.forEach((t) => {
    tokens.push(t.id);
    refByToken[t.id] = t.ref;
  });
  await sendMulticastChunked(tokens, refByToken, notification, data);
}

/**
 * When a request is created with status "broadcast", notify approved + active
 * TravAcsers in the SAME city (region-scoped fan-out). OTP is NOT minted here —
 * it is created at assignment (M4/M5).
 */
export const onRequestCreated = onDocumentCreated(
  "requests/{id}",
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const req = snap.data();
    if (!req || req.status !== "broadcast") return;

    const city: string | undefined = req.serviceCity;
    if (!city) return;

    // Gender restriction (only for a strict same-gender request with a known
    // requester gender): fan out to same-gender TravAcsers first, and stamp when
    // the request should auto-widen to all genders (last 10% of the lead time).
    const genderRestricted = req.genderRestricted === true && !!req.requesterGender;
    const scheduledStart: FirebaseFirestore.Timestamp | undefined = req.scheduledStartAt;
    if (genderRestricted && scheduledStart) {
      const createdMs = snap.createTime?.toMillis() ?? Date.now();
      const startMs = scheduledStart.toMillis();
      const widenAtMs = createdMs + Math.round(0.9 * (startMs - createdMs));
      try {
        await snap.ref.update({genderWidenAt: Timestamp.fromMillis(widenAtMs)});
      } catch (e) {
        // Not fatal for the fan-out, but log it — widenGenderRequests can still
        // recover the widen time from createdAt + scheduledStartAt if this field
        // is missing.
        logger.warn(`Failed to stamp genderWidenAt for ${event.params.id}`, e);
      }
    }

    // Approved, active TravAcsers in the same city.
    let volsQuery = db
      .collection("profiles")
      .where("role", "==", "volunteer")
      .where("verificationStatus", "==", "approved")
      .where("isActive", "==", true)
      .where("serviceCity", "==", city);
    if (genderRestricted) {
      volsQuery = volsQuery.where("gender", "==", req.requesterGender);
    }
    const vols = await volsQuery.get();

    if (vols.empty) {
      logger.info(`No TravAcsers in city=${city} for request ${event.params.id}`);
      return;
    }

    // Gather their device tokens.
    const tokens: string[] = [];
    const refByToken: Record<string, FirebaseFirestore.DocumentReference> = {};
    for (const v of vols.docs) {
      const toks = await db
        .collection("devices")
        .doc(v.id)
        .collection("tokens")
        .get();
      toks.forEach((t) => {
        tokens.push(t.id);
        refByToken[t.id] = t.ref;
      });
    }
    if (tokens.length === 0) {
      logger.info(`No device tokens for city=${city}`);
      return;
    }

    const travellers = req.numTravellers ?? 1;
    const successCount = await sendMulticastChunked(
      tokens,
      refByToken,
      {
        title: "New assistance request",
        body: `A new request in your city · ${travellers} traveller(s)`,
      },
      {
        type: "new_request",
        requestId: event.params.id,
      }
    );

    logger.info(
      `Notified ${successCount}/${tokens.length} devices in ${city} ` +
        `for request ${event.params.id}`
    );
  }
);

/**
 * A TravAcser claims a slot on a request (slot-filling FCFS). A transaction
 * guarantees a request is never over-subscribed. Each acceptance creates a
 * per-TravAcser assignment (with the contact pair) and a private OTP the User
 * shares at meet-up (the TravAcser cannot read it).
 */
export const acceptRequest = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const requestId: string | undefined = req.data?.requestId;
  if (!requestId) {
    throw new HttpsError("invalid-argument", "requestId is required.");
  }

  // Caller must be an approved, active TravAcser (stable; read outside the tx).
  const volSnap = await db.collection("profiles").doc(uid).get();
  const vol = volSnap.data();
  if (
    !vol ||
    vol.role !== "volunteer" ||
    vol.verificationStatus !== "approved" ||
    vol.isActive !== true
  ) {
    throw new HttpsError("permission-denied", "Your account is not an approved, active TravAcser.", {code: "NOT_APPROVED"});
  }

  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(uid);

  const out = await db.runTransaction(async (tx) => {
    // ---- all reads first ----
    const reqDoc = await tx.get(reqRef);
    if (!reqDoc.exists) {
      throw new HttpsError("not-found", "Request not found.");
    }
    const r = reqDoc.data() as FirebaseFirestore.DocumentData;
    if (r.status !== "broadcast") {
      throw new HttpsError("failed-precondition", "This request is no longer open.", {code: "ALREADY_TAKEN"});
    }
    if (r.serviceCity !== vol.serviceCity) {
      throw new HttpsError("failed-precondition", "This request is in another city.", {code: "WRONG_CITY"});
    }
    // Gender gate: a strict same-gender request (with a known requester gender)
    // is limited to same-gender TravAcsers until it auto-widens to all genders.
    const genderRestricted =
      r.genderPreference === "strict_same_gender" &&
      (r.requesterGender === "male" || r.requesterGender === "female" || r.requesterGender === "other");
    if (genderRestricted && r.genderWidened !== true && vol.gender !== r.requesterGender) {
      throw new HttpsError("failed-precondition", "This request is currently limited to a specific gender.", {code: "GENDER_MISMATCH"});
    }
    // The scheduled start has passed — the request can no longer be accepted
    // (its trip window is over; expireStaleRequests will cancel it). Prevents a
    // TravAcser joining a request whose time has already come and gone.
    const schedMs = (r.scheduledStartAt as FirebaseFirestore.Timestamp | undefined)?.toMillis();
    if (schedMs != null && Date.now() >= schedMs) {
      throw new HttpsError("failed-precondition", "This request's scheduled time has passed.", {code: "PAST_START"});
    }
    const existing = await tx.get(assignRef);
    if (existing.exists) {
      // A previously cancelled/declined/expired assignment leaves a doc behind;
      // that must NOT block re-accepting a request that reopened to the feed.
      // Only a still-live assignment (assigned/started/completed) counts as
      // "already accepted".
      const prevStatus = existing.data()?.tripStatus;
      // Idempotent: a still-'assigned' assignment by THIS caller means they
      // already accepted (e.g. a retry after a lost response) — report success
      // without incrementing the slot count again.
      if (prevStatus === "assigned") {
        return {
          requesterId: r.requesterId,
          filled: (r.acceptedCount ?? 0),
          need: (r.numTravAcsers ?? 1),
          idempotent: true,
        };
      }
      const stillLive =
        prevStatus === "started" ||
        prevStatus === "completed" ||
        prevStatus === "closed";
      if (stillLive) {
        throw new HttpsError("already-exists", "You have already accepted this request.", {code: "ALREADY_ACCEPTED"});
      }
    }
    const need: number = r.numTravAcsers ?? 1;
    const accepted: number = r.acceptedCount ?? 0;
    if (accepted >= need) {
      throw new HttpsError("failed-precondition", "All TravAcser slots are filled.", {code: "ALREADY_TAKEN"});
    }
    const reqProfile = (await tx.get(db.collection("profiles").doc(r.requesterId))).data() || {};

    // One accepted trip per day: reject if the caller already has an active
    // assignment (assigned/started) on the SAME calendar date (IST) as this
    // request. Read inside the transaction so all reads precede the writes.
    const targetDay = istDateKey(r.scheduledStartAt);
    if (targetDay) {
      const mine = await tx.get(
        db.collectionGroup("assignments").where("volunteerId", "==", uid)
      );
      const clash = mine.docs.some((d) => {
        const ad = d.data();
        const active = ad.tripStatus === "assigned" || ad.tripStatus === "started";
        return active && istDateKey(ad.scheduledStartAt) === targetDay;
      });
      if (clash) {
        throw new HttpsError(
          "failed-precondition",
          "You can't accept more than one trip on a day.",
          {code: "ONE_PER_DAY"}
        );
      }
    }

    // ---- writes ----
    // Per-TravAcser accept-time estimate = billed hours × the single-traveller
    // rate + ₹100 travel. The final ₹210 (serves-two) split can only be
    // resolved at completion, when the number of TravAcsers on the trip is known.
    const perTravAcserInr =
      Math.round(billedHours(r.expectedDurationMinutes ?? 60) * RATE_SOLO_INR) +
      TRAVEL_COST_INR;
    tx.set(assignRef, {
      volunteerId: uid,
      volunteerName: vol.fullName ?? "",
      volunteerPhone: vol.phone ?? null,
      requesterId: r.requesterId,
      requesterName: r.requesterName ?? reqProfile.fullName ?? "",
      requesterPhone: reqProfile.phone ?? null,
      acceptedAt: FieldValue.serverTimestamp(),
      // denormalized request summary for the TravAcser's My Trips list
      scheduledDate: r.scheduledDate ?? null,
      startTime: r.startTime ?? "",
      expectedDurationMinutes: r.expectedDurationMinutes ?? 60,
      meetingPoint: r.meetingPoint ?? "",
      destination: r.destination ?? "",
      genderPreference: r.genderPreference ?? "any_gender",
      scheduledStartAt: r.scheduledStartAt ?? null,
      numTravellers: r.numTravellers ?? 1,
      amountInrEstimate: perTravAcserInr,
      tripStatus: "assigned",
    });
    const newCount = accepted + 1;
    tx.update(reqRef, {
      acceptedCount: newCount,
      status: newCount >= need ? "assigned" : "broadcast",
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {requesterId: r.requesterId, filled: newCount, need};
  });

  // Notify the requester (best-effort). Skip on an idempotent retry.
  if (!("idempotent" in out)) {
    await pushToUser(
      out.requesterId,
      {
        title: "A TravAcser accepted your request",
        body: `${out.filled} of ${out.need} TravAcser(s) confirmed.`,
      },
      {type: "assignment", requestId, filled: String(out.filled)}
    ).catch((e) => logger.warn("push failed", e));
  }

  return {ok: true, code: "ACCEPTED", slotsRemaining: out.need - out.filled};
});

/**
 * Starts a trip after the TravAcser validates the User's start code. The code is
 * deterministic + validated entirely on the clients (offline); this callable
 * ONLY records the status flip. TravAcser-only (they are the one who enters and
 * validates the User's code). The trip may start early (the parties often meet
 * before the scheduled time) — billing runs from the recorded `startedAt`. The
 * User is notified so both sides see "trip started".
 */
export const startTrip = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId, volunteerId} = req.data ?? {};
  if (!requestId || !volunteerId) {
    throw new HttpsError("invalid-argument", "requestId and volunteerId are required.");
  }
  if (uid !== volunteerId) {
    throw new HttpsError("permission-denied", "Only the TravAcser can start the trip.");
  }
  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(volunteerId);
  let requesterId: string | undefined;
  let alreadyStarted = false;
  await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    const r = reqDoc.data();
    if (!r) throw new HttpsError("not-found", "Request not found.");
    requesterId = r.requesterId;
    const a = (await tx.get(assignRef)).data();
    if (!a) throw new HttpsError("not-found", "Assignment not found.");
    if (a.volunteerId !== uid) {
      throw new HttpsError("permission-denied", "This is not your trip.");
    }
    // Idempotent: if this trip is already started (e.g. a retry after a lost
    // response), treat it as success rather than erroring.
    if (a.tripStatus === "started") {
      alreadyStarted = true;
      return;
    }
    if (a.tripStatus !== "assigned") {
      throw new HttpsError("failed-precondition", "This trip can no longer be started.", {code: "INVALID_STATE"});
    }
    // Starting the trip implicitly resolves any pending reschedule confirmation
    // (the TravAcser is clearly proceeding). Clear the pending fields so the
    // expiry job / a late decline can never cancel a now-started trip.
    tx.update(assignRef, {
      tripStatus: "started",
      startedAt: FieldValue.serverTimestamp(),
      otpStartedAt: FieldValue.serverTimestamp(),
      rescheduleStatus: FieldValue.delete(),
      rescheduleDeadlineAt: FieldValue.delete(),
    });
    // Freeze the parent request once the trip is underway so no further
    // TravAcser can accept a leftover slot on a partially-filled request (which
    // otherwise stays 'broadcast'). It also drops out of the available feed.
    if (r.status === "broadcast" || r.status === "assigned") {
      tx.update(reqRef, {status: "started", updatedAt: FieldValue.serverTimestamp()});
    }
  });
  // Notify the User that their code was validated and the trip has started
  // (skip the push on an idempotent retry — they were already notified).
  if (requesterId && !alreadyStarted) {
    await pushToUser(
      requesterId,
      {title: "Trip started", body: "Your TravAcser validated your start code — the trip is now in progress."},
      {type: "trip_started", requestId}
    ).catch(() => {});
  }
  return {ok: true, code: "STARTED"};
});

/**
 * Ends/completes a trip (by any TravAcser on it or the requester). The caller's
 * assignment must have been started; billing is anchored to each TravAcser's
 * recorded `startedAt`. One party ending concludes the trip for EVERYONE: all
 * `started` assignments are billed and any unstarted ones are closed, then the
 * request is marked completed.
 */
export const completeTrip = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const requestId: string | undefined = req.data?.requestId;
  const volunteerId: string | undefined = req.data?.volunteerId;
  if (!requestId || !volunteerId) {
    throw new HttpsError("invalid-argument", "requestId and volunteerId are required.");
  }

  const reqRef = db.collection("requests").doc(requestId);

  const out = await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    if (!reqDoc.exists) throw new HttpsError("not-found", "Request not found.");
    const r = reqDoc.data() as FirebaseFirestore.DocumentData;
    // Authorize: only the TravAcser can end a trip (the one who ran it). The
    // User never ends the trip — they only pay afterwards. One TravAcser ending
    // concludes the whole trip for everyone (conclude-all below).
    if (uid !== volunteerId) {
      throw new HttpsError("permission-denied", "Only the TravAcser can end the trip.");
    }
    const assignsSnap = await tx.get(reqRef.collection("assignments"));
    const callerDoc = assignsSnap.docs.find((d) => d.id === volunteerId);
    if (!callerDoc) throw new HttpsError("not-found", "Assignment not found.");
    // Idempotent: if the trip is already completed (e.g. a retry after a lost
    // response, or the other party ended it first via conclude-all), report
    // success instead of erroring with NOT_STARTED.
    if (callerDoc.data().tripStatus === "completed" || r.status === "completed") {
      return {requesterId: r.requesterId, notifyVolunteerIds: [] as string[], alreadyDone: true};
    }
    if (callerDoc.data().tripStatus !== "started") {
      throw new HttpsError("failed-precondition", "This trip must be started before it can be ended.", {code: "NOT_STARTED"});
    }
    const callerScheduled = callerDoc.data().scheduledStartAt as
      | FirebaseFirestore.Timestamp
      | undefined;
    // A trip may START early (the parties meet sooner), but it can never be
    // ENDED before its scheduled start time.
    if (callerScheduled && Date.now() < callerScheduled.toMillis()) {
      throw new HttpsError("failed-precondition", "This trip can't be ended before its scheduled start time.", {code: "EARLY_END"});
    }

    // Item 5: one party ending concludes the trip for EVERY TravAcser. Bill all
    // `started` assignments together and close any that never started.
    const started = assignsSnap.docs.filter(
      (d) => d.data().tripStatus === "started"
    );
    // Deterministic even split of the ₹210 (serves-two) rate across the
    // TravAcsers who are being billed (sort by id so retries are stable).
    started.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    const travellers: number = r.numTravellers ?? started.length;
    const pairCount = pairServingCount(travellers, started.length);
    const nowMs = Date.now();
    const notifyVolunteerIds: string[] = [];
    let tripTotalInr = 0;
    started.forEach((d, i) => {
      const a = d.data();
      const startMs =
        (a.startedAt as FirebaseFirestore.Timestamp | undefined)?.toMillis() ??
        (a.scheduledStartAt as FirebaseFirestore.Timestamp | undefined)?.toMillis() ??
        nowMs;
      const minutes = Math.max(1, Math.round((nowMs - startMs) / 60000));
      const rate = i < pairCount ? RATE_PAIR_INR : RATE_SOLO_INR;
      const serviceInr = Math.round(billedHours(minutes) * rate);
      const amountInr = serviceInr + TRAVEL_COST_INR;
      tripTotalInr += amountInr;
      tx.update(d.ref, {
        tripStatus: "completed",
        endedAt: FieldValue.serverTimestamp(),
        durationMinutes: minutes,
        serviceChargeInr: serviceInr,
        travelCostInr: TRAVEL_COST_INR,
        amountInr,
        paymentStatus: "pending",
        paymentReviewEndsAt: Timestamp.fromMillis(nowMs + PAYMENT_REVIEW_MS),
        expenseClaimStatus: "not_submitted",
      });
      notifyVolunteerIds.push(d.id);
    });
    // Any assignment that never started is closed (no bill) so the trip fully
    // concludes for everyone.
    assignsSnap.docs.forEach((d) => {
      if (d.data().tripStatus === "assigned") {
        tx.update(d.ref, {tripStatus: "closed"});
      }
    });
    // The whole trip is now concluded. The User pays ONE total for the whole
    // trip (all TravAcsers) to the app's payment account; the admin team
    // distributes each TravAcser's share manually afterwards. The per-assignment
    // amounts above are kept only as the breakdown/payout reference.
    tx.update(reqRef, {
      status: "completed",
      completedBy: uid,
      tripAmountInr: tripTotalInr,
      paymentStatus: "pending",
      paymentReviewStatus: "pending",
      paymentReviewStartedAt: FieldValue.serverTimestamp(),
      paymentReviewEndsAt: Timestamp.fromMillis(nowMs + PAYMENT_REVIEW_MS),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {requesterId: r.requesterId, notifyVolunteerIds, billedCount: started.length};
  });

  // Notify the requester and every billed TravAcser that the trip ended. This
  // is NOT a payment notification — amounts are only "pending" here. On an
  // idempotent no-op retry there is nobody new to notify.
  await Promise.all([
    ...(out.notifyVolunteerIds.length > 0
      ? [pushToUser(out.requesterId, {title: "Trip ended", body: "Your trip is complete. Please clear the payment to finish."}, {type: "trip_completed", requestId}).catch(() => {})]
      : []),
    ...out.notifyVolunteerIds.map((v) =>
      pushToUser(v, {title: "Trip ended", body: "The trip was ended — payment is pending from the User."}, {type: "trip_completed", requestId}).catch(() => {})
    ),
  ]);

  return {ok: true, code: "COMPLETED"};
});

/**
 * The User reschedules a trip (new date + time) before it starts. Updates the
 * request and every still-assigned assignment with the new schedule.
 */
export const rescheduleTrip = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId, scheduledDateMs, startTime, scheduledStartAtMs} = req.data ?? {};
  if (
    !requestId ||
    typeof scheduledDateMs !== "number" ||
    typeof scheduledStartAtMs !== "number" ||
    !startTime
  ) {
    throw new HttpsError("invalid-argument", "requestId, scheduledDateMs, startTime, scheduledStartAtMs required.");
  }
  // The new start must be a bounded future time within the reschedule window
  // (up to the day after tomorrow) — reject past or out-of-window values a
  // tampered client could send. Beyond that the User is asked to create a new
  // trip instead.
  const nowMs = Date.now();
  if (
    scheduledStartAtMs < nowMs + 60000 ||
    scheduledStartAtMs > nowMs + 3 * 24 * 60 * 60000
  ) {
    throw new HttpsError("invalid-argument", "You can only reschedule up to the day after tomorrow. Please create a new trip instead.", {code: "BAD_SCHEDULE"});
  }

  const reqRef = db.collection("requests").doc(requestId);
  const volunteerIds: string[] = [];
  await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    const r = reqDoc.data();
    if (!r) throw new HttpsError("not-found", "Request not found.");
    if (r.requesterId !== uid) {
      throw new HttpsError("permission-denied", "Only the User can reschedule.");
    }
    if (r.status !== "broadcast" && r.status !== "assigned") {
      throw new HttpsError("failed-precondition", "This trip can no longer be rescheduled.", {code: "INVALID_STATE"});
    }
    const existingStart: FirebaseFirestore.Timestamp | undefined = r.scheduledStartAt;
    // A trip is "started" only if it was accepted AND its time has arrived. An
    // unaccepted (acceptedCount 0) request never starts on time alone, so it
    // stays reschedulable even if its original time has passed.
    const accepted: number = r.acceptedCount ?? 0;
    if (accepted > 0 && existingStart && Date.now() >= existingStart.toMillis()) {
      throw new HttpsError("failed-precondition", "The trip has already started.", {code: "ALREADY_STARTED"});
    }
    const assigns = await tx.get(reqRef.collection("assignments"));
    // A trip that has actually started (even early, before its scheduled time)
    // can only be ended — never rescheduled.
    if (assigns.docs.some((d) => d.data().tripStatus === "started")) {
      throw new HttpsError("failed-precondition", "The trip has already started.", {code: "ALREADY_STARTED"});
    }
    const newDate = Timestamp.fromMillis(scheduledDateMs);
    const newStartAt = Timestamp.fromMillis(scheduledStartAtMs);
    // Each still-assigned TravAcser must re-confirm the new time before the slot
    // is auto-released and the request reopens (enforced by
    // expireRescheduleConfirmations). The window is 10% of the remaining lead
    // time, but never less than 10 minutes (so a short-notice reschedule can't
    // release the slot almost instantly) and never more than the remaining time.
    const remainingMs = Math.max(0, scheduledStartAtMs - Date.now());
    const windowMs = Math.min(
      remainingMs,
      Math.max(10 * 60000, Math.round(remainingMs * 0.1))
    );
    const rescheduleDeadlineAt = Timestamp.fromMillis(Date.now() + windowMs);
    tx.update(reqRef, {
      scheduledDate: newDate,
      startTime,
      scheduledStartAt: newStartAt,
      // Let the "no TravAcser found" warning fire again for the new time.
      noTravAcserNotifiedAt: FieldValue.delete(),
      // A gender-restricted request that moves out re-restricts to same-gender
      // TravAcsers and recomputes its widen point for the new lead time.
      ...(r.genderRestricted === true && !!r.requesterGender
        ? {
          genderWidened: false,
          genderWidenAt: Timestamp.fromMillis(
            Date.now() + Math.round(0.9 * (scheduledStartAtMs - Date.now()))
          ),
        }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    assigns.docs.forEach((d) => {
      if (d.data().tripStatus === "assigned") {
        volunteerIds.push(d.id);
        tx.update(d.ref, {
          scheduledDate: newDate,
          startTime,
          scheduledStartAt: newStartAt,
          rescheduleStatus: "pending",
          rescheduleDeadlineAt,
        });
      }
    });
  });

  await Promise.all(
    volunteerIds.map((v) =>
      pushToUser(v, {title: "Trip rescheduled", body: "The User changed the trip time. Open TravAcs to continue or cancel."}, {type: "trip_rescheduled", requestId}).catch(() => {})
    )
  );
  return {ok: true, code: "RESCHEDULED"};
});

/**
 * A TravAcser responds to a rescheduled trip: continue (keep the slot) or
 * cancel (release it and reopen the request to the feed).
 */
export const respondReschedule = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId, accept} = req.data ?? {};
  if (!requestId || typeof accept !== "boolean") {
    throw new HttpsError("invalid-argument", "requestId and accept (bool) required.");
  }
  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(uid);
  let requesterId: string | undefined;
  let declined = false;
  await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    const r = reqDoc.data();
    if (!r) throw new HttpsError("not-found", "Request not found.");
    requesterId = r.requesterId;
    const a = (await tx.get(assignRef)).data();
    if (!a) throw new HttpsError("not-found", "You have no assignment here.");
    if (a.rescheduleStatus !== "pending") {
      throw new HttpsError("failed-precondition", "There is no reschedule to respond to.", {code: "NO_PENDING"});
    }
    // A trip that has already started (or is otherwise no longer 'assigned')
    // must never be flipped to cancelled by a reschedule response — it can only
    // be ended. Just clear the stale pending flag and stop.
    if (a.tripStatus !== "assigned") {
      tx.update(assignRef, {
        rescheduleStatus: FieldValue.delete(),
        rescheduleDeadlineAt: FieldValue.delete(),
      });
      return;
    }
    if (accept) {
      tx.update(assignRef, {
        rescheduleStatus: "confirmed",
        rescheduleDeadlineAt: FieldValue.delete(),
      });
    } else {
      tx.update(assignRef, {
        tripStatus: "cancelled",
        rescheduleStatus: "declined",
        rescheduleDeadlineAt: FieldValue.delete(),
      });
      const accepted: number = r.acceptedCount ?? 0;
      tx.update(reqRef, {
        acceptedCount: Math.max(0, accepted - 1),
        status: r.status === "assigned" ? "broadcast" : r.status,
        updatedAt: FieldValue.serverTimestamp(),
      });
      declined = true;
    }
  });
  if (declined && requesterId) {
    await pushToUser(requesterId, {title: "A TravAcser declined the new time", body: "A TravAcser couldn't make the rescheduled trip, so we've reopened your request."}, {type: "trip_cancelled", requestId}).catch(() => {});
  }
  return {ok: true, code: accept ? "CONFIRMED" : "DECLINED"};
});

/**
 * Cancel after acceptance. The caller's role is inferred: a requester cancels
 * the whole request (and all active assignments); a TravAcser releases just
 * their own slot (which reopens the request if it was full).
 */
export const cancelTrip = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId} = req.data ?? {};
  if (!requestId) throw new HttpsError("invalid-argument", "requestId required.");

  const reqRef = db.collection("requests").doc(requestId);
  const notify: {uid: string; title: string; body: string}[] = [];
  await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    const r = reqDoc.data();
    if (!r) throw new HttpsError("not-found", "Request not found.");
    if (r.status === "completed" || r.status === "cancelled") {
      throw new HttpsError("failed-precondition", "This trip can no longer be cancelled.", {code: "INVALID_STATE"});
    }
    const assigns = await tx.get(reqRef.collection("assignments"));
    const isRequester = r.requesterId === uid;
    const myAssign = assigns.docs.find((d) => d.id === uid);
    if (!isRequester && !myAssign) {
      throw new HttpsError("permission-denied", "You are not part of this trip.");
    }

    if (isRequester) {
      // A started trip can only be ended, never cancelled.
      if (assigns.docs.some((d) => d.data().tripStatus === "started")) {
        throw new HttpsError("failed-precondition", "A started trip can't be cancelled — it can only be ended.", {code: "TRIP_STARTED"});
      }
      tx.update(reqRef, {status: "cancelled", updatedAt: FieldValue.serverTimestamp()});
      assigns.docs.forEach((d) => {
        const s = d.data().tripStatus;
        if (s === "assigned" || s === "started") {
          // Clear any pending reschedule so the expiry job can't later act on a
          // now-cancelled assignment (which would double-decrement the count).
          tx.update(d.ref, {
            tripStatus: "cancelled",
            cancelledBy: "requester",
            rescheduleStatus: FieldValue.delete(),
            rescheduleDeadlineAt: FieldValue.delete(),
          });
          notify.push({uid: d.id, title: "Trip cancelled", body: "The User cancelled the trip."});
        }
      });
    } else {
      const s = myAssign!.data().tripStatus;
      if (s === "started") {
        throw new HttpsError("failed-precondition", "A started trip can't be cancelled — it can only be ended.", {code: "TRIP_STARTED"});
      }
      if (s !== "assigned") {
        throw new HttpsError("failed-precondition", "This trip can no longer be cancelled.", {code: "INVALID_STATE"});
      }
      tx.update(myAssign!.ref, {
        tripStatus: "cancelled",
        cancelledBy: "volunteer",
        rescheduleStatus: FieldValue.delete(),
        rescheduleDeadlineAt: FieldValue.delete(),
      });
      const accepted: number = r.acceptedCount ?? 0;
      tx.update(reqRef, {
        acceptedCount: Math.max(0, accepted - 1),
        // Reopen for others if it had been filled.
        status: r.status === "assigned" ? "broadcast" : r.status,
        updatedAt: FieldValue.serverTimestamp(),
      });
      notify.push({uid: r.requesterId, title: "A TravAcser cancelled", body: "A TravAcser cancelled their assignment."});
    }
  });

  await Promise.all(
    notify.map((n) =>
      pushToUser(n.uid, {title: n.title, body: n.body}, {type: "trip_cancelled", requestId}).catch(() => {})
    )
  );
  return {ok: true, code: "CANCELLED"};
});

/**
 * A completed-trip TravAcser submits an optional additional travel-cost claim
 * during the 90-minute review window. Receipt upload happens directly to the
 * guarded Storage path; this callable records only the validated path.
 */
export const submitTravelExpense = onCall({region: REGION, invoker: "public"}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId, additionalTravelCostInr, receiptPath} = req.data ?? {};
  if (
    typeof requestId !== "string" ||
    !Number.isInteger(additionalTravelCostInr) ||
    additionalTravelCostInr < 0 ||
    additionalTravelCostInr > 10000 ||
    (receiptPath != null &&
      (typeof receiptPath !== "string" ||
        !receiptPath.startsWith(`payment-receipts/${requestId}/${uid}/`)))
  ) {
    throw new HttpsError("invalid-argument", "Invalid travel expense request.");
  }
  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(uid);
  await db.runTransaction(async (tx) => {
    const r = (await tx.get(reqRef)).data();
    const a = (await tx.get(assignRef)).data();
    if (!r || !a) throw new HttpsError("not-found", "Completed trip not found.");
    if (a.volunteerId !== uid || a.tripStatus !== "completed") {
      throw new HttpsError("permission-denied", "This is not your completed trip.");
    }
    const reviewEndsAt = r.paymentReviewEndsAt as Timestamp | undefined;
    if (
      r.paymentReviewStatus !== "pending" ||
      !reviewEndsAt ||
      Date.now() >= reviewEndsAt.toMillis()
    ) {
      throw new HttpsError(
        "failed-precondition",
        "The travel expense review window has closed.",
        {code: "REVIEW_CLOSED"}
      );
    }
    tx.update(assignRef, {
      additionalTravelCostClaimedInr: additionalTravelCostInr,
      receiptStoragePath: receiptPath ?? FieldValue.delete(),
      expenseClaimStatus: "submitted",
      expenseSubmittedAt: FieldValue.serverTimestamp(),
    });
  });
  return {ok: true, code: "EXPENSE_SUBMITTED"};
});

/** Admin adjusts one TravAcser's travel compensation during review. */
export const setTravelCompensation = onCall({region: REGION, invoker: "public"}, async (req) => {
  if (req.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin only.");
  }
  const {requestId, volunteerId, travelCostInr} = req.data ?? {};
  if (
    typeof requestId !== "string" ||
    typeof volunteerId !== "string" ||
    !Number.isInteger(travelCostInr) ||
    travelCostInr < 0 ||
    travelCostInr > 20000
  ) {
    throw new HttpsError("invalid-argument", "Invalid travel compensation.");
  }
  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(volunteerId);
  await db.runTransaction(async (tx) => {
    const r = (await tx.get(reqRef)).data();
    const a = (await tx.get(assignRef)).data();
    if (!r || !a || a.tripStatus !== "completed") {
      throw new HttpsError("not-found", "Completed trip not found.");
    }
    const reviewEndsAt = r.paymentReviewEndsAt as Timestamp | undefined;
    if (
      r.requesterPaidAt ||
      r.paymentReviewStatus !== "pending" ||
      !reviewEndsAt ||
      Date.now() >= reviewEndsAt.toMillis()
    ) {
      throw new HttpsError(
        "failed-precondition",
        "This payment review is already closed.",
        {code: "REVIEW_CLOSED"}
      );
    }
    const oldTravel: number = a.travelCostInr ?? TRAVEL_COST_INR;
    const service: number = a.serviceChargeInr ??
      Math.max(0, (a.amountInr ?? 0) - oldTravel);
    const delta = travelCostInr - oldTravel;
    tx.update(assignRef, {
      travelCostInr,
      amountInr: service + travelCostInr,
      approvedByAdmin: req.auth!.uid,
      expenseClaimStatus: "reviewed",
      expenseReviewedAt: FieldValue.serverTimestamp(),
    });
    tx.update(reqRef, {
      tripAmountInr: Math.max(0, (r.tripAmountInr ?? 0) + delta),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return {ok: true, code: "COMPENSATION_UPDATED"};
});

/** Admin closes review early; otherwise the scheduler closes it at 90 minutes. */
export const finalizePaymentReview = onCall({region: REGION, invoker: "public"}, async (req) => {
  if (req.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin only.");
  }
  const {requestId} = req.data ?? {};
  if (typeof requestId !== "string") {
    throw new HttpsError("invalid-argument", "requestId is required.");
  }
  const ref = db.collection("requests").doc(requestId);
  await db.runTransaction(async (tx) => {
    const r = (await tx.get(ref)).data();
    if (!r) throw new HttpsError("not-found", "Trip not found.");
    if (r.requesterPaidAt) {
      throw new HttpsError("failed-precondition", "This trip is already paid.");
    }
    if (r.paymentReviewStatus === "ready") return;
    if (r.status !== "completed" || r.paymentReviewStatus !== "pending") {
      throw new HttpsError(
        "failed-precondition",
        "This trip is not awaiting payment review.",
        {code: "INVALID_STATE"}
      );
    }
    tx.update(ref, {
      paymentReviewStatus: "ready",
      paymentReviewFinalizedAt: FieldValue.serverTimestamp(),
      paymentReviewFinalizedBy: req.auth!.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return {ok: true, code: "PAYMENT_READY"};
});


/**
 * Creates a Razorpay order for the WHOLE trip's total (all TravAcsers) and
 * returns the order id + key id so the client can open the checkout. Requester
 * only. The User makes ONE payment for the whole trip to the app's payment
 * account; the admin team distributes each TravAcser's share manually. The Key
 * Secret stays server-side (Secret Manager).
 */
export const createRazorpayOrder = onCall(
  {region: REGION, secrets: [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET]},
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
    await assertNotBanned(uid);
    const {requestId} = req.data ?? {};
    if (!requestId) {
      throw new HttpsError("invalid-argument", "requestId required.");
    }
    const reqRef = db.collection("requests").doc(requestId);
    // Atomically close an expired review and lock in its current amount. Once
    // ready, compensation edits are rejected, so the total cannot change while
    // the matching Razorpay order is being created.
    const r = await db.runTransaction(async (tx) => {
      const current = (await tx.get(reqRef)).data();
      if (!current) throw new HttpsError("not-found", "Trip not found.");
      if (current.requesterId !== uid) {
        throw new HttpsError("permission-denied", "Only the User can pay.");
      }
      if (current.status !== "completed") {
        throw new HttpsError("failed-precondition", "The trip is not completed yet.", {code: "INVALID_STATE"});
      }
      if (current.requesterPaidAt) {
        throw new HttpsError("failed-precondition", "This trip is already paid.", {code: "ALREADY_PAID"});
      }
      const reviewEndsAt =
        current.paymentReviewEndsAt as Timestamp | undefined;
      const reviewExpired =
        reviewEndsAt != null && Date.now() >= reviewEndsAt.toMillis();
      if (current.paymentReviewStatus !== "ready" && !reviewExpired) {
        throw new HttpsError(
          "failed-precondition",
          "The payment amount is still under review.",
          {code: "PAYMENT_REVIEW_PENDING"}
        );
      }
      if (reviewExpired && current.paymentReviewStatus !== "ready") {
        tx.update(reqRef, {
          paymentReviewStatus: "ready",
          paymentReviewFinalizedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return current;
    });
    const amountInr: number = r.tripAmountInr ?? 0;
    if (amountInr <= 0) {
      throw new HttpsError("failed-precondition", "There is nothing to pay for this trip.", {code: "NO_AMOUNT"});
    }
    const billedInr = amountInr;
    const keyId = RAZORPAY_KEY_ID.value();
    // Idempotent: reuse a previously-created order for this still-unpaid trip
    // rather than minting (and overwriting the stored id with) a new one — a
    // retry could otherwise orphan an order the User already paid. Only reuse it
    // when it was created under the *current* key AND for the *current* charge
    // amount (an old-key or old-amount order can't load / would over-charge).
    if (
      r.razorpayOrderId &&
      r.razorpayKeyId === keyId &&
      r.razorpayAmountInr === billedInr
    ) {
      return {
        orderId: r.razorpayOrderId,
        keyId,
        amountPaise: billedInr * 100,
        amountInr: billedInr,
        currency: "INR",
      };
    }
    const auth = Buffer.from(`${keyId}:${RAZORPAY_KEY_SECRET.value()}`).toString("base64");
    const resp = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {"Content-Type": "application/json", "Authorization": `Basic ${auth}`},
      body: JSON.stringify({
        amount: billedInr * 100, // paise
        currency: "INR",
        receipt: `${requestId}`.slice(0, 40),
        notes: {requestId},
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      logger.error("Razorpay order creation failed", {status: resp.status, text});
      throw new HttpsError("internal", "Could not start the payment. Please try again.");
    }
    const order = (await resp.json()) as {id: string};
    // Store the new order id in a transaction so concurrent createRazorpayOrder
    // calls can't clobber each other: if another call already stored a live
    // order (same key + amount) for this still-unpaid trip, KEEP that one and
    // abandon the order we just minted (it simply expires unpaid on Razorpay) —
    // otherwise two stored ids would diverge and one payment would fail
    // ORDER_MISMATCH. The first writer wins; everyone converges to one order.
    const finalOrderId = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(reqRef)).data();
      if (!cur) throw new HttpsError("not-found", "Trip not found.");
      if (cur.requesterPaidAt) {
        throw new HttpsError("failed-precondition", "This trip is already paid.", {code: "ALREADY_PAID"});
      }
      if (
        cur.paymentReviewStatus !== "ready" ||
        cur.tripAmountInr !== billedInr
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The payment amount changed. Please try again.",
          {code: "PAYMENT_AMOUNT_CHANGED"}
        );
      }
      if (
        cur.razorpayOrderId &&
        cur.razorpayKeyId === keyId &&
        cur.razorpayAmountInr === billedInr
      ) {
        return cur.razorpayOrderId as string; // another call won the race
      }
      tx.update(reqRef, {
        razorpayOrderId: order.id,
        razorpayKeyId: keyId,
        razorpayAmountInr: billedInr,
      });
      return order.id;
    });
    return {
      orderId: finalOrderId,
      keyId,
      amountPaise: billedInr * 100,
      amountInr: billedInr,
      currency: "INR",
    };
  }
);

/**
 * Verifies a Razorpay payment signature (HMAC-SHA256 with the Key Secret) and,
 * if valid, marks the WHOLE trip paid — the single payment covers every
 * TravAcser on the trip. Requester only. The admin team distributes each
 * TravAcser's share manually afterwards.
 */
export const verifyRazorpayPayment = onCall(
  {region: REGION, secrets: [RAZORPAY_KEY_SECRET]},
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
    await assertNotBanned(uid);
    const {requestId, razorpayOrderId, razorpayPaymentId, razorpaySignature} =
      req.data ?? {};
    if (!requestId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new HttpsError("invalid-argument", "Missing payment verification fields.");
    }
    const expected = crypto
      .createHmac("sha256", RAZORPAY_KEY_SECRET.value())
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest("hex");
    const sigOk =
      expected.length === String(razorpaySignature).length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(razorpaySignature)));
    if (!sigOk) {
      throw new HttpsError("permission-denied", "The payment could not be verified.", {code: "BAD_SIGNATURE"});
    }
    const reqRef = db.collection("requests").doc(requestId);
    const volunteerIds: string[] = [];
    await db.runTransaction(async (tx) => {
      const reqDoc = await tx.get(reqRef);
      const r = reqDoc.data();
      if (!r) throw new HttpsError("not-found", "Trip not found.");
      if (r.requesterId !== uid) {
        throw new HttpsError("permission-denied", "Only the User can pay.");
      }
      if (r.status !== "completed") {
        throw new HttpsError("failed-precondition", "The trip is not completed yet.", {code: "INVALID_STATE"});
      }
      if (r.razorpayOrderId !== razorpayOrderId) {
        throw new HttpsError("failed-precondition", "The payment order did not match this trip.", {code: "ORDER_MISMATCH"});
      }
      // All reads first (Firestore transactions require reads before writes).
      const assigns = await tx.get(reqRef.collection("assignments"));
      // Mark the whole trip paid.
      tx.update(reqRef, {
        razorpayPaymentId,
        requesterPaidAt: r.requesterPaidAt ?? FieldValue.serverTimestamp(),
        paymentStatus: "confirmed",
        updatedAt: FieldValue.serverTimestamp(),
      });
      // Reflect the trip payment on each billed assignment so the TravAcser's
      // history shows it as paid (their payout from admin is handled off-app).
      assigns.docs.forEach((d) => {
        if (d.data().tripStatus === "completed") {
          volunteerIds.push(d.id);
          tx.update(d.ref, {
            requesterPaidAt: d.data().requesterPaidAt ?? FieldValue.serverTimestamp(),
            paymentStatus: "confirmed",
          });
        }
      });
    });
    await Promise.all(
      volunteerIds.map((v) =>
        pushToUser(v, {title: "Payment received", body: "The User paid for the trip. Your share will be transferred by the team."}, {type: "payment_marked", requestId}).catch(() => {})
      )
    );
    return {ok: true, code: "PAID"};
  }
);

/**
 * Razorpay WEBHOOK — durable, server-side payment reconciliation. Razorpay POSTs
 * a signed event here (configure the URL + secret in the Razorpay dashboard).
 * This is the source of truth: even if the app/network dies before the client
 * calls verifyRazorpayPayment, the webhook marks the trip paid. Idempotent —
 * a request already paid is left unchanged. Signature is HMAC-SHA256 of the RAW
 * body with the webhook secret.
 */
export const razorpayWebhook = onRequest(
  {region: REGION, secrets: [RAZORPAY_WEBHOOK_SECRET]},
  async (req, res) => {
    const signature = req.header("x-razorpay-signature");
    const raw = req.rawBody;
    if (!signature || !raw) {
      res.status(400).send("bad request");
      return;
    }
    const expected = crypto
      .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET.value())
      .update(raw)
      .digest("hex");
    const sigOk =
      expected.length === signature.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    if (!sigOk) {
      res.status(401).send("invalid signature");
      return;
    }
    let event: any;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch (_) {
      res.status(400).send("bad json");
      return;
    }
    // Extract the order + payment ids from the events that mean "money captured".
    let orderId: string | undefined;
    let paymentId: string | undefined;
    if (event.event === "payment.captured" || event.event === "order.paid") {
      orderId = event.payload?.payment?.entity?.order_id ??
        event.payload?.order?.entity?.id;
      paymentId = event.payload?.payment?.entity?.id;
    }
    if (!orderId) {
      res.status(200).send("ignored"); // not a paid-event we act on
      return;
    }
    try {
      const q = await db
        .collection("requests")
        .where("razorpayOrderId", "==", orderId)
        .limit(1)
        .get();
      if (q.empty) {
        res.status(200).send("no matching trip");
        return;
      }
      const reqRef = q.docs[0].ref;
      const notify: string[] = [];
      await db.runTransaction(async (tx) => {
        const r = (await tx.get(reqRef)).data();
        if (!r || r.status !== "completed" || r.razorpayOrderId !== orderId) return;
        if (r.requesterPaidAt) return; // already reconciled — idempotent
        const assigns = await tx.get(reqRef.collection("assignments"));
        tx.update(reqRef, {
          razorpayPaymentId: paymentId ?? r.razorpayPaymentId ?? null,
          requesterPaidAt: FieldValue.serverTimestamp(),
          paymentStatus: "confirmed",
          updatedAt: FieldValue.serverTimestamp(),
        });
        assigns.docs.forEach((d) => {
          if (d.data().tripStatus === "completed") {
            notify.push(d.id);
            tx.update(d.ref, {
              requesterPaidAt: d.data().requesterPaidAt ?? FieldValue.serverTimestamp(),
              paymentStatus: "confirmed",
            });
          }
        });
      });
      await Promise.all(
        notify.map((v) =>
          pushToUser(v, {title: "Payment received", body: "The User paid for the trip. Your share will be transferred by the team."}, {type: "payment_marked", requestId: reqRef.id}).catch(() => {})
        )
      );
      res.status(200).send("ok");
    } catch (e) {
      logger.error("razorpayWebhook reconcile failed", e);
      res.status(500).send("error");
    }
  }
);

/** Mutual rating (User↔TravAcser) for a completed assignment. */
export const submitRating = onCall({region: REGION}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Please sign in.");
  await assertNotBanned(uid);
  const {requestId, volunteerId, stars, feedback} = req.data ?? {};
  if (!requestId || !volunteerId || typeof stars !== "number") {
    throw new HttpsError("invalid-argument", "requestId, volunteerId, stars required.");
  }
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw new HttpsError("invalid-argument", "Stars must be a whole number 1–5.");
  }
  if (feedback != null && (typeof feedback !== "string" || feedback.length > 1000)) {
    throw new HttpsError("invalid-argument", "Feedback must be text up to 1000 characters.");
  }
  const reqRef = db.collection("requests").doc(requestId);
  const assignRef = reqRef.collection("assignments").doc(volunteerId);

  await db.runTransaction(async (tx) => {
    const reqDoc = await tx.get(reqRef);
    const r = reqDoc.data();
    if (!r) throw new HttpsError("not-found", "Request not found.");
    const a = (await tx.get(assignRef)).data();
    if (!a) throw new HttpsError("not-found", "Assignment not found.");
    if (a.tripStatus !== "completed") {
      throw new HttpsError("failed-precondition", "Rate after the trip is completed.", {code: "INVALID_STATE"});
    }
    // Who is rating whom?
    let raterRole: "requester" | "volunteer";
    let rateeId: string;
    if (uid === r.requesterId) {
      raterRole = "requester";
      rateeId = volunteerId; // User rates the TravAcser
    } else if (uid === volunteerId) {
      raterRole = "volunteer";
      rateeId = r.requesterId; // TravAcser rates the User
    } else {
      throw new HttpsError("permission-denied", "You are not a party to this trip.");
    }
    const alreadyKey = raterRole === "requester" ? "requesterRatingStars" : "volunteerRatingStars";
    if (a[alreadyKey] != null) {
      throw new HttpsError("already-exists", "You have already rated.", {code: "ALREADY_RATED"});
    }
    // Update ratee profile aggregate.
    const rateeRef = db.collection("profiles").doc(rateeId);
    const ratee = (await tx.get(rateeRef)).data() ?? {};
    const count: number = ratee.ratingCount ?? 0;
    const avg: number = ratee.ratingAvg ?? 0;
    const newCount = count + 1;
    const newAvg = Math.round(((avg * count + stars) / newCount) * 10) / 10;
    tx.update(rateeRef, {ratingAvg: newAvg, ratingCount: newCount});
    // Write the rating onto the assignment.
    const fields = raterRole === "requester"
      ? {requesterRatingStars: stars, requesterRatingFeedback: feedback ?? null}
      : {volunteerRatingStars: stars, volunteerRatingFeedback: feedback ?? null};
    tx.update(assignRef, fields);
  });
  return {ok: true, code: "RATED"};
});

/**
 * Admin logs a manually-booked (e.g. phone) trip into the `tripLogs` telemetry
 * collection. Admin-claim only. Two required fields (user + TravAcser details)
 * plus the trip date; an optional note.
 */
export const logManualTrip = onCall({region: REGION}, async (req) => {
  if (req.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin only.");
  }
  const d = req.data ?? {};
  // `travAcserNames` (item 12) is the new required field; older callers may
  // still send `travAcserDetails` — accept either.
  const travAcsers = d.travAcserNames ?? d.travAcserDetails;
  if (typeof d.userDetails !== "string" || !d.userDetails.trim() ||
      typeof travAcsers !== "string" || !travAcsers.trim() ||
      typeof d.tripDateMs !== "number") {
    throw new HttpsError("invalid-argument", "userDetails, travAcserNames and tripDate are required.");
  }
  // Only persist well-typed, in-range values so a crafted payload can't write a
  // corrupted trip log (e.g. negative counts or "[object Object]").
  const intIn = (v: unknown, lo: number, hi: number): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const GENDER_PREFS = ["any_gender", "prefer_same_gender", "strict_same_gender"];
  const ref = await db.collection("tripLogs").add({
    source: "manual",
    userDetails: d.userDetails.trim(),
    travAcserNames: travAcsers.trim(),
    tripDate: Timestamp.fromMillis(d.tripDateMs),
    // Structured trip details mirroring the request form (all optional).
    startTime: str(d.startTime),
    numTravellers: intIn(d.numTravellers, 1, 10),
    numTravAcsers: intIn(d.numTravAcsers, 1, 10),
    genderPreference:
      GENDER_PREFS.includes(d.genderPreference) ? d.genderPreference : null,
    expectedDurationMinutes: intIn(d.durationMinutes, 0, 100000),
    meetingPoint: str(d.meetingPoint),
    destination: str(d.destination),
    estimatedAmountInr: intIn(d.estimatedAmountInr, 0, 100000000),
    note: str(d.note),
    createdBy: req.auth!.uid,
    createdAt: FieldValue.serverTimestamp(),
  });
  return {ok: true, code: "LOGGED", id: ref.id};
});

/** Admin approves/rejects a TravAcser (admin custom claim required). */
export const setVerification = onCall({region: REGION}, async (req) => {
  if (req.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin only.");
  }
  const {uid, decision, reason} = req.data ?? {};
  if (!uid || (decision !== "approved" && decision !== "rejected")) {
    throw new HttpsError("invalid-argument", "uid and decision (approved|rejected) required.");
  }
  const ref = db.collection("profiles").doc(uid);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.role !== "volunteer") {
    throw new HttpsError("not-found", "TravAcser not found.");
  }
  await ref.update({
    verificationStatus: decision,
    verifiedBy: req.auth!.uid,
    verifiedAt: FieldValue.serverTimestamp(),
    rejectionReason: decision === "rejected" ? (reason ?? null) : FieldValue.delete(),
  });

  await pushToUser(
    uid,
    {
      title: decision === "approved" ? "You're verified" : "Verification update",
      body: decision === "approved"
        ? "You can now view and accept requests."
        : `Your verification was not approved${reason ? ": " + reason : "."}`,
    },
    {type: "verification_result", decision}
  ).catch(() => {});
  return {ok: true, code: decision.toUpperCase()};
});

type DeleteAuthUser = (uid: string) => Promise<void>;

/**
 * Removes account/profile data while preserving anonymized trip history.
 * Exported separately so emulator tests can inject Auth deletion without
 * requiring the Auth emulator.
 */
export async function deleteAccountData(
  uid: string,
  deleteAuthUser: DeleteAuthUser = async (id) => getAuth().deleteUser(id)
): Promise<void> {
  const requesterRequests = await db
    .collection("requests")
    .where("requesterId", "==", uid)
    .get();
  const hasActiveRequest = requesterRequests.docs.some(
    (doc) => !["completed", "cancelled"].includes(doc.data().status)
  );
  if (hasActiveRequest) {
    throw new HttpsError(
      "failed-precondition",
      "Please complete or cancel your active trips before deleting your account."
    );
  }
  const hasPendingRequesterPayment = requesterRequests.docs.some((doc) => {
    const data = doc.data();
    return (
      data.status === "completed" &&
      !data.requesterPaidAt &&
      typeof data.tripAmountInr === "number" &&
      data.tripAmountInr > 0
    );
  });
  if (hasPendingRequesterPayment) {
    throw new HttpsError(
      "failed-precondition",
      "Please clear your pending trip payments before deleting your account."
    );
  }

  const volunteerAssignments = await db
    .collectionGroup("assignments")
    .where("volunteerId", "==", uid)
    .get();
  const hasActiveAssignment = volunteerAssignments.docs.some(
    (doc) => ["assigned", "started"].includes(doc.data().tripStatus)
  );
  if (hasActiveAssignment) {
    throw new HttpsError(
      "failed-precondition",
      "Please complete or cancel your active trips before deleting your account."
    );
  }
  const writer = db.bulkWriter();
  for (const requestDoc of requesterRequests.docs) {
    writer.update(requestDoc.ref, {
      requesterName: "Deleted user",
      requesterGender: FieldValue.delete(),
      requesterAccountDeleted: true,
      requesterAccountDeletedAt: FieldValue.serverTimestamp(),
    });
    const assignments = await requestDoc.ref.collection("assignments").get();
    for (const assignment of assignments.docs) {
      writer.update(assignment.ref, {
        requesterName: "Deleted user",
        requesterPhone: null,
        requesterAccountDeleted: true,
      });
    }
  }
  for (const assignment of volunteerAssignments.docs) {
    writer.update(assignment.ref, {
      volunteerName: "Deleted user",
      volunteerPhone: null,
      volunteerAccountDeleted: true,
    });
  }
  await writer.close();

  await scrubAuditReasons(uid);
  await db.recursiveDelete(db.collection("devices").doc(uid));
  await db.recursiveDelete(db.collection("profiles").doc(uid));
  await deleteAuthUser(uid);
}

/** Permanently removes the signed-in normal account and its profile data. */
export const deleteAccount = onCall(
  {region: REGION, invoker: "public"},
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }
    if (req.auth?.token?.admin === true) {
      throw new HttpsError(
        "permission-denied",
        "Administrator accounts cannot be deleted in the app."
      );
    }
    await deleteAccountData(uid);
    return {ok: true, code: "ACCOUNT_DELETED"};
  }
);

/** Admin temporarily bans or immediately unbans a normal account. */
export const setAccountBan = onCall({region: REGION, invoker: "public"}, async (req) => {
  if (req.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin only.");
  }
  const {uid, bannedUntilMs, reason} = req.data ?? {};
  if (typeof uid !== "string" || !uid) {
    throw new HttpsError("invalid-argument", "uid is required.");
  }
  const ref = db.collection("profiles").doc(uid);
  const snap = await ref.get();
  if (!snap.exists || !["requester", "volunteer"].includes(snap.data()?.role)) {
    throw new HttpsError("not-found", "User or TravAcser not found.");
  }
  if (bannedUntilMs == null) {
    await ref.update({
      bannedUntil: FieldValue.delete(),
      banReason: FieldValue.delete(),
      bannedBy: FieldValue.delete(),
      bannedAt: FieldValue.delete(),
      banLiftedAt: FieldValue.serverTimestamp(),
      banLiftedBy: req.auth!.uid,
    });
    return {ok: true, code: "UNBANNED"};
  }
  if (
    typeof bannedUntilMs !== "number" ||
    !Number.isFinite(bannedUntilMs) ||
    bannedUntilMs <= Date.now() ||
    bannedUntilMs > Date.now() + 366 * 24 * 60 * 60000 ||
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.trim().length > 500
  ) {
    throw new HttpsError(
      "invalid-argument",
      "A future ban end time and a reason are required."
    );
  }
  await ref.update({
    bannedUntil: Timestamp.fromMillis(bannedUntilMs),
    banReason: reason.trim(),
    bannedBy: req.auth!.uid,
    bannedAt: FieldValue.serverTimestamp(),
    banLiftedAt: FieldValue.delete(),
    banLiftedBy: FieldValue.delete(),
  });
  await pushToUser(
    uid,
    {
      title: "Account temporarily suspended",
      body: "Open TravAcs for details about this temporary suspension.",
    },
    {type: "account_banned"}
  ).catch(() => {});
  return {ok: true, code: "BANNED"};
});

/**
 * Closes untouched payment reviews after 90 minutes. The computed trip amount
 * remains unchanged unless an admin adjusted a TravAcser's compensation.
 */
export const finalizeExpiredPaymentReviews = onSchedule(
  {
    region: SCHEDULER_REGION,
    schedule: "every 5 minutes",
    timeZone: "Asia/Kolkata",
  },
  async () => {
    const snap = await db
      .collection("requests")
      .where("paymentReviewStatus", "==", "pending")
      .where("paymentReviewEndsAt", "<=", Timestamp.now())
      .get();
    for (const doc of snap.docs) {
      try {
        await db.runTransaction(async (tx) => {
          const current = (await tx.get(doc.ref)).data();
          const endsAt = current?.paymentReviewEndsAt as Timestamp | undefined;
          if (
            !current ||
            current.status !== "completed" ||
            current.requesterPaidAt ||
            current.paymentReviewStatus !== "pending" ||
            !endsAt ||
            endsAt.toMillis() > Date.now()
          ) {
            return;
          }
          tx.update(doc.ref, {
            paymentReviewStatus: "ready",
            paymentReviewFinalizedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        });
      } catch (error) {
        logger.error(`Failed to finalize payment review ${doc.id}`, error);
      }
    }
  }
);

/**
 * Periodically auto-expires unaccepted requests (item 2):
 *   • within 30 min of the scheduled start, still unaccepted → warn the User
 *     once ("we couldn't find a TravAcser; reschedule or it will be cancelled").
 *   • at/after the scheduled start, still unaccepted → auto-cancel + notify.
 */
export const expireStaleRequests = onSchedule(
  {region: SCHEDULER_REGION, schedule: "every 5 minutes"},
  async () => {
    const now = Date.now();
    const soon = Timestamp.fromMillis(now + 30 * 60000);
    const snap = await db
      .collection("requests")
      .where("status", "==", "broadcast")
      .where("scheduledStartAt", "<=", soon)
      .get();
    for (const doc of snap.docs) {
      let action: "cancelled" | "warned" | null = null;
      let requesterId: string | undefined;
      try {
        await db.runTransaction(async (tx) => {
          const cur = await tx.get(doc.ref);
          const r = cur.data();
          if (!r) return;
          requesterId = r.requesterId;
          // Re-check under the transaction: an accept may have landed between the
          // query above and now, which must NOT be overwritten with "cancelled".
          if (r.status !== "broadcast" || (r.acceptedCount ?? 0) > 0) return;
          const startMs = (r.scheduledStartAt as Timestamp | undefined)?.toMillis();
          if (startMs == null) return;
          if (now >= startMs) {
            tx.update(doc.ref, {
              status: "cancelled",
              cancelReason: "no_travacser",
              updatedAt: FieldValue.serverTimestamp(),
            });
            action = "cancelled";
          } else if (!r.noTravAcserNotifiedAt) {
            // Don't nag immediately after a short-notice trip is created (its
            // T-30 point may already be in the past): only warn once the request
            // has been live for a little while. Falls back to warning when
            // createdAt is missing.
            const createdMs = (r.createdAt as Timestamp | undefined)?.toMillis();
            const settled = createdMs == null || now >= createdMs + 10 * 60000;
            if (settled) {
              tx.update(doc.ref, {noTravAcserNotifiedAt: FieldValue.serverTimestamp()});
              action = "warned";
            }
          }
        });
        if (action && requesterId) {
          if (action === "cancelled") {
            await pushToUser(
              requesterId,
              {title: "Trip auto-cancelled", body: "We couldn't find a TravAcser in time, so your trip was cancelled. You can create a new request."},
              {type: "no_travacser_cancelled", requestId: doc.id}
            ).catch(() => {});
          } else {
            await pushToUser(
              requesterId,
              {title: "No TravAcser yet", body: "Sorry, we couldn't find a TravAcser. You can reschedule, or the trip will be auto-cancelled at its scheduled time."},
              {type: "no_travacser_warning", requestId: doc.id}
            ).catch(() => {});
          }
        }
      } catch (e) {
        logger.warn(`expireStaleRequests failed for ${doc.id}`, e);
      }
    }
  }
);

/**
 * Periodically auto-releases rescheduled assignments the TravAcser didn't
 * confirm before the deadline (item 3): cancels the slot, decrements the count
 * and reopens the request to the feed.
 */
export const expireRescheduleConfirmations = onSchedule(
  {region: SCHEDULER_REGION, schedule: "every 2 minutes"},
  async () => {
    const now = Timestamp.now();
    const snap = await db
      .collectionGroup("assignments")
      .where("rescheduleStatus", "==", "pending")
      .where("rescheduleDeadlineAt", "<=", now)
      .get();
    for (const doc of snap.docs) {
      const reqRef = doc.ref.parent.parent;
      if (!reqRef) continue;
      const volunteerId = doc.data().volunteerId as string | undefined;
      let requesterId: string | undefined;
      try {
        const didExpire = await db.runTransaction(async (tx) => {
          const reqDoc = await tx.get(reqRef);
          const r = reqDoc.data();
          if (!r) return false;
          requesterId = r.requesterId;
          const cur = (await tx.get(doc.ref)).data();
          // Only expire a still-pending assignment that is STILL 'assigned' — a
          // trip that started (or was already cancelled/completed) meanwhile
          // must not be flipped to cancelled or double-decrement the count.
          if (!cur || cur.rescheduleStatus !== "pending" || cur.tripStatus !== "assigned") {
            return false; // changed meanwhile
          }
          tx.update(doc.ref, {
            tripStatus: "cancelled",
            rescheduleStatus: "expired",
            rescheduleDeadlineAt: FieldValue.delete(),
          });
          const accepted: number = r.acceptedCount ?? 0;
          tx.update(reqRef, {
            acceptedCount: Math.max(0, accepted - 1),
            status: r.status === "assigned" ? "broadcast" : r.status,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        // Only notify when the slot was actually released — if the TravAcser
        // confirmed just before the deadline, no expiry happened.
        if (!didExpire) continue;
        if (volunteerId) {
          await pushToUser(volunteerId, {title: "Reschedule expired", body: "You didn't confirm the new trip time in time, so the trip was released."}, {type: "reschedule_expired", requestId: reqRef.id}).catch(() => {});
        }
        if (requesterId) {
          await pushToUser(requesterId, {title: "A TravAcser dropped off", body: "A TravAcser didn't confirm the new time, so we've reopened your request."}, {type: "reschedule_expired", requestId: reqRef.id}).catch(() => {});
        }
      } catch (e) {
        logger.warn(`expireRescheduleConfirmations failed for ${doc.ref.path}`, e);
      }
    }
  }
);

/**
 * Auto-widens a strict same-gender request to ALL genders once only the last
 * 10% of its lead time remains (item: gender matching). It flips `genderWidened`,
 * fans out to the now-eligible (different-gender) TravAcsers in the city, and
 * notifies the requester. Requests that fill or cancel first are skipped.
 */
export const widenGenderRequests = onSchedule(
  {region: SCHEDULER_REGION, schedule: "every 2 minutes"},
  async () => {
    const now = Date.now();
    const snap = await db
      .collection("requests")
      .where("status", "==", "broadcast")
      .where("genderRestricted", "==", true)
      .where("genderWidened", "==", false)
      .get();
    for (const doc of snap.docs) {
      const r0 = doc.data();
      // Prefer the stamped widen anchor; if it's missing (the onRequestCreated
      // stamp failed), recover it from createTime + scheduledStartAt so the
      // request can still widen instead of being stuck restricted forever.
      let widenAtMs = (r0.genderWidenAt as Timestamp | undefined)?.toMillis();
      if (widenAtMs == null) {
        const createdMs =
          (r0.createdAt as Timestamp | undefined)?.toMillis() ??
          doc.createTime?.toMillis();
        const startMs = (r0.scheduledStartAt as Timestamp | undefined)?.toMillis();
        if (createdMs != null && startMs != null) {
          widenAtMs = createdMs + Math.round(0.9 * (startMs - createdMs));
        }
      }
      // Not yet due, or the widen anchor can't be determined.
      if (widenAtMs == null || now < widenAtMs) continue;

      let requesterId: string | undefined;
      let city: string | undefined;
      let requesterGender: string | undefined;
      try {
        const didWiden = await db.runTransaction(async (tx) => {
          const cur = await tx.get(doc.ref);
          const r = cur.data();
          if (!r) return false;
          // Only widen a still-open, still-restricted, not-yet-widened request.
          if (r.status !== "broadcast" || r.genderRestricted !== true || r.genderWidened === true) {
            return false;
          }
          requesterId = r.requesterId;
          city = r.serviceCity;
          requesterGender = r.requesterGender;
          tx.update(doc.ref, {genderWidened: true, updatedAt: FieldValue.serverTimestamp()});
          return true;
        });
        if (!didWiden) continue;

        // Fan out to the newly-eligible TravAcsers (different gender than the
        // requester) in the city — same-gender ones were already notified.
        if (city) {
          const vols = await db
            .collection("profiles")
            .where("role", "==", "volunteer")
            .where("verificationStatus", "==", "approved")
            .where("isActive", "==", true)
            .where("serviceCity", "==", city)
            .get();
          const tokens: string[] = [];
          const refByToken: Record<string, FirebaseFirestore.DocumentReference> = {};
          for (const v of vols.docs) {
            if (v.data().gender === requesterGender) continue; // already reached
            const toks = await db.collection("devices").doc(v.id).collection("tokens").get();
            toks.forEach((t) => {
              tokens.push(t.id);
              refByToken[t.id] = t.ref;
            });
          }
          if (tokens.length > 0) {
            await sendMulticastChunked(
              tokens,
              refByToken,
              {title: "New assistance request", body: "A request in your city is now open to all TravAcsers."},
              {type: "new_request", requestId: doc.id}
            ).catch(() => {});
          }
        }
        if (requesterId) {
          await pushToUser(
            requesterId,
            {title: "Opened to all TravAcsers", body: "We couldn't find a same-gender TravAcser in time, so your request is now open to all genders."},
            {type: "gender_widened", requestId: doc.id}
          ).catch(() => {});
        }
      } catch (e) {
        logger.warn(`widenGenderRequests failed for ${doc.id}`, e);
      }
    }
  }
);
