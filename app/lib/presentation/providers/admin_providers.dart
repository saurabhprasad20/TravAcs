import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../data/repositories/firestore_admin_repository.dart';
import '../../domain/entities/audit_log_entry.dart';
import '../../domain/entities/enums.dart';
import '../../domain/entities/pending_volunteer.dart';
import '../../domain/entities/profile.dart';
import '../../domain/entities/request.dart';
import '../../domain/repositories/admin_repository.dart';
import '../../domain/repositories/request_repository.dart';
import 'auth_providers.dart';
import 'core_providers.dart';
import 'request_providers.dart' show requestRepositoryProvider;

final adminRepositoryProvider = Provider<AdminRepository>((ref) {
  return FirestoreAdminRepository(
    ref.watch(firestoreProvider),
    ref.watch(functionsProvider),
  );
});

/// Live list of TravAcsers awaiting verification (admin only).
final pendingVolunteersProvider = StreamProvider<List<PendingVolunteer>>((ref) {
  return ref.watch(adminRepositoryProvider).watchPendingVolunteers();
});

final adminAccountsProvider = StreamProvider<List<Profile>>((ref) {
  return ref.watch(adminRepositoryProvider).watchAccounts();
});

/// Accounts by id, for showing names next to ids in the activity log.
final adminAccountsByIdProvider = Provider<Map<String, Profile>>((ref) {
  final accounts = ref.watch(adminAccountsProvider).value ?? const [];
  return {for (final a in accounts) a.id: a};
});

typedef PastTripsQuery = ({PastTripFilter filter, DateTime? from, int limit});

/// Finished trips for the admin history (autoDispose: each filter, period and
/// page size is its own listener).
final pastTripsProvider = StreamProvider.autoDispose
    .family<PastTripsPage, PastTripsQuery>((ref, q) {
      return ref
          .watch(requestRepositoryProvider)
          .watchPastTrips(filter: q.filter, from: q.from, limit: q.limit);
    });

final manualTripsProvider = StreamProvider.autoDispose
    .family<ManualTripsPage, ({DateTime? from, int limit})>((ref, q) {
      return ref
          .watch(adminRepositoryProvider)
          .watchManualTrips(from: q.from, limit: q.limit);
    });

/// One trip, kept live while its detail page is open.
final adminTripProvider = StreamProvider.autoDispose.family<Request?, String>((
  ref,
  requestId,
) {
  return ref.watch(requestRepositoryProvider).watchTrip(requestId);
});

typedef AuditLogQuery =
    ({AuditLogFilter filter, String? accountId, int limit});

final auditLogProvider = StreamProvider.autoDispose
    .family<AuditLogPage, AuditLogQuery>((ref, q) {
      return ref
          .watch(adminRepositoryProvider)
          .watchAuditLog(
            filter: q.filter,
            accountId: q.accountId,
            limit: q.limit,
          );
    });

/// Everything logged for one trip, oldest first.
final tripLogProvider = StreamProvider.autoDispose
    .family<List<AuditLogEntry>, String>((ref, requestId) {
      return ref.watch(adminRepositoryProvider).watchTripLog(requestId);
    });

/// Raw live stream of all active-STATUS trips (broadcast/assigned/started),
/// oldest scheduled first. Filtered by [activeTripsProvider] before display.
final _activeTripsRawProvider = StreamProvider<List<Request>>((ref) {
  ref.watch(authStateChangesProvider);
  return ref.watch(requestRepositoryProvider).watchActiveTrips();
});

/// Active + upcoming trips for the admin monitoring dashboard. A trip that is
/// in progress (`started`) is always shown; a not-yet-started trip is shown
/// while it is still upcoming OR only recently overdue (within a grace window),
/// so the admin can still see a trip whose TravAcser is running a little late.
/// Long-overdue never-started trips (stale/leftover data) are hidden. Re-filters
/// on the clock so a trip drops off once it ages past the window.
final activeTripsProvider = Provider<AsyncValue<List<Request>>>((ref) {
  ref.watch(clockProvider);
  // Keep an overdue-but-unstarted trip visible for a couple of hours so the
  // admin can intervene; only older leftovers fall off.
  final cutoff = DateTime.now().subtract(const Duration(hours: 2));
  return ref
      .watch(_activeTripsRawProvider)
      .whenData(
        (list) =>
            list
                .where(
                  (r) =>
                      r.status == RequestStatus.started ||
                      r.scheduledStartAt.isAfter(cutoff),
                )
                .toList(),
      );
});

final paymentReviewsProvider = StreamProvider<List<Request>>((ref) {
  ref.watch(authStateChangesProvider);
  return ref.watch(requestRepositoryProvider).watchPaymentReviews();
});
