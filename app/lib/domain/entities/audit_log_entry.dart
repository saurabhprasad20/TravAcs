import 'enums.dart';

/// Which part of the activity log the admin is looking at.
enum AuditLogFilter {
  all('All activity'),
  trips('Trips'),
  payments('Payments'),
  accounts('Accounts'),
  adminActions('Admin actions'),
  automatic('Automatic actions');

  const AuditLogFilter(this.label);
  final String label;
}

/// One entry of the admin activity log (`auditLogs/{id}`), written only by the
/// Cloud Functions triggers. Entries carry account ids, never names, so the
/// display name is looked up when shown.
class AuditLogEntry {
  const AuditLogEntry({
    required this.id,
    required this.type,
    required this.at,
    this.actorRole,
    this.actorId,
    this.subjectId,
    this.requestId,
    this.details = const {},
  });

  final String id;
  final String type;
  final DateTime at;

  /// Who caused it. Null = the system (a scheduled job or automatic rule).
  final UserRole? actorRole;
  final String? actorId;

  /// The account the entry is about, when it differs from the actor.
  final String? subjectId;
  final String? requestId;

  /// Extra values; timestamps are already converted to [DateTime].
  final Map<String, Object?> details;

  /// Short, plain-language headline. Unknown types (from a newer backend) stay
  /// readable instead of being hidden.
  String get title => switch (type) {
    'trip_requested' => 'Trip requested',
    'trip_rescheduled' => 'Trip rescheduled',
    'trip_opened_to_all' => 'Trip opened to all genders',
    'no_travacser_warning' => 'Warned: no TravAcser found yet',
    'trip_auto_cancelled' => 'Trip auto-cancelled: no TravAcser found',
    'trip_cancelled' => 'Trip cancelled by the User',
    'trip_started' => 'Trip started',
    'trip_completed' => 'Trip completed',
    'travacser_accepted' => 'TravAcser accepted',
    'travacser_cancelled' => 'TravAcser cancelled',
    'travacser_never_started' => 'TravAcser never started',
    'reschedule_confirmed' => 'New time confirmed',
    'reschedule_declined' => 'New time declined',
    'reschedule_expired' => 'TravAcser released: new time not confirmed',
    'travacser_rated' => 'TravAcser rated',
    'user_rated' => 'User rated',
    'expense_submitted' => 'Travel expense claimed',
    'compensation_set' => 'Travel compensation set',
    'payment_review_finalized' => 'Trip amount finalized',
    'payment_started' => 'Payment started',
    'payment_received' => 'Payment received',
    'account_created' => 'Account created',
    'account_deleted' => 'Account deleted',
    'profile_updated' => 'Profile updated',
    'availability_changed' =>
      details['available'] == true
          ? 'TravAcser became available'
          : 'TravAcser became unavailable',
    'verification_approved' => 'TravAcser approved',
    'verification_rejected' => 'TravAcser rejected',
    'account_suspended' => 'Account suspended',
    'suspension_lifted' => 'Suspension lifted',
    'manual_trip_logged' => 'Manual trip logged',
    _ => _humanize(type),
  };

  /// The extra facts worth showing under the headline (may be empty).
  /// [formatDateTime] and [formatDay] keep formatting in the presentation layer.
  List<String> facts({
    required String Function(DateTime) formatDateTime,
    required String Function(DateTime) formatDay,
  }) {
    String? rupees(String key) =>
        details[key] is num ? '₹${(details[key]! as num).toInt()}' : null;
    String? date(String key) =>
        details[key] is DateTime
            ? formatDateTime(details[key]! as DateTime)
            : null;
    String? text(String key) {
      final value = details[key];
      return value is String && value.trim().isNotEmpty ? value.trim() : null;
    }

    final amount = rupees('amountInr');
    final from = date('from') ?? rupees('fromInr');
    final to = date('to') ?? rupees('toInr');
    final until = date('until');
    final tripDate = details['tripDate'];
    final reason = text('reason');
    final paymentId = text('paymentId');
    final stars = details['stars'];
    final fields = text('fields');
    return [
      if (amount != null) 'Amount: $amount',
      if (from != null && to != null)
        'Changed from $from to $to'
      else if (to != null)
        'Set to $to',
      if (until != null) 'Until $until',
      // Only the day is recorded for a manual trip, not a time.
      if (tripDate is DateTime) 'Trip date: ${formatDay(tripDate)}',
      if (stars is num) '${stars.toInt()} out of 5 stars',
      if (details['hasReceipt'] == true) 'Receipt attached',
      if (fields != null)
        'Changed: ${fields.split(',').map(_fieldLabel).join(', ')}',
      if (reason != null) 'Reason: $reason',
      if (paymentId != null) 'Payment ID: $paymentId',
    ];
  }

  static String _fieldLabel(String field) => switch (field) {
    'fullName' => 'name',
    'homeLocationText' => 'home location',
    'serviceArea' => 'state',
    'serviceCity' => 'city',
    'emergencyContact' => 'emergency contact',
    _ => field,
  };

  static String _humanize(String type) {
    final words = type.replaceAll('_', ' ').trim();
    return words.isEmpty
        ? 'Activity'
        : '${words[0].toUpperCase()}${words.substring(1)}';
  }
}

/// A trip booked outside the app and logged by an admin (`tripLogs/{id}`).
class ManualTrip {
  const ManualTrip({
    required this.id,
    required this.userDetails,
    required this.travAcserNames,
    required this.tripDate,
    this.startTime,
    this.numTravellers,
    this.numTravAcsers,
    this.genderPreference,
    this.expectedDurationMinutes,
    this.meetingPoint,
    this.destination,
    this.estimatedAmountInr,
    this.note,
    this.createdAt,
  });

  final String id;
  final String userDetails;
  final String travAcserNames;
  final DateTime tripDate;
  final String? startTime;
  final int? numTravellers;
  final int? numTravAcsers;
  final GenderPreference? genderPreference;
  final int? expectedDurationMinutes;
  final String? meetingPoint;
  final String? destination;
  final int? estimatedAmountInr;
  final String? note;
  final DateTime? createdAt;
}
