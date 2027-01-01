// Cloud Functions tests (M10b). The callables are invoked in-process via
// firebase-functions-test, with all Firestore reads/writes hitting the
// Firestore emulator. Run with:
//   firebase emulators:exec --only firestore --project demo-travacs \
//     "npm --prefix functions test"
// (emulators:exec sets FIRESTORE_EMULATOR_HOST + GCLOUD_PROJECT for us.)

import * as assert from "assert";
import * as crypto from "crypto";
import functionsTest from "firebase-functions-test";

const fft = functionsTest({projectId: "demo-travacs"});

import {getFirestore, Timestamp} from "firebase-admin/firestore";
import * as fns from "../src/index";
import {assignmentEvents, profileEvents, requestEvents} from "../src/auditLog";

const db = getFirestore();

const acceptRequest = fft.wrap(fns.acceptRequest);
const completeTrip = fft.wrap(fns.completeTrip);
const startTrip = fft.wrap(fns.startTrip);
const rescheduleTrip = fft.wrap(fns.rescheduleTrip);
const cancelTrip = fft.wrap(fns.cancelTrip);
const respondReschedule = fft.wrap(fns.respondReschedule);
const submitRating = fft.wrap(fns.submitRating);
const setVerification = fft.wrap(fns.setVerification);
const verifyRazorpayPayment = fft.wrap(fns.verifyRazorpayPayment);
const createRazorpayOrder = fft.wrap(fns.createRazorpayOrder);
const finalizePaymentReview = fft.wrap(fns.finalizePaymentReview);
const submitTravelExpense = fft.wrap(fns.submitTravelExpense);
const setTravelCompensation = fft.wrap(fns.setTravelCompensation);
const setAccountBan = fft.wrap(fns.setAccountBan);
const deleteAccount = fft.wrap(fns.deleteAccount);
const logManualTrip = fft.wrap(fns.logManualTrip);
const widenGenderRequests = fft.wrap(fns.widenGenderRequests);
const expireStaleRequests = fft.wrap(fns.expireStaleRequests);
const expireRescheduleConfirmations = fft.wrap(fns.expireRescheduleConfirmations);

const HOUR = 60 * 60000;

// Build a CallableRequest-shaped payload for the wrapped v2 function.
function call(data: any, uid?: string, token: Record<string, any> = {}): any {
  return {data, auth: uid ? {uid, token: {...token}} : undefined};
}

async function clearDb(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  await fetch(
    `http://${host}/emulator/v1/projects/demo-travacs/databases/(default)/documents`,
    {method: "DELETE"}
  );
}

async function approvedVolunteer(id: string, city = "delhi_ncr", gender?: string): Promise<void> {
  await db.doc(`profiles/${id}`).set({
    role: "volunteer",
    verificationStatus: "approved",
    isActive: true,
    fullName: id,
    phone: "+910000000000",
    serviceCity: city,
    ...(gender ? {gender} : {}),
  });
}

async function broadcastRequest(id: string, extra: any = {}): Promise<void> {
  await db.doc(`profiles/alice`).set({role: "requester", fullName: "Alice", phone: "+91999"});
  await db.doc(`requests/${id}`).set({
    requesterId: "alice",
    requesterName: "Alice",
    status: "broadcast",
    serviceCity: "delhi_ncr",
    acceptedCount: 0,
    numTravAcsers: 1,
    numTravellers: 1,
    genderPreference: "prefer_same_gender",
    expectedDurationMinutes: 120,
    startTime: "10:00",
    scheduledStartAt: Timestamp.fromMillis(Date.now() + 24 * HOUR),
    ...extra,
  });
}

after(() => fft.cleanup());
beforeEach(clearDb);

describe("acceptRequest (slot-filling FCFS)", () => {
  it("fills the only slot and denormalizes the trip onto the assignment", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");

    const res: any = await acceptRequest(call({requestId: "r1"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
    assert.equal(res.slotsRemaining, 0);

    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.acceptedCount, 1);
    assert.equal(r.status, "assigned"); // auto-transition when full

    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "assigned");
    assert.equal(a.amountInrEstimate, 398); // 2h × ₹149 (solo) + ₹100 travel
    assert.equal(a.genderPreference, "prefer_same_gender");
    assert.ok(a.scheduledStartAt, "scheduledStartAt denormalized");

    // No OTP secret is created any more (auto-start, M12).
    assert.ok(!(await db.doc("requests/r1/secrets/vol").get()).exists);
  });

  it("rejects a second TravAcser once the request is full", async () => {
    await approvedVolunteer("vol");
    await approvedVolunteer("vol2");
    await broadcastRequest("r1");
    await acceptRequest(call({requestId: "r1"}, "vol"));

    await assert.rejects(
      () => acceptRequest(call({requestId: "r1"}, "vol2")),
      /no longer open|filled/i
    );
  });

  it("rejects a TravAcser who is not approved", async () => {
    await db.doc("profiles/pending").set({
      role: "volunteer", verificationStatus: "pending", isActive: true,
      serviceCity: "delhi_ncr",
    });
    await broadcastRequest("r1");
    await assert.rejects(
      () => acceptRequest(call({requestId: "r1"}, "pending")),
      /approved/i
    );
  });

  it("rejects a second trip on the SAME day but allows a different day", async () => {
    await approvedVolunteer("vol");
    // Noon IST tomorrow, so three hours later is always the same calendar day.
    const istOffset = 5.5 * HOUR;
    const istToday = Math.floor((Date.now() + istOffset) / (24 * HOUR)) * 24 * HOUR;
    const day1 = istToday + 36 * HOUR - istOffset;
    await broadcastRequest("r1", {scheduledStartAt: Timestamp.fromMillis(day1)});
    await broadcastRequest("r2", {scheduledStartAt: Timestamp.fromMillis(day1 + 3 * HOUR)});
    await broadcastRequest("r3", {scheduledStartAt: Timestamp.fromMillis(day1 + 48 * HOUR)});

    await acceptRequest(call({requestId: "r1"}, "vol"));
    // Same calendar day -> blocked.
    await assert.rejects(
      () => acceptRequest(call({requestId: "r2"}, "vol")),
      /more than one trip on a day/i
    );
    // Two days later -> allowed.
    const res: any = await acceptRequest(call({requestId: "r3"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
  });

  it("lets a TravAcser re-accept a request they previously cancelled", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");

    await acceptRequest(call({requestId: "r1"}, "vol"));
    // TravAcser cancels their slot -> request reopens, cancelled assignment
    // doc remains behind.
    await cancelTrip(call({requestId: "r1"}, "vol"));
    const reopened = (await db.doc("requests/r1").get()).data()!;
    assert.equal(reopened.status, "broadcast");
    assert.equal(reopened.acceptedCount, 0);

    // Re-accepting must succeed (not "already accepted").
    const res: any = await acceptRequest(call({requestId: "r1"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "assigned"); // overwritten cleanly
  });
});

describe("gender matching (acceptRequest + widenGenderRequests)", () => {
  // A strict same-gender request from a female requester.
  async function strictFemaleRequest(id: string, extra: any = {}): Promise<void> {
    await broadcastRequest(id, {
      genderPreference: "strict_same_gender",
      requesterGender: "female",
      genderRestricted: true,
      genderWidened: false,
      ...extra,
    });
  }

  it("rejects an opposite-gender TravAcser on a strict request", async () => {
    await approvedVolunteer("vol", "delhi_ncr", "male");
    await strictFemaleRequest("r1");
    await assert.rejects(
      () => acceptRequest(call({requestId: "r1"}, "vol")),
      /limited to a specific gender/i
    );
  });

  it("allows a same-gender TravAcser on a strict request", async () => {
    await approvedVolunteer("vol", "delhi_ncr", "female");
    await strictFemaleRequest("r1");
    const res: any = await acceptRequest(call({requestId: "r1"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
  });

  it("allows any gender once the request has widened", async () => {
    await approvedVolunteer("vol", "delhi_ncr", "male");
    await strictFemaleRequest("r1", {genderWidened: true});
    const res: any = await acceptRequest(call({requestId: "r1"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
  });

  it("does not restrict a preferred/any request", async () => {
    await approvedVolunteer("vol", "delhi_ncr", "male");
    await broadcastRequest("r1", {
      genderPreference: "prefer_same_gender",
      requesterGender: "female",
      genderRestricted: false,
    });
    const res: any = await acceptRequest(call({requestId: "r1"}, "vol"));
    assert.equal(res.code, "ACCEPTED");
  });

  it("widenGenderRequests flips genderWidened once past genderWidenAt", async () => {
    await strictFemaleRequest("due", {
      genderWidenAt: Timestamp.fromMillis(Date.now() - 60000), // due
    });
    await strictFemaleRequest("notdue", {
      genderWidenAt: Timestamp.fromMillis(Date.now() + HOUR), // not yet
    });
    await widenGenderRequests({} as any);
    assert.equal((await db.doc("requests/due").get()).data()!.genderWidened, true);
    assert.equal((await db.doc("requests/notdue").get()).data()!.genderWidened, false);
  });
});

describe("startTrip (code-gated status flip, TravAcser-driven)", () => {
  it("the TravAcser starts an assigned trip after its scheduled time", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - HOUR),
    });
    const res: any = await startTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(res.code, "STARTED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started");
    assert.ok(a.startedAt);
  });

  it("can start early — before the scheduled time (parties met sooner)", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() + HOUR), // still in the future
    });
    const res: any = await startTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(res.code, "STARTED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started");
    assert.ok(a.startedAt);
  });

  it("only the TravAcser can start the trip (the User cannot)", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - HOUR),
    });
    await assert.rejects(
      () => startTrip(call({requestId: "r1", volunteerId: "vol"}, "alice")),
      /only the travacser/i
    );
  });
});

describe("completeTrip (ends a started trip + bills from startedAt)", () => {
  it("bills each TravAcser from their startedAt with the split rate + ₹100 travel", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", numTravellers: 1, numTravAcsers: 1});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 100 * 60000), // 100 min → billedHours 1.5
      // scheduledStartAt is deliberately earlier — billing must ignore it.
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    });

    const res: any = await completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(res.code, "COMPLETED");

    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "completed");
    assert.equal(a.paymentStatus, "pending");
    // 100 min → 1.5 h × ₹149 = 224 (rounded) service + ₹100 travel = ₹324.
    assert.equal(a.serviceChargeInr, 224);
    assert.equal(a.travelCostInr, 100);
    assert.equal(a.amountInr, 324);

    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "completed");
    // The whole-trip total is stamped on the request for the single payment.
    assert.equal(r.tripAmountInr, 324);
    assert.equal(r.paymentStatus, "pending");
  });

  it("one party ending concludes the trip for ALL TravAcsers (bills each)", async () => {
    // 2 travellers, 2 TravAcsers → both serve one traveller (solo ₹149 each).
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", numTravellers: 2, numTravAcsers: 2});
    const base = {
      requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 100 * 60000),
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    };
    await db.doc("requests/r1/assignments/v1").set({volunteerId: "v1", ...base});
    await db.doc("requests/r1/assignments/v2").set({volunteerId: "v2", ...base});

    // v1 ends → v2 is concluded too, without v2 acting.
    const res: any = await completeTrip(call({requestId: "r1", volunteerId: "v1"}, "v1"));
    assert.equal(res.code, "COMPLETED");

    const a1 = (await db.doc("requests/r1/assignments/v1").get()).data()!;
    const a2 = (await db.doc("requests/r1/assignments/v2").get()).data()!;
    assert.equal(a1.tripStatus, "completed");
    assert.equal(a2.tripStatus, "completed");
    assert.equal(a1.amountInr, 324); // 1.5h × 149 + 100
    assert.equal(a2.amountInr, 324);

    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "completed");
    // Trip total = both TravAcsers' shares, paid once by the User.
    assert.equal(r.tripAmountInr, 648);
    assert.equal(r.paymentStatus, "pending");
  });

  it("bills the ₹210 serves-two rate when one TravAcser covers two travellers", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", numTravellers: 2, numTravAcsers: 1});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 100 * 60000),
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    });
    await completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    // 1.5h × ₹210 = 315 service + ₹100 travel = ₹415.
    assert.equal(a.serviceChargeInr, 315);
    assert.equal(a.amountInr, 415);
  });

  it("cannot end a trip that has not been started", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 2 * HOUR),
    });
    await assert.rejects(
      () => completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol")),
      /must be started/i
    );
  });

  it("the User (requester) cannot end the trip — only the TravAcser (item 10)", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 90 * 60000),
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 2 * HOUR),
    });
    // The requester calling completeTrip is rejected...
    await assert.rejects(
      () => completeTrip(call({requestId: "r1", volunteerId: "vol"}, "alice")),
      /only the travacser/i
    );
    // ...but the TravAcser succeeds.
    const res: any = await completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(res.code, "COMPLETED");
  });

  it("cannot end a started trip before its scheduled start time", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 5 * 60000), // started early
      scheduledStartAt: Timestamp.fromMillis(Date.now() + HOUR), // not yet due
    });
    await assert.rejects(
      () => completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol")),
      /before its scheduled start time/i
    );
  });
});

describe("rescheduleTrip", () => {
  it("the requester moves the trip time; a stranger cannot", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1"); // scheduledStartAt is in the future
    await acceptRequest(call({requestId: "r1"}, "vol"));

    const newMs = Date.now() + 48 * HOUR;
    await assert.rejects(
      () => rescheduleTrip(call({
        requestId: "r1", scheduledDateMs: newMs, startTime: "14:00",
        scheduledStartAtMs: newMs,
      }, "mallory")),
      /only the user/i
    );

    await rescheduleTrip(call({
      requestId: "r1", scheduledDateMs: newMs, startTime: "14:00",
      scheduledStartAtMs: newMs,
    }, "alice"));

    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.startTime, "14:00");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.startTime, "14:00"); // denormalized to the assignment
    assert.equal(a.rescheduleStatus, "pending"); // TravAcser must re-confirm
    assert.ok(a.rescheduleDeadlineAt, "a confirm deadline is set");
  });

  it("cannot reschedule once a trip has started (even early)", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "assigned", acceptedCount: 1,
      scheduledStartAt: Timestamp.fromMillis(Date.now() + 24 * HOUR),
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      scheduledStartAt: Timestamp.fromMillis(Date.now() + 24 * HOUR),
    });
    const newMs = Date.now() + 48 * HOUR;
    await assert.rejects(
      () => rescheduleTrip(call({
        requestId: "r1", scheduledDateMs: newMs, startTime: "14:00",
        scheduledStartAtMs: newMs,
      }, "alice")),
      /already started/i
    );
  });
  it("rejects a new time beyond the day-after window", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");
    await acceptRequest(call({requestId: "r1"}, "vol"));
    const farMs = Date.now() + 5 * 24 * HOUR; // 5 days out
    await assert.rejects(
      () => rescheduleTrip(call({
        requestId: "r1", scheduledDateMs: farMs, startTime: "14:00",
        scheduledStartAtMs: farMs,
      }, "alice")),
      /day after tomorrow|create a new trip/i
    );
  });
});

describe("respondReschedule", () => {
  async function seedPending(): Promise<void> {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "assigned", acceptedCount: 1,
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      rescheduleStatus: "pending",
      rescheduleDeadlineAt: Timestamp.fromMillis(Date.now() + HOUR),
    });
  }

  it("continue keeps the slot and clears the pending flag", async () => {
    await seedPending();
    const res: any = await respondReschedule(call({requestId: "r1", accept: true}, "vol"));
    assert.equal(res.code, "CONFIRMED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.rescheduleStatus, "confirmed");
    assert.equal(a.tripStatus, "assigned");
  });

  it("cancel releases the slot and reopens the request", async () => {
    await seedPending();
    const res: any = await respondReschedule(call({requestId: "r1", accept: false}, "vol"));
    assert.equal(res.code, "DECLINED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "cancelled");
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "broadcast");
    assert.equal(r.acceptedCount, 0);
  });

  it("rejects when there is no pending reschedule", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
    });
    await assert.rejects(
      () => respondReschedule(call({requestId: "r1", accept: true}, "vol")),
      /no reschedule/i
    );
  });
});

describe("cancelTrip", () => {
  it("the requester cancels the whole request + its assignments", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");
    await acceptRequest(call({requestId: "r1"}, "vol"));

    await cancelTrip(call({requestId: "r1"}, "alice"));
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "cancelled");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "cancelled");
  });

  it("a TravAcser releases just their slot and reopens the request", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");
    await acceptRequest(call({requestId: "r1"}, "vol")); // fills -> assigned

    await cancelTrip(call({requestId: "r1"}, "vol"));
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "broadcast"); // reopened for others
    assert.equal(r.acceptedCount, 0);
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "cancelled");
  });

  it("a started trip can no longer be cancelled by either party", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "assigned", acceptedCount: 1,
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
    });
    await assert.rejects(
      () => cancelTrip(call({requestId: "r1"}, "alice")), // requester
      /can only be ended/i
    );
    await assert.rejects(
      () => cancelTrip(call({requestId: "r1"}, "vol")), // TravAcser
      /can only be ended/i
    );
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started"); // untouched
  });
});

describe("submitRating", () => {
  it("updates the ratee's rolling average and blocks duplicates", async () => {
    await db.doc("profiles/vol").set({role: "volunteer", ratingAvg: 0, ratingCount: 0});
    await db.doc("requests/r1").set({requesterId: "alice"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "completed",
    });

    await submitRating(call({requestId: "r1", volunteerId: "vol", stars: 4}, "alice"));
    const p = (await db.doc("profiles/vol").get()).data()!;
    assert.equal(p.ratingCount, 1);
    assert.equal(p.ratingAvg, 4);

    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.requesterRatingStars, 4);

    await assert.rejects(
      () => submitRating(call({requestId: "r1", volunteerId: "vol", stars: 5}, "alice")),
      /already rated/i
    );
  });
});

describe("verifyRazorpayPayment", () => {
  it("accepts a valid signature and marks the whole trip paid; rejects a bad one", async () => {
    process.env.RAZORPAY_KEY_SECRET = "test_secret";
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed", tripAmountInr: 498,
      paymentStatus: "pending", razorpayOrderId: "order_1",
    });
    await db.doc("requests/r1/assignments/v1").set({
      volunteerId: "v1", requesterId: "alice", tripStatus: "completed",
      paymentStatus: "pending", amountInr: 249,
    });
    await db.doc("requests/r1/assignments/v2").set({
      volunteerId: "v2", requesterId: "alice", tripStatus: "completed",
      paymentStatus: "pending", amountInr: 249,
    });
    const sig = crypto
      .createHmac("sha256", "test_secret")
      .update("order_1|pay_1")
      .digest("hex");

    // Wrong signature is rejected.
    await assert.rejects(
      () => verifyRazorpayPayment(call({
        requestId: "r1", razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_1", razorpaySignature: "deadbeef",
      }, "alice")),
      /verified/i
    );

    // Correct signature marks the whole trip (all TravAcsers) paid.
    const res: any = await verifyRazorpayPayment(call({
      requestId: "r1", razorpayOrderId: "order_1",
      razorpayPaymentId: "pay_1", razorpaySignature: sig,
    }, "alice"));
    assert.equal(res.code, "PAID");
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.ok(r.requesterPaidAt);
    assert.equal(r.razorpayPaymentId, "pay_1");
    assert.equal(r.paymentStatus, "confirmed");
    const a1 = (await db.doc("requests/r1/assignments/v1").get()).data()!;
    const a2 = (await db.doc("requests/r1/assignments/v2").get()).data()!;
    assert.ok(a1.requesterPaidAt);
    assert.ok(a2.requesterPaidAt);
    assert.equal(a1.paymentStatus, "confirmed");
    assert.equal(a2.paymentStatus, "confirmed");
  });
});

describe("setVerification (admin gate)", () => {
  it("an admin approves a TravAcser; a non-admin is denied", async () => {
    await db.doc("profiles/vol").set({role: "volunteer", verificationStatus: "pending"});

    await assert.rejects(
      () => setVerification(call({uid: "vol", decision: "approved"}, "mallory")),
      /admin/i
    );

    await setVerification(call({uid: "vol", decision: "approved"}, "root", {admin: true}));
    const p = (await db.doc("profiles/vol").get()).data()!;
    assert.equal(p.verificationStatus, "approved");
  });
});

describe("logManualTrip (admin gate)", () => {
  it("an admin logs a manual trip; a non-admin is denied", async () => {
    await assert.rejects(
      () => logManualTrip(call({
        userDetails: "Bob 999", travAcserDetails: "Vic 888",
        tripDateMs: Date.now(),
      }, "mallory")),
      /admin/i
    );

    const res: any = await logManualTrip(call({
      userDetails: "Bob 999", travAcserNames: "Vic, Sam",
      tripDateMs: Date.now(), startTime: "10:00",
      numTravellers: 2, numTravAcsers: 2,
      genderPreference: "any_gender", durationMinutes: 120,
      meetingPoint: "CP Gate 2", destination: "AIIMS",
      estimatedAmountInr: 598, note: "phone booking",
    }, "root", {admin: true}));
    assert.equal(res.code, "LOGGED");
    const log = (await db.doc(`tripLogs/${res.id}`).get()).data()!;
    assert.equal(log.source, "manual");
    assert.equal(log.userDetails, "Bob 999");
    assert.equal(log.travAcserNames, "Vic, Sam");
    assert.equal(log.startTime, "10:00");
    assert.equal(log.numTravellers, 2);
    assert.equal(log.numTravAcsers, 2);
    assert.equal(log.genderPreference, "any_gender");
    assert.equal(log.expectedDurationMinutes, 120);
    assert.equal(log.meetingPoint, "CP Gate 2");
    assert.equal(log.destination, "AIIMS");
    assert.equal(log.estimatedAmountInr, 598);
    assert.equal(log.note, "phone booking");
    assert.equal(log.createdBy, "root");
  });

  it("accepts a legacy travAcserDetails-only payload", async () => {
    const res: any = await logManualTrip(call({
      userDetails: "Bob 999", travAcserDetails: "Vic 888",
      tripDateMs: Date.now(),
    }, "root", {admin: true}));
    assert.equal(res.code, "LOGGED");
    const log = (await db.doc(`tripLogs/${res.id}`).get()).data()!;
    assert.equal(log.travAcserNames, "Vic 888");
  });

  it("drops out-of-range / wrong-typed structured fields (no corruption)", async () => {
    const res: any = await logManualTrip(call({
      userDetails: "Bob", travAcserNames: "Vic",
      tripDateMs: Date.now(),
      numTravellers: -5, numTravAcsers: 99,
      genderPreference: "hacker", meetingPoint: {a: 1},
      estimatedAmountInr: -100,
    }, "root", {admin: true}));
    const log = (await db.doc(`tripLogs/${res.id}`).get()).data()!;
    assert.equal(log.numTravellers, null); // negative rejected
    assert.equal(log.numTravAcsers, null); // out of range rejected
    assert.equal(log.genderPreference, null); // not an allowed value
    assert.equal(log.meetingPoint, null); // non-string rejected
    assert.equal(log.estimatedAmountInr, null); // negative rejected
  });
});

describe("conclude-all (mixed started/assigned)", () => {
  it("bills the started assignment and CLOSES the unstarted one with no bill", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", numTravellers: 2, numTravAcsers: 2});
    await db.doc("requests/r1/assignments/v1").set({
      volunteerId: "v1", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 100 * 60000),
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    });
    await db.doc("requests/r1/assignments/v2").set({
      volunteerId: "v2", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    });

    await completeTrip(call({requestId: "r1", volunteerId: "v1"}, "v1"));

    const a1 = (await db.doc("requests/r1/assignments/v1").get()).data()!;
    const a2 = (await db.doc("requests/r1/assignments/v2").get()).data()!;
    assert.equal(a1.tripStatus, "completed");
    assert.equal(a2.tripStatus, "closed"); // never started -> closed, no bill
    assert.equal(a2.amountInr, undefined);
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "completed");
    // Only the one started assignment contributes to the trip total.
    assert.equal(r.tripAmountInr, a1.amountInr);
  });
});

describe("idempotent retries", () => {
  it("startTrip is idempotent on a second call", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - HOUR),
    });
    const r1: any = await startTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(r1.code, "STARTED");
    const r2: any = await startTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(r2.code, "STARTED"); // retry succeeds
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started");
  });

  it("completeTrip is idempotent on a second call", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned"});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      startedAt: Timestamp.fromMillis(Date.now() - 90 * 60000),
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 3 * HOUR),
    });
    const r1: any = await completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(r1.code, "COMPLETED");
    const amt = (await db.doc("requests/r1/assignments/vol").get()).data()!.amountInr;
    const r2: any = await completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    assert.equal(r2.code, "COMPLETED");
    assert.equal((await db.doc("requests/r1/assignments/vol").get()).data()!.amountInr, amt);
  });
});

describe("reschedule vs started-trip lock", () => {
  it("expireRescheduleConfirmations does NOT cancel a trip that started meanwhile", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", acceptedCount: 1});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      rescheduleStatus: "pending",
      rescheduleDeadlineAt: Timestamp.fromMillis(Date.now() - 60000),
    });
    await expireRescheduleConfirmations({});
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started");
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.acceptedCount, 1);
  });

  it("respondReschedule(decline) does not cancel an already-started trip", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", acceptedCount: 1});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started",
      rescheduleStatus: "pending",
    });
    const res: any = await respondReschedule(call({requestId: "r1", accept: false}, "vol"));
    assert.equal(res.code, "DECLINED");
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "started");
    assert.equal(a.rescheduleStatus, undefined);
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.acceptedCount, 1);
  });

  it("expireRescheduleConfirmations releases a still-assigned pending slot", async () => {
    await db.doc("requests/r1").set({requesterId: "alice", status: "assigned", acceptedCount: 1});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "assigned",
      rescheduleStatus: "pending",
      rescheduleDeadlineAt: Timestamp.fromMillis(Date.now() - 60000),
    });
    await expireRescheduleConfirmations({});
    const a = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a.tripStatus, "cancelled");
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.acceptedCount, 0);
    assert.equal(r.status, "broadcast");
  });
});

describe("expireStaleRequests", () => {
  it("auto-cancels an unaccepted request whose scheduled start has passed", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "broadcast", acceptedCount: 0,
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 60000),
      createdAt: Timestamp.fromMillis(Date.now() - 60 * 60000),
    });
    await expireStaleRequests({});
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "cancelled");
    assert.equal(r.cancelReason, "no_travacser");
  });

  it("does not cancel a request that has already been accepted", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "broadcast", acceptedCount: 1,
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 60000),
      createdAt: Timestamp.fromMillis(Date.now() - 60 * 60000),
    });
    await expireStaleRequests({});
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.notEqual(r.status, "cancelled");
  });
});

describe("createRazorpayOrder (trip-level actual amount)", () => {
  const origFetch = globalThis.fetch;
  before(() => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_key";
    process.env.RAZORPAY_KEY_SECRET = "test_secret";
    (globalThis as any).fetch = async () => ({
      ok: true,
      json: async () => ({id: "order_stub_1"}),
      text: async () => "",
    });
  });
  after(() => {
    (globalThis as any).fetch = origFetch;
  });

  it("charges the final trip amount and stores the order on the request", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed", tripAmountInr: 498,
      paymentReviewStatus: "ready",
    });
    const res: any = await createRazorpayOrder(call({requestId: "r1"}, "alice"));
    assert.equal(res.amountInr, 498);
    assert.equal(res.amountPaise, 49800);
    assert.equal(res.orderId, "order_stub_1");
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.razorpayOrderId, "order_stub_1");
    assert.equal(r.razorpayAmountInr, 498);
    assert.equal(r.tripAmountInr, 498);
  });

  it("reuses the stored order on a retry (same key + amount)", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed", tripAmountInr: 498,
      paymentReviewStatus: "ready",
      razorpayOrderId: "order_existing", razorpayKeyId: "rzp_test_key",
      razorpayAmountInr: 498,
    });
    const res: any = await createRazorpayOrder(call({requestId: "r1"}, "alice"));
    assert.equal(res.orderId, "order_existing"); // reused, not re-minted
  });

  it("atomically finalizes an expired review before charging", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed", tripAmountInr: 612,
      paymentReviewStatus: "pending",
      paymentReviewEndsAt: Timestamp.fromMillis(Date.now() - 1000),
    });
    const res: any = await createRazorpayOrder(call({requestId: "r1"}, "alice"));
    assert.equal(res.amountInr, 612);
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.paymentReviewStatus, "ready");
    assert.equal(r.razorpayAmountInr, 612);
  });

  it("rejects when the trip is already paid", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed", tripAmountInr: 498,
      requesterPaidAt: Timestamp.now(),
    });
    await assert.rejects(
      () => createRazorpayOrder(call({requestId: "r1"}, "alice")),
      /already paid/i
    );
  });
});

describe("payment review and travel compensation", () => {
  it("accepts a claim, lets admin adjust it, then enables payment", async () => {
    const reviewEndsAt = Timestamp.fromMillis(Date.now() + HOUR);
    await db.doc("requests/r1").set({
      requesterId: "alice",
      status: "completed",
      tripAmountInr: 324,
      paymentReviewStatus: "pending",
      paymentReviewEndsAt: reviewEndsAt,
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol",
      requesterId: "alice",
      tripStatus: "completed",
      serviceChargeInr: 224,
      travelCostInr: 100,
      amountInr: 324,
    });

    await submitTravelExpense(call({
      requestId: "r1",
      additionalTravelCostInr: 75,
      receiptPath: "payment-receipts/r1/vol/receipt.jpg",
    }, "vol"));
    let assignment =
      (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(assignment.additionalTravelCostClaimedInr, 75);
    assert.equal(assignment.expenseClaimStatus, "submitted");

    await setTravelCompensation(call({
      requestId: "r1",
      volunteerId: "vol",
      travelCostInr: 160,
    }, "admin", {admin: true}));
    assignment = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(assignment.amountInr, 384);
    assert.equal(assignment.expenseClaimStatus, "reviewed");

    await finalizePaymentReview(
      call({requestId: "r1"}, "admin", {admin: true})
    );
    const request = (await db.doc("requests/r1").get()).data()!;
    assert.equal(request.tripAmountInr, 384);
    assert.equal(request.paymentReviewStatus, "ready");
  });

  it("rejects compensation changes after the review deadline", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice",
      status: "completed",
      tripAmountInr: 324,
      paymentReviewStatus: "pending",
      paymentReviewEndsAt: Timestamp.fromMillis(Date.now() - 1000),
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol",
      requesterId: "alice",
      tripStatus: "completed",
      serviceChargeInr: 224,
      travelCostInr: 100,
      amountInr: 324,
    });

    await assert.rejects(
      () => setTravelCompensation(call({
        requestId: "r1",
        volunteerId: "vol",
        travelCostInr: 160,
      }, "admin", {admin: true})),
      /already closed/i
    );
  });
});

describe("temporary account bans", () => {
  it("blocks callable use until an admin lifts the ban", async () => {
    await approvedVolunteer("vol");
    await setAccountBan(call({
      uid: "vol",
      bannedUntilMs: Date.now() + HOUR,
      reason: "Safety review",
    }, "admin", {admin: true}));

    await assert.rejects(
      () => acceptRequest(call({requestId: "missing"}, "vol")),
      /temporarily suspended/i
    );

    await setAccountBan(call({uid: "vol"}, "admin", {admin: true}));
    const profile = (await db.doc("profiles/vol").get()).data()!;
    assert.equal(profile.bannedUntil, undefined);
  });
});

describe("account deletion", () => {
  it("requires an authenticated account", async () => {
    await assert.rejects(
      () => deleteAccount(call({})),
      /sign in/i
    );
  });

  it("blocks deletion while the account has an active trip", async () => {
    await db.doc("profiles/alice").set({
      role: "requester",
      fullName: "Alice",
    });
    await db.doc("requests/active").set({
      requesterId: "alice",
      requesterName: "Alice",
      status: "assigned",
    });
    let authDeleted = false;

    await assert.rejects(
      () => fns.deleteAccountData("alice", async () => {
        authDeleted = true;
      }),
      /complete or cancel your active trips/i
    );

    assert.equal(authDeleted, false);
    assert.equal((await db.doc("profiles/alice").get()).exists, true);
  });

  it("blocks a User from deleting an account with an unpaid trip", async () => {
    await db.doc("profiles/alice").set({
      role: "requester",
      fullName: "Alice",
    });
    await db.doc("requests/unpaid").set({
      requesterId: "alice",
      requesterName: "Alice",
      status: "completed",
      tripAmountInr: 498,
      paymentStatus: "pending",
      paymentReviewStatus: "ready",
    });
    let authDeleted = false;

    await assert.rejects(
      () => fns.deleteAccountData("alice", async () => {
        authDeleted = true;
      }),
      /clear your pending trip payments/i
    );

    assert.equal(authDeleted, false);
    assert.equal((await db.doc("profiles/alice").get()).exists, true);
  });

  it("allows deletion after a billed trip has been paid", async () => {
    const paidAt = Timestamp.now();
    await db.doc("profiles/alice").set({
      role: "requester",
      fullName: "Alice",
    });
    await db.doc("requests/paid").set({
      requesterId: "alice",
      requesterName: "Alice",
      status: "completed",
      tripAmountInr: 498,
      paymentStatus: "confirmed",
      requesterPaidAt: paidAt,
    });
    let deletedUid: string | undefined;

    await fns.deleteAccountData("alice", async (uid) => {
      deletedUid = uid;
    });

    assert.equal(deletedUid, "alice");
    assert.equal((await db.doc("profiles/alice").get()).exists, false);
    const request = (await db.doc("requests/paid").get()).data()!;
    assert.equal(request.requesterName, "Deleted user");
    assert.equal(request.requesterPaidAt.toMillis(), paidAt.toMillis());
  });

  it("deletes profile data and preserves anonymized trip history", async () => {
    await db.doc("profiles/alice").set({
      role: "requester",
      fullName: "Alice",
      phone: "+91999",
    });
    await db.doc("devices/alice/tokens/token-1").set({createdAt: Timestamp.now()});
    await db.doc("requests/completed").set({
      requesterId: "alice",
      requesterName: "Alice",
      requesterGender: "female",
      status: "completed",
    });
    await db.doc("requests/completed/assignments/vol").set({
      requesterId: "alice",
      requesterName: "Alice",
      requesterPhone: "+91999",
      volunteerId: "vol",
      volunteerName: "Vijay",
      volunteerPhone: "+91888",
      tripStatus: "completed",
    });
    await db.doc("requests/other/assignments/alice").set({
      requesterId: "bob",
      requesterName: "Bob",
      requesterPhone: "+91777",
      volunteerId: "alice",
      volunteerName: "Alice",
      volunteerPhone: "+91999",
      tripStatus: "completed",
      paymentStatus: "confirmed",
      requesterPaidAt: Timestamp.now(),
    });
    let deletedUid: string | undefined;

    await fns.deleteAccountData("alice", async (uid) => {
      deletedUid = uid;
    });

    assert.equal(deletedUid, "alice");
    assert.equal((await db.doc("profiles/alice").get()).exists, false);
    assert.equal(
      (await db.doc("devices/alice/tokens/token-1").get()).exists,
      false
    );

    const request = (await db.doc("requests/completed").get()).data()!;
    assert.equal(request.requesterName, "Deleted user");
    assert.equal(request.requesterGender, undefined);
    assert.equal(request.requesterAccountDeleted, true);

    const requesterAssignment = (
      await db.doc("requests/completed/assignments/vol").get()
    ).data()!;
    assert.equal(requesterAssignment.requesterName, "Deleted user");
    assert.equal(requesterAssignment.requesterPhone, null);
    assert.equal(requesterAssignment.volunteerName, "Vijay");

    const volunteerAssignment = (
      await db.doc("requests/other/assignments/alice").get()
    ).data()!;
    assert.equal(volunteerAssignment.volunteerName, "Deleted user");
    assert.equal(volunteerAssignment.volunteerPhone, null);
    assert.equal(volunteerAssignment.requesterName, "Bob");
  });
});

describe("accept/start lifecycle guards (H2)", () => {
  it("rejects accepting a request whose scheduled time has passed", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1", {
      scheduledStartAt: Timestamp.fromMillis(Date.now() - HOUR),
    });
    await assert.rejects(
      () => acceptRequest(call({requestId: "r1"}, "vol")),
      /scheduled time has passed/i
    );
  });

  it("freezes a partially-filled request once one TravAcser starts it", async () => {
    await approvedVolunteer("vol");
    await approvedVolunteer("vol2");
    // Two slots, future start so accepts are allowed.
    await broadcastRequest("r1", {numTravAcsers: 2});
    await acceptRequest(call({requestId: "r1"}, "vol"));
    let r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "broadcast"); // still open (1 of 2)
    assert.equal(r.acceptedCount, 1);

    // The accepted TravAcser starts early -> the whole request freezes.
    await startTrip(call({requestId: "r1", volunteerId: "vol"}, "vol"));
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "started");

    // A second TravAcser can no longer grab the leftover slot.
    await assert.rejects(
      () => acceptRequest(call({requestId: "r1"}, "vol2")),
      /no longer open/i
    );
  });
});

describe("widenGenderRequests scan is bounded (M6)", () => {
  it("does not widen a request that is no longer broadcast", async () => {
    // A restricted, not-yet-widened, but already-filled request that is past
    // its widen anchor must be ignored (it's out of the broadcast scan).
    await db.doc("requests/r1").set({
      requesterId: "alice",
      status: "assigned",
      serviceCity: "delhi_ncr",
      genderRestricted: true,
      genderWidened: false,
      requesterGender: "female",
      genderWidenAt: Timestamp.fromMillis(Date.now() - HOUR),
      scheduledStartAt: Timestamp.fromMillis(Date.now() + HOUR),
    });
    await widenGenderRequests({});
    const r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.genderWidened, false); // untouched
  });
});

describe("razorpayWebhook (durable payment reconciler, M4)", () => {
  const SECRET = "whsec_test_123";
  before(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;
  });

  function sign(body: string): string {
    return crypto.createHmac("sha256", SECRET).update(body).digest("hex");
  }
  function mockRes(): any {
    return {
      statusCode: 0,
      body: "",
      status(n: number) { this.statusCode = n; return this; },
      send(b: any) { this.body = b; return this; },
    };
  }
  async function hit(body: string, sig?: string): Promise<any> {
    const res = mockRes();
    const req: any = {
      header: (k: string) =>
        (k.toLowerCase() === "x-razorpay-signature" ? sig : undefined),
      rawBody: Buffer.from(body),
    };
    await (fns.razorpayWebhook as any)(req, res);
    return res;
  }

  it("rejects a missing signature with 400", async () => {
    const res = await hit(JSON.stringify({event: "payment.captured"}));
    assert.equal(res.statusCode, 400);
  });

  it("rejects a bad signature with 401", async () => {
    const body = JSON.stringify({event: "payment.captured"});
    const res = await hit(body, "deadbeef");
    assert.equal(res.statusCode, 401);
  });

  it("ignores an unrelated event with 200", async () => {
    const body = JSON.stringify({event: "payment.failed"});
    const res = await hit(body, sign(body));
    assert.equal(res.statusCode, 200);
    assert.match(String(res.body), /ignored/i);
  });

  it("marks the trip paid on payment.captured, then is idempotent", async () => {
    await db.doc("requests/r1").set({
      requesterId: "alice", status: "completed",
      razorpayOrderId: "order_123", tripAmountInr: 5, paymentStatus: "pending",
    });
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "completed",
      paymentStatus: "pending",
    });
    const body = JSON.stringify({
      event: "payment.captured",
      payload: {payment: {entity: {id: "pay_1", order_id: "order_123"}}},
    });
    const res1 = await hit(body, sign(body));
    assert.equal(res1.statusCode, 200);
    const r1 = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r1.paymentStatus, "confirmed");
    assert.equal(r1.razorpayPaymentId, "pay_1");
    assert.ok(r1.requesterPaidAt);
    const a1 = (await db.doc("requests/r1/assignments/vol").get()).data()!;
    assert.equal(a1.paymentStatus, "confirmed");

    const paidAt = r1.requesterPaidAt.toMillis();
    const res2 = await hit(body, sign(body)); // repeat delivery
    assert.equal(res2.statusCode, 200);
    const r2 = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r2.requesterPaidAt.toMillis(), paidAt); // unchanged
  });

  it("returns 200 for a captured event with no matching trip", async () => {
    const body = JSON.stringify({
      event: "order.paid",
      payload: {order: {entity: {id: "order_absent"}}},
    });
    const res = await hit(body, sign(body));
    assert.equal(res.statusCode, 200);
  });
});

// End-to-end walk of the interactive scenarios in docx/ft1.txt, driven entirely
// against the Firestore emulator. This validates the SERVER state machine both
// "sides" of a trip depend on (the request doc + each assignment); it does NOT
// exercise the Flutter UI, TalkBack, real Razorpay checkout or FCM.
describe("SCENARIO E2E (ft1.txt #8-#11): 2 TravAcsers, 1 serves, 1 no-show, 1 combined payment", () => {
  const WHSECRET = "whsec_scn";
  const origFetch = globalThis.fetch;
  before(() => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_key";
    process.env.RAZORPAY_KEY_SECRET = "test_secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = WHSECRET;
    (globalThis as any).fetch = async () => ({
      ok: true, json: async () => ({id: "order_scn_1"}), text: async () => "",
    });
  });
  after(() => { (globalThis as any).fetch = origFetch; });

  async function webhookHit(body: string): Promise<any> {
    const sig = crypto.createHmac("sha256", WHSECRET).update(body).digest("hex");
    const res: any = {
      statusCode: 0, body: "",
      status(n: number) { this.statusCode = n; return this; },
      send(b: any) { this.body = b; return this; },
    };
    const req: any = {
      header: (k: string) =>
        (k.toLowerCase() === "x-razorpay-signature" ? sig : undefined),
      rawBody: Buffer.from(body),
    };
    await (fns.razorpayWebhook as any)(req, res);
    return res;
  }

  it("create → 2 accepts → 1 starts (freezes) → conclude-all → single payment → rate", async () => {
    await approvedVolunteer("ravi");
    await approvedVolunteer("priya");
    // #8: the User creates a 2-TravAcser trip (a client write we seed directly),
    // scheduled in the future so both TravAcsers can still accept.
    await broadcastRequest("r1", {numTravAcsers: 2, numTravellers: 2});

    // #8: first accept keeps the request OPEN (1 of 2).
    await acceptRequest(call({requestId: "r1"}, "ravi"));
    let r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "broadcast");
    assert.equal(r.acceptedCount, 1);

    // #8: second accept fills it and it CLOSES to new TravAcsers.
    await acceptRequest(call({requestId: "r1"}, "priya"));
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "assigned");
    assert.equal(r.acceptedCount, 2);

    // #11: only Ravi starts (Priya never does). Starting FREEZES the parent so
    // no third TravAcser could join a trip already underway.
    await startTrip(call({requestId: "r1", volunteerId: "ravi"}, "ravi"));
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "started");
    assert.equal(
      (await db.doc("requests/r1/assignments/priya").get()).data()!.tripStatus,
      "assigned"); // Priya untouched

    // Simulate time passing: scheduled time is now past and Ravi has walked with
    // the User for ~90 min.
    const past = Timestamp.fromMillis(Date.now() - 2 * HOUR);
    await db.doc("requests/r1").update({scheduledStartAt: past});
    await db.doc("requests/r1/assignments/ravi").update({
      scheduledStartAt: past,
      startedAt: Timestamp.fromMillis(Date.now() - 90 * 60000),
    });
    await db.doc("requests/r1/assignments/priya").update({scheduledStartAt: past});

    // #9: Ravi ends the trip → concludes for EVERYONE in one transaction.
    const done: any = await completeTrip(call({requestId: "r1", volunteerId: "ravi"}, "ravi"));
    assert.equal(done.code, "COMPLETED");
    const ravi = (await db.doc("requests/r1/assignments/ravi").get()).data()!;
    const priya = (await db.doc("requests/r1/assignments/priya").get()).data()!;
    // Ravi served both travellers → pair rate ₹210 × 1.5 h + ₹100 travel = ₹415.
    assert.equal(ravi.tripStatus, "completed");
    assert.equal(ravi.amountInr, 415);
    // #11: Priya never started → closed, NO charge.
    assert.equal(priya.tripStatus, "closed");
    assert.equal(priya.amountInr, undefined);
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.status, "completed");
    // #10: ONE combined total for the whole trip (only Ravi's part here).
    assert.equal(r.tripAmountInr, 415);
    assert.equal(r.paymentStatus, "pending");

    // #10: admin finalizes the review, then the User pays the actual total.
    await finalizePaymentReview(
      call({requestId: "r1"}, "admin", {admin: true})
    );
    const order: any = await createRazorpayOrder(call({requestId: "r1"}, "alice"));
    assert.equal(order.amountInr, 415);
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.tripAmountInr, 415); // real total untouched
    assert.equal(r.razorpayOrderId, "order_scn_1");

    // Razorpay captures the money; the webhook reconciles the trip as paid.
    const res = await webhookHit(JSON.stringify({
      event: "payment.captured",
      payload: {payment: {entity: {id: "pay_scn", order_id: "order_scn_1"}}},
    }));
    assert.equal(res.statusCode, 200);
    r = (await db.doc("requests/r1").get()).data()!;
    assert.equal(r.paymentStatus, "confirmed");
    assert.ok(r.requesterPaidAt);
    assert.equal(
      (await db.doc("requests/r1/assignments/ravi").get()).data()!.paymentStatus,
      "confirmed");

    // #1: both parties rate each other (only the TravAcser who actually served).
    await submitRating(call({requestId: "r1", volunteerId: "ravi", stars: 5}, "alice"));
    await submitRating(call({requestId: "r1", volunteerId: "ravi", stars: 4}, "ravi"));
    const alice = (await db.doc("profiles/alice").get()).data()!;
    assert.equal(alice.ratingAvg, 4); // Ravi's 4★ of the User
    assert.equal(alice.ratingCount, 1);
  });
});

describe("activity log", () => {
  const types = (events: {type: string}[]) => events.map((e) => e.type);
  const t = (n: number) => Timestamp.fromMillis(n);

  // Runs a real function against the emulator, then feeds the resulting
  // before/after documents to the log rules, so the log is checked against the
  // writes the functions actually make.
  async function change(path: string, action: () => Promise<unknown>) {
    const before = (await db.doc(path).get()).data();
    await action();
    return [before, (await db.doc(path).get()).data()] as const;
  }

  it("logs a new trip, and nothing for a write that changes nothing relevant", () => {
    const trip = {requesterId: "alice", status: "broadcast"};
    const [created] = requestEvents(undefined, trip);
    assert.equal(created.type, "trip_requested");
    assert.equal(created.actorId, "alice");
    assert.deepEqual(requestEvents(trip, {...trip, acceptedCount: 1}), []);
  });

  it("tells a TravAcser cancelling apart from the User cancelling", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1");
    const slot = "requests/r1/assignments/vol";

    let [b, a] = await change(slot, () => acceptRequest(call({requestId: "r1"}, "vol")));
    assert.deepEqual(types(assignmentEvents("vol", b, a)), ["travacser_accepted"]);

    [b, a] = await change(slot, () => cancelTrip(call({requestId: "r1"}, "vol")));
    const [cancelled] = assignmentEvents("vol", b, a);
    assert.equal(cancelled.type, "travacser_cancelled");
    assert.equal(cancelled.actorId, "vol");

    // Accept again, then the User cancels: one entry, on the trip.
    [b, a] = await change(slot, () => acceptRequest(call({requestId: "r1"}, "vol")));
    assert.deepEqual(types(assignmentEvents("vol", b, a)), ["travacser_accepted"]);
    const tripBefore = (await db.doc("requests/r1").get()).data();
    [b, a] = await change(slot, () => cancelTrip(call({requestId: "r1"}, "alice")));
    assert.deepEqual(assignmentEvents("vol", b, a), []);
    const [trip] = requestEvents(tripBefore, (await db.doc("requests/r1").get()).data());
    assert.equal(trip.type, "trip_cancelled");
    assert.equal(trip.actorId, "alice");
  });

  it("records who ended the trip and the total", async () => {
    await approvedVolunteer("vol");
    await broadcastRequest("r1", {status: "started", scheduledStartAt: t(Date.now() - HOUR)});
    await db.doc("requests/r1/assignments/vol").set({
      volunteerId: "vol", requesterId: "alice", tripStatus: "started", startedAt: t(Date.now() - HOUR),
    });
    const [b, a] = await change("requests/r1", () =>
      completeTrip(call({requestId: "r1", volunteerId: "vol"}, "vol")));
    const [done] = requestEvents(b, a);
    assert.equal(done.type, "trip_completed");
    assert.equal(done.actorId, "vol");
    assert.equal(done.details?.amountInr, 249);
  });

  it("separates automatic outcomes from personal ones", () => {
    const open = {requesterId: "alice", status: "broadcast", paymentReviewStatus: "pending"};
    const auto = requestEvents(open, {...open, status: "cancelled", cancelReason: "no_travacser"});
    assert.deepEqual([auto[0].type, auto[0].actorRole], ["trip_auto_cancelled", "system"]);
    const bySystem = requestEvents(open, {...open, paymentReviewStatus: "ready"});
    assert.equal(bySystem[0].actorRole, "system");
    const byAdmin = requestEvents(
      open, {...open, paymentReviewStatus: "ready", paymentReviewFinalizedBy: "root"});
    assert.deepEqual([byAdmin[0].actorRole, byAdmin[0].actorId], ["admin", "root"]);
    const slot = {tripStatus: "assigned", rescheduleStatus: "pending"};
    const expired = assignmentEvents("vol", slot, {tripStatus: "cancelled", rescheduleStatus: "expired"});
    assert.deepEqual([expired[0].type, expired[0].actorRole], ["reschedule_expired", "system"]);
  });

  it("logs verification, suspension and its lifting with the acting admin", async () => {
    await db.doc("profiles/vol").set({role: "volunteer", verificationStatus: "pending", isActive: true});
    const admin = {admin: true};
    let [b, a] = await change("profiles/vol", () =>
      setVerification(call({uid: "vol", decision: "approved"}, "root", admin)));
    let [e] = profileEvents("vol", b, a);
    assert.deepEqual([e.type, e.actorId, e.subjectId], ["verification_approved", "root", "vol"]);

    [b, a] = await change("profiles/vol", () => setAccountBan(
      call({uid: "vol", bannedUntilMs: Date.now() + HOUR, reason: "No-show"}, "root", admin)));
    [e] = profileEvents("vol", b, a);
    assert.deepEqual([e.type, e.actorId, e.details?.reason], ["account_suspended", "root", "No-show"]);

    [b, a] = await change("profiles/vol", () => setAccountBan(call({uid: "vol"}, "root2", admin)));
    [e] = profileEvents("vol", b, a);
    assert.deepEqual([e.type, e.actorId], ["suspension_lifted", "root2"]);
  });

  it("logs profile edits by field name only, never the values", () => {
    const [e] = profileEvents(
      "alice", {role: "requester", phone: "+911"}, {role: "requester", phone: "+912"});
    assert.equal(e.type, "profile_updated");
    assert.deepEqual(e.details, {fields: "phone"});
  });

  it("writes an entry once even when the event is delivered twice", async () => {
    const trip = {requesterId: "alice", status: "broadcast"};
    const event = {
      id: "evt/1",
      time: "2027-01-01T10:00:00.000Z",
      params: {id: "r1"},
      data: {before: {data: () => undefined}, after: {data: () => trip}},
    };
    await fns.auditRequestWrites.run(event as any);
    await fns.auditRequestWrites.run(event as any);
    const logs = await db.collection("auditLogs").get();
    assert.equal(logs.size, 1);
    const entry = logs.docs[0].data();
    assert.equal(entry.requestId, "r1");
    assert.deepEqual(entry.participants, ["alice"]);
    assert.equal(entry.at.toMillis(), Date.parse(event.time));
  });

  it("removes reasons from the log when the account is deleted", async () => {
    await db.doc("profiles/bob").set({role: "requester", fullName: "Bob"});
    await db.doc("auditLogs/e1").set({
      type: "account_suspended", subjectId: "bob", details: {reason: "Shouted at Ravi"},
    });
    await fns.deleteAccountData("bob", async () => undefined);
    const entry = (await db.doc("auditLogs/e1").get()).data()!;
    assert.equal(entry.details.reason, null);
    assert.equal(entry.type, "account_suspended");
  });
});
