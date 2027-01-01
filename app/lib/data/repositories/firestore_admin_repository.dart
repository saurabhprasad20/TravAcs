import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:fpdart/fpdart.dart';

import '../../core/error/firebase_error_mapper.dart';
import '../../core/error/result.dart';
import '../../core/error/stream_error.dart';
import '../../domain/entities/audit_log_entry.dart';
import '../../domain/entities/city.dart';
import '../../domain/entities/enums.dart';
import '../../domain/entities/pending_volunteer.dart';
import '../../domain/entities/profile.dart';
import '../../domain/repositories/admin_repository.dart';

class FirestoreAdminRepository implements AdminRepository {
  FirestoreAdminRepository(this._db, this._functions);

  final FirebaseFirestore _db;
  final FirebaseFunctions _functions;

  @override
  Stream<List<PendingVolunteer>> watchPendingVolunteers() {
    return _db
        .collection('profiles')
        .where('role', isEqualTo: 'volunteer')
        .where('verificationStatus', isEqualTo: 'pending')
        .snapshots()
        .map((snap) => snap.docs.map(_toPending).toList())
        .mapErrorToFailure();
  }

  @override
  Stream<List<Profile>> watchAccounts() {
    return _db.collection('profiles').snapshots().map((snap) {
      final profiles =
          snap.docs
              .map((doc) => _toProfile(doc.id, doc.data()))
              .whereType<Profile>()
              .toList();
      profiles.sort(
        (a, b) => a.fullName.toLowerCase().compareTo(b.fullName.toLowerCase()),
      );
      return profiles;
    }).mapErrorToFailure();
  }

  @override
  Stream<AuditLogPage> watchAuditLog({
    AuditLogFilter filter = AuditLogFilter.all,
    String? accountId,
    required int limit,
  }) {
    final logs = _db.collection('auditLogs');
    final Query<Map<String, dynamic>> query =
        accountId != null
            ? logs.where('participants', arrayContains: accountId)
            : switch (filter) {
              AuditLogFilter.all => logs,
              AuditLogFilter.trips ||
              AuditLogFilter.payments ||
              AuditLogFilter.accounts => logs.where(
                'category',
                isEqualTo: filter.name,
              ),
              AuditLogFilter.adminActions => logs.where(
                'actorRole',
                isEqualTo: 'admin',
              ),
              AuditLogFilter.automatic => logs.where(
                'actorRole',
                isEqualTo: 'system',
              ),
            };
    return query
        .orderBy('at', descending: true)
        .limit(limit + 1)
        .snapshots()
        .map(
          (snap) => (
            entries:
                snap.docs
                    .take(limit)
                    .map(_toLogEntry)
                    .whereType<AuditLogEntry>()
                    .toList(),
            hasMore: snap.docs.length > limit,
          ),
        )
        .mapErrorToFailure();
  }

  @override
  Stream<List<AuditLogEntry>> watchTripLog(String requestId) {
    return _db
        .collection('auditLogs')
        .where('requestId', isEqualTo: requestId)
        .orderBy('at')
        .snapshots()
        .map(
          (snap) =>
              snap.docs.map(_toLogEntry).whereType<AuditLogEntry>().toList(),
        )
        .mapErrorToFailure();
  }

  @override
  Stream<ManualTripsPage> watchManualTrips({
    DateTime? from,
    required int limit,
  }) {
    Query<Map<String, dynamic>> query = _db.collection('tripLogs');
    if (from != null) {
      query = query.where(
        'tripDate',
        isGreaterThanOrEqualTo: Timestamp.fromDate(from),
      );
    }
    return query
        .orderBy('tripDate', descending: true)
        .limit(limit + 1)
        .snapshots()
        .map(
          (snap) => (
            trips:
                snap.docs
                    .take(limit)
                    .map(_toManualTrip)
                    .whereType<ManualTrip>()
                    .toList(),
            hasMore: snap.docs.length > limit,
          ),
        )
        .mapErrorToFailure();
  }

  @override
  FutureResult<Unit> setVerification(
    String uid,
    bool approved,
    String? reason,
  ) async {
    try {
      await _functions.httpsCallable('setVerification').call<dynamic>({
        'uid': uid,
        'decision': approved ? 'approved' : 'rejected',
        'reason': reason,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> setAccountBan(
    String uid, {
    DateTime? bannedUntil,
    String? reason,
  }) async {
    try {
      await _functions.httpsCallable('setAccountBan').call<dynamic>({
        'uid': uid,
        'bannedUntilMs': bannedUntil?.millisecondsSinceEpoch,
        'reason': reason,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> setTravelCompensation(
    String requestId,
    String volunteerId,
    int travelCostInr,
  ) async {
    try {
      await _functions.httpsCallable('setTravelCompensation').call<dynamic>({
        'requestId': requestId,
        'volunteerId': volunteerId,
        'travelCostInr': travelCostInr,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> finalizePaymentReview(String requestId) async {
    try {
      await _functions.httpsCallable('finalizePaymentReview').call<dynamic>({
        'requestId': requestId,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  @override
  FutureResult<Unit> logManualTrip({
    required String userDetails,
    required String travAcserNames,
    required DateTime tripDate,
    required String startTime,
    required int numTravellers,
    required int numTravAcsers,
    required GenderPreference genderPreference,
    required int durationMinutes,
    required String meetingPoint,
    required String destination,
    required int estimatedAmountInr,
    String? note,
  }) async {
    try {
      await _functions.httpsCallable('logManualTrip').call<dynamic>({
        'userDetails': userDetails,
        'travAcserNames': travAcserNames,
        'tripDateMs': tripDate.millisecondsSinceEpoch,
        'startTime': startTime,
        'numTravellers': numTravellers,
        'numTravAcsers': numTravAcsers,
        'genderPreference': genderPreference.wireValue,
        'durationMinutes': durationMinutes,
        'meetingPoint': meetingPoint,
        'destination': destination,
        'estimatedAmountInr': estimatedAmountInr,
        'note': note,
      });
      return success(unit);
    } catch (e) {
      return failure(mapFirebaseError(e));
    }
  }

  AuditLogEntry? _toLogEntry(QueryDocumentSnapshot<Map<String, dynamic>> doc) {
    final d = doc.data();
    final at = (d['at'] as Timestamp?)?.toDate();
    if (at == null) return null;
    final role = d['actorRole'] as String?;
    final details = (d['details'] as Map?) ?? const {};
    return AuditLogEntry(
      id: doc.id,
      type: (d['type'] as String?) ?? '',
      at: at,
      actorRole:
          role == null || role == 'system' ? null : UserRole.fromWire(role),
      actorId: d['actorId'] as String?,
      subjectId: d['subjectId'] as String?,
      requestId: d['requestId'] as String?,
      details: {
        for (final e in details.entries)
          e.key.toString():
              e.value is Timestamp
                  ? (e.value as Timestamp).toDate()
                  : e.value as Object?,
      },
    );
  }

  ManualTrip? _toManualTrip(QueryDocumentSnapshot<Map<String, dynamic>> doc) {
    final d = doc.data();
    final tripDate = (d['tripDate'] as Timestamp?)?.toDate();
    if (tripDate == null) return null;
    final gender = d['genderPreference'] as String?;
    return ManualTrip(
      id: doc.id,
      userDetails: (d['userDetails'] as String?) ?? '',
      // Older entries used `travAcserDetails`.
      travAcserNames:
          (d['travAcserNames'] ?? d['travAcserDetails'] ?? '') as String,
      tripDate: tripDate,
      startTime: d['startTime'] as String?,
      numTravellers: (d['numTravellers'] as num?)?.toInt(),
      numTravAcsers: (d['numTravAcsers'] as num?)?.toInt(),
      genderPreference:
          gender == null ? null : GenderPreference.fromWire(gender),
      expectedDurationMinutes: (d['expectedDurationMinutes'] as num?)?.toInt(),
      meetingPoint: d['meetingPoint'] as String?,
      destination: d['destination'] as String?,
      estimatedAmountInr: (d['estimatedAmountInr'] as num?)?.toInt(),
      note: d['note'] as String?,
      createdAt: (d['createdAt'] as Timestamp?)?.toDate(),
    );
  }

  PendingVolunteer _toPending(QueryDocumentSnapshot<Map<String, dynamic>> doc) {
    final d = doc.data();
    return PendingVolunteer(
      uid: doc.id,
      fullName: (d['fullName'] as String?) ?? '',
      phone: d['phone'] as String?,
      address: d['address'] as String?,
      state: Region.fromWireOrNull(d['serviceArea'] as String?),
      city: City.fromWire(d['serviceCity'] as String?),
      gender: Gender.fromWire(d['gender'] as String?),
      dateOfBirth: (d['dateOfBirth'] as Timestamp?)?.toDate(),
    );
  }

  Profile? _toProfile(String uid, Map<String, dynamic> d) {
    final roleValue = d['role'] as String?;
    if (roleValue != 'requester' && roleValue != 'volunteer') return null;
    return Profile(
      id: uid,
      role: UserRole.fromWire(roleValue!),
      fullName: (d['fullName'] as String?) ?? '',
      gender: Gender.fromWire(d['gender'] as String?),
      dateOfBirth: (d['dateOfBirth'] as Timestamp?)?.toDate(),
      phone: d['phone'] as String?,
      isActive: (d['isActive'] as bool?) ?? true,
      bannedUntil: (d['bannedUntil'] as Timestamp?)?.toDate(),
      banReason: d['banReason'] as String?,
      serviceArea: Region.fromWireOrNull(d['serviceArea'] as String?),
      serviceCity: City.fromWire(d['serviceCity'] as String?),
    );
  }
}
