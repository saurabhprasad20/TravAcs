import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:fpdart/fpdart.dart';
import 'dart:typed_data';

import '../../core/error/failure.dart';
import '../../core/error/firebase_error_mapper.dart';
import '../../core/error/result.dart';
import '../../core/error/stream_error.dart';
import '../../core/util/scheduled_time.dart';
import '../../domain/entities/assignment.dart';
import '../../domain/entities/city.dart';
import '../../domain/entities/enums.dart';
import '../../domain/entities/razorpay_order.dart';
import '../../domain/entities/request.dart';
import '../../domain/repositories/request_repository.dart';

/// Firestore implementation of [RequestRepository].
class FirestoreRequestRepository implements RequestRepository {
  FirestoreRequestRepository(
    this._db,
    this._auth,
    this._functions,
    this._storage,
  );

  final FirebaseFirestore _db;
  final FirebaseAuth _auth;
  final FirebaseFunctions _functions;
  final FirebaseStorage _storage;

  CollectionReference<Map<String, dynamic>> get _requests =>
      _db.collection('requests');

  String? get _uid => _auth.currentUser?.uid;

  @override
  FutureResult<String> createRequest({
    required Region serviceState,
    required City serviceCity,
    required String requesterName,
    required int numTravellers,
    required int numTravAcsers,
    required GenderPreference genderPreference,
    required DateTime scheduledDate,
    required String startTime,
    required int expectedDurationMinutes,
    required String meetingPoint,
    required String destination,
    Gender? requesterGender,
    String? purpose,
    String? specialNote,
  }) async {
    final uid = _uid;
    if (uid == null) {
      return failure(const AuthFailure('You are not signed in.'));
    }
    try {
      // A strict same-gender request can only be gender-matched when the
      // requester's own gender is a concrete value (not undisclosed).
      final restrictable =
          requesterGender == Gender.male ||
          requesterGender == Gender.female ||
          requesterGender == Gender.other;
      final genderRestricted =
          genderPreference == GenderPreference.strictSameGender && restrictable;
      final doc = await _requests.add({
        'requesterId': uid,
        'requesterName': requesterName,
        'volunteerId': null,
        'status': RequestStatus.broadcast.wireValue,
        'serviceArea': serviceState.wireValue,
        'serviceCity': serviceCity.wireValue,
        'acceptedCount': 0,
        'numTravellers': numTravellers,
        'numTravAcsers': numTravAcsers,
        'genderPreference': genderPreference.wireValue,
        'requesterGender': requesterGender?.wireValue,
        'genderRestricted': genderRestricted,
        'genderWidened': false,
        'scheduledDate': Timestamp.fromDate(scheduledDate),
        'startTime': startTime,
        'scheduledStartAt': Timestamp.fromDate(
          combineDateAndTime(scheduledDate, startTime),
        ),
        'expectedDurationMinutes': expectedDurationMinutes,
        'meetingPoint': meetingPoint,
        'destination': destination,
        'purpose': purpose,
        'specialNote': specialNote,
        'estimatedAmountInr': Request.computeEstimate(
          expectedDurationMinutes,
          numTravellers,
          numTravAcsers,
        ),
        'createdAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      });
      return success(doc.id);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  Stream<List<Request>> watchMyRequests() {
    final uid = _uid;
    if (uid == null) return Stream.value(const []);
    return _requests
        .where('requesterId', isEqualTo: uid)
        .orderBy('createdAt', descending: true)
        .snapshots()
        .map(_mapDocs)
        .mapErrorToFailure();
  }

  @override
  Stream<List<Request>> watchAvailableRequests(City city, {Gender? myGender}) {
    // Mirror the Firestore security-rule branches for reading a broadcast
    // request (non-restricted OR already-widened OR strict same-gender that
    // matches me) as query constraints. Rules are NOT filters: without these
    // the listing would be rejected outright as soon as a strict same-gender
    // request for the OTHER gender exists in the city.
    final genderFilter =
        myGender == null
            ? Filter.or(
              Filter('genderRestricted', isEqualTo: false),
              Filter('genderWidened', isEqualTo: true),
            )
            : Filter.or(
              Filter('genderRestricted', isEqualTo: false),
              Filter('genderWidened', isEqualTo: true),
              Filter('requesterGender', isEqualTo: myGender.wireValue),
            );
    return _requests
        .where('status', isEqualTo: RequestStatus.broadcast.wireValue)
        .where('serviceCity', isEqualTo: city.wireValue)
        .where(genderFilter)
        .orderBy('createdAt', descending: true)
        .snapshots()
        .map(_mapDocs)
        .mapErrorToFailure();
  }

  @override
  Stream<List<Request>> watchActiveTrips() {
    return _requests
        .where(
          'status',
          whereIn: [
            RequestStatus.broadcast.wireValue,
            RequestStatus.assigned.wireValue,
            RequestStatus.started.wireValue,
          ],
        )
        .orderBy('scheduledStartAt')
        .snapshots()
        .map(_mapDocs)
        .mapErrorToFailure();
  }

  @override
  Stream<PastTripsPage> watchPastTrips({
    required PastTripFilter filter,
    DateTime? from,
    required int limit,
  }) {
    final completed = RequestStatus.completed.wireValue;
    var query = switch (filter) {
      PastTripFilter.all => _requests.where(
        'status',
        whereIn: [
          completed,
          RequestStatus.closed.wireValue,
          RequestStatus.cancelled.wireValue,
        ],
      ),
      PastTripFilter.completed => _requests.where(
        'status',
        isEqualTo: completed,
      ),
      PastTripFilter.unpaid => _requests
          .where('status', isEqualTo: completed)
          .where('paymentStatus', isEqualTo: PaymentStatus.pending.wireValue),
      PastTripFilter.cancelled => _requests.where(
        'status',
        isEqualTo: RequestStatus.cancelled.wireValue,
      ),
    };
    if (from != null) {
      query = query.where(
        'scheduledStartAt',
        isGreaterThanOrEqualTo: Timestamp.fromDate(from),
      );
    }
    // One extra document tells us whether there is another page.
    return query
        .orderBy('scheduledStartAt', descending: true)
        .limit(limit + 1)
        .snapshots()
        .map(
          (snap) => (
            trips:
                snap.docs
                    .take(limit)
                    .map(_toRequest)
                    .whereType<Request>()
                    .toList(),
            hasMore: snap.docs.length > limit,
          ),
        )
        .mapErrorToFailure();
  }

  @override
  Stream<Request?> watchTrip(String requestId) =>
      _requests.doc(requestId).snapshots().map(_toRequest).mapErrorToFailure();

  @override
  Stream<List<Request>> watchPaymentReviews() {
    return _requests
        .where('paymentReviewStatus', isEqualTo: 'pending')
        .orderBy('paymentReviewEndsAt')
        .snapshots()
        .map(_mapDocs)
        .mapErrorToFailure();
  }

  @override
  FutureResult<Unit> cancelRequest(String id) async {
    try {
      await _requests.doc(id).update({
        'status': RequestStatus.cancelled.wireValue,
        'updatedAt': FieldValue.serverTimestamp(),
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> acceptRequest(String requestId) async {
    try {
      await _functions.httpsCallable('acceptRequest').call<dynamic>({
        'requestId': requestId,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> rescheduleTrip(
    String requestId,
    DateTime scheduledDate,
    String startTime,
  ) =>
  // Send absolute epoch millis (computed client-side) so the server avoids
  // any date-string/timezone parsing.
  _call('rescheduleTrip', {
    'requestId': requestId,
    'scheduledDateMs': scheduledDate.millisecondsSinceEpoch,
    'startTime': startTime,
    'scheduledStartAtMs':
        combineDateAndTime(scheduledDate, startTime).millisecondsSinceEpoch,
  });

  @override
  FutureResult<Unit> cancelTrip(String requestId) =>
      _call('cancelTrip', {'requestId': requestId});

  @override
  FutureResult<Unit> respondReschedule(String requestId, bool accept) =>
      _call('respondReschedule', {'requestId': requestId, 'accept': accept});

  @override
  FutureResult<Unit> completeTrip(String requestId, String volunteerId) async {
    try {
      await _functions.httpsCallable('completeTrip').call<dynamic>({
        'requestId': requestId,
        'volunteerId': volunteerId,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> startTrip(String requestId, String volunteerId) =>
      _call('startTrip', {'requestId': requestId, 'volunteerId': volunteerId});

  @override
  FutureResult<Unit> submitTravelExpense({
    required String requestId,
    required int additionalTravelCostInr,
    String? receiptPath,
  }) => _call('submitTravelExpense', {
    'requestId': requestId,
    'additionalTravelCostInr': additionalTravelCostInr,
    'receiptPath': receiptPath,
  });

  @override
  FutureResult<String> uploadTravelReceipt({
    required String requestId,
    required Uint8List bytes,
    required String contentType,
  }) async {
    final uid = _uid;
    if (uid == null) {
      return failure(const AuthFailure('You are not signed in.'));
    }
    try {
      final extension = contentType == 'image/png' ? 'png' : 'jpg';
      final path =
          'payment-receipts/$requestId/$uid/${DateTime.now().millisecondsSinceEpoch}.$extension';
      await _storage
          .ref(path)
          .putData(bytes, SettableMetadata(contentType: contentType));
      return success(path);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<RazorpayOrder> createRazorpayOrder(String requestId) async {
    try {
      final res = await _functions
          .httpsCallable('createRazorpayOrder')
          .call<dynamic>({'requestId': requestId});
      final d = Map<String, dynamic>.from(res.data as Map);
      return success(
        RazorpayOrder(
          orderId: d['orderId'] as String,
          keyId: d['keyId'] as String,
          amountPaise: (d['amountPaise'] as num).toInt(),
          amountInr: (d['amountInr'] as num).toInt(),
          currency: (d['currency'] as String?) ?? 'INR',
        ),
      );
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> verifyRazorpayPayment({
    required String requestId,
    required String razorpayOrderId,
    required String razorpayPaymentId,
    required String razorpaySignature,
  }) => _call('verifyRazorpayPayment', {
    'requestId': requestId,
    'razorpayOrderId': razorpayOrderId,
    'razorpayPaymentId': razorpayPaymentId,
    'razorpaySignature': razorpaySignature,
  });

  @override
  FutureResult<Unit> submitRating(
    String requestId,
    String volunteerId,
    int stars,
    String? feedback,
  ) => _call('submitRating', {
    'requestId': requestId,
    'volunteerId': volunteerId,
    'stars': stars,
    'feedback': feedback,
  });

  /// Shared helper to invoke a callable and map errors.
  FutureResult<Unit> _call(String name, Map<String, dynamic> data) async {
    try {
      await _functions.httpsCallable(name).call<dynamic>(data);
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  Stream<List<Assignment>> watchMyAssignments() {
    final uid = _uid;
    if (uid == null) return Stream.value(const []);
    return _db
        .collectionGroup('assignments')
        .where('volunteerId', isEqualTo: uid)
        .orderBy('acceptedAt', descending: true)
        .snapshots()
        .map(
          (snap) =>
              snap.docs.map(_toAssignment).whereType<Assignment>().toList(),
        )
        .mapErrorToFailure();
  }

  @override
  Stream<List<Assignment>> watchMyRequesterAssignments() {
    final uid = _uid;
    if (uid == null) return Stream.value(const []);
    return _db
        .collectionGroup('assignments')
        .where('requesterId', isEqualTo: uid)
        .orderBy('acceptedAt', descending: true)
        .snapshots()
        .map(
          (snap) =>
              snap.docs.map(_toAssignment).whereType<Assignment>().toList(),
        )
        .mapErrorToFailure();
  }

  @override
  Stream<List<Assignment>> watchRequestAssignments(String requestId) {
    return _requests
        .doc(requestId)
        .collection('assignments')
        .snapshots()
        .map(
          (snap) =>
              snap.docs.map(_toAssignment).whereType<Assignment>().toList(),
        )
        .mapErrorToFailure();
  }

  // --- mapping ---------------------------------------------------------------

  Assignment? _toAssignment(QueryDocumentSnapshot<Map<String, dynamic>> doc) {
    final d = doc.data();
    // requestId = the assignment's grandparent doc (requests/{id}/assignments/{vid}).
    final requestId = doc.reference.parent.parent?.id;
    final scheduled = (d['scheduledDate'] as Timestamp?)?.toDate();
    if (requestId == null || scheduled == null) return null;
    return Assignment(
      requestId: requestId,
      volunteerId: (d['volunteerId'] as String?) ?? doc.id,
      volunteerName: (d['volunteerName'] as String?) ?? '',
      volunteerPhone: d['volunteerPhone'] as String?,
      requesterId: (d['requesterId'] as String?) ?? '',
      requesterName: (d['requesterName'] as String?) ?? '',
      requesterPhone: d['requesterPhone'] as String?,
      scheduledDate: scheduled,
      startTime: (d['startTime'] as String?) ?? '',
      expectedDurationMinutes:
          (d['expectedDurationMinutes'] as num?)?.toInt() ?? 60,
      meetingPoint: (d['meetingPoint'] as String?) ?? '',
      destination: (d['destination'] as String?) ?? '',
      genderPreference: GenderPreference.fromWire(
        d['genderPreference'] as String?,
      ),
      scheduledStartAt: (d['scheduledStartAt'] as Timestamp?)?.toDate(),
      numTravellers: (d['numTravellers'] as num?)?.toInt() ?? 1,
      amountInrEstimate: (d['amountInrEstimate'] as num?)?.toInt() ?? 0,
      tripStatus: TripStatus.fromWire(d['tripStatus'] as String?),
      acceptedAt: (d['acceptedAt'] as Timestamp?)?.toDate(),
      startedAt: (d['startedAt'] as Timestamp?)?.toDate(),
      endedAt: (d['endedAt'] as Timestamp?)?.toDate(),
      durationMinutes: (d['durationMinutes'] as num?)?.toInt(),
      amountInr: (d['amountInr'] as num?)?.toInt(),
      travelCostInr: (d['travelCostInr'] as num?)?.toInt(),
      paymentReviewEndsAt: (d['paymentReviewEndsAt'] as Timestamp?)?.toDate(),
      additionalTravelCostClaimedInr:
          (d['additionalTravelCostClaimedInr'] as num?)?.toInt(),
      receiptStoragePath: d['receiptStoragePath'] as String?,
      expenseClaimStatus: d['expenseClaimStatus'] as String?,
      paymentStatus: PaymentStatus.fromWire(d['paymentStatus'] as String?),
      requesterPaidAt: (d['requesterPaidAt'] as Timestamp?)?.toDate(),
      travAcserReceivedAt: (d['travAcserReceivedAt'] as Timestamp?)?.toDate(),
      rescheduleStatus: d['rescheduleStatus'] as String?,
      requesterRatingStars: (d['requesterRatingStars'] as num?)?.toInt(),
      requesterRatingFeedback: d['requesterRatingFeedback'] as String?,
      volunteerRatingStars: (d['volunteerRatingStars'] as num?)?.toInt(),
      volunteerRatingFeedback: d['volunteerRatingFeedback'] as String?,
    );
  }

  List<Request> _mapDocs(QuerySnapshot<Map<String, dynamic>> snap) =>
      snap.docs.map(_toRequest).whereType<Request>().toList(growable: false);

  /// Null-safe wire → [Gender] lookup (unknown/absent stays null).
  static Gender? _genderFromWire(String? wire) {
    if (wire == null) return null;
    for (final g in Gender.values) {
      if (g.wireValue == wire) return g;
    }
    return null;
  }

  Request? _toRequest(DocumentSnapshot<Map<String, dynamic>> doc) {
    final d = doc.data();
    if (d == null) return null;
    final city = City.fromWire(d['serviceCity'] as String?);
    final state = Region.fromWireOrNull(d['serviceArea'] as String?);
    final scheduled = (d['scheduledDate'] as Timestamp?)?.toDate();
    if (city == null || state == null || scheduled == null) return null;
    return Request(
      id: doc.id,
      requesterId: (d['requesterId'] as String?) ?? '',
      volunteerId: d['volunteerId'] as String?,
      status: RequestStatus.fromWire((d['status'] as String?) ?? 'broadcast'),
      serviceState: state,
      serviceCity: city,
      numTravellers: (d['numTravellers'] as num?)?.toInt() ?? 1,
      numTravAcsers: (d['numTravAcsers'] as num?)?.toInt() ?? 1,
      acceptedCount: (d['acceptedCount'] as num?)?.toInt() ?? 0,
      genderPreference: GenderPreference.fromWire(
        d['genderPreference'] as String?,
      ),
      requesterGender: _genderFromWire(d['requesterGender'] as String?),
      genderRestricted: (d['genderRestricted'] as bool?) ?? false,
      genderWidened: (d['genderWidened'] as bool?) ?? false,
      scheduledDate: scheduled,
      startTime: (d['startTime'] as String?) ?? '',
      scheduledStartAt:
          (d['scheduledStartAt'] as Timestamp?)?.toDate() ??
          combineDateAndTime(scheduled, (d['startTime'] as String?) ?? '00:00'),
      expectedDurationMinutes:
          (d['expectedDurationMinutes'] as num?)?.toInt() ?? 60,
      meetingPoint: (d['meetingPoint'] as String?) ?? '',
      destination: (d['destination'] as String?) ?? '',
      purpose: d['purpose'] as String?,
      specialNote: d['specialNote'] as String?,
      estimatedAmountInr: (d['estimatedAmountInr'] as num?)?.toInt() ?? 0,
      requesterName: d['requesterName'] as String?,
      createdAt: (d['createdAt'] as Timestamp?)?.toDate(),
      tripAmountInr: (d['tripAmountInr'] as num?)?.toInt(),
      requesterPaidAt: (d['requesterPaidAt'] as Timestamp?)?.toDate(),
      paymentReviewStatus: d['paymentReviewStatus'] as String?,
      paymentReviewEndsAt: (d['paymentReviewEndsAt'] as Timestamp?)?.toDate(),
      cancelReason: d['cancelReason'] as String?,
      razorpayPaymentId: d['razorpayPaymentId'] as String?,
    );
  }
}
