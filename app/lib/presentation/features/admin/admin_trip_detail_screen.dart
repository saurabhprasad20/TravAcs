import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../core/error/failure.dart';
import '../../../core/util/scheduled_time.dart';
import '../../../domain/entities/assignment.dart';
import '../../../domain/entities/enums.dart';
import '../../../domain/entities/request.dart';
import '../../providers/admin_providers.dart';
import '../../providers/request_providers.dart';
import 'activity_log.dart';
import 'admin_common.dart';

/// Full record of one trip, active or past: the request, the money, each
/// TravAcser's part in it, and the log of everything that happened. Stays live
/// while open.
class AdminTripDetailScreen extends ConsumerWidget {
  const AdminTripDetailScreen({super.key, required this.requestId});
  final String requestId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final trip = ref.watch(adminTripProvider(requestId));
    return Scaffold(
      appBar: AppBar(title: const Text('Trip details')),
      body: SafeArea(
        top: false,
        child: trip.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (e, _) => AdminMessage(failureMessage(e)),
          data:
              (r) =>
                  r == null
                      ? const AdminMessage('This trip could not be found.')
                      : _body(context, ref, r),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, WidgetRef ref, Request r) {
    final assignments = ref.watch(requestAssignmentsProvider(requestId));
    final log = ref.watch(tripLogProvider(requestId));
    final requesterPhone =
        ref.watch(adminAccountsByIdProvider)[r.requesterId]?.phone;
    final purpose = r.purpose?.trim() ?? '';
    final note = r.specialNote?.trim() ?? '';
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 32),
      children: [
        const AdminHeading('Trip'),
        AdminField('Status', tripOutcome(r), icon: Icons.flag_outlined),
        AdminField(
          'User',
          r.requesterName ?? 'User',
          icon: Icons.person_outline,
        ),
        if (requesterPhone != null)
          AdminField('User phone', requesterPhone, icon: Icons.phone_outlined),
        AdminField('Trip time', tripWhen(r), icon: Icons.schedule),
        AdminField('City', r.serviceCity.label, icon: Icons.location_city),
        AdminField('Pick-up location', r.meetingPoint, icon: Icons.my_location),
        AdminField('Destination', r.destination, icon: Icons.place_outlined),
        AdminField(
          'Travellers',
          '${r.numTravellers}',
          icon: Icons.group_outlined,
        ),
        AdminField(
          'TravAcsers',
          '${r.acceptedCount} of ${r.numTravAcsers} filled',
          icon: Icons.volunteer_activism_outlined,
        ),
        AdminField(
          'Gender preference',
          r.genderPreference.label,
          icon: Icons.wc_outlined,
        ),
        AdminField(
          'Expected duration',
          '${r.expectedDurationMinutes} min',
          icon: Icons.timelapse,
        ),
        if (purpose.isNotEmpty)
          AdminField('Purpose', purpose, icon: Icons.info_outline),
        if (note.isNotEmpty)
          AdminField('Note', note, icon: Icons.sticky_note_2_outlined),
        if (r.createdAt != null)
          AdminField(
            'Requested on',
            adminDateTime(r.createdAt!),
            icon: Icons.add_circle_outline,
          ),
        AdminField('Trip ID', r.id, icon: Icons.tag),

        const AdminHeading('Payment'),
        AdminField('Estimated amount', '₹${r.estimatedAmountInr}'),
        if (r.tripAmountInr != null)
          AdminField('Final amount', '₹${r.tripAmountInr}'),
        AdminField('Payment status', tripPayment(r)),
        if (r.requesterPaidAt != null)
          AdminField('Paid on', adminDateTime(r.requesterPaidAt!)),
        if (r.razorpayPaymentId != null)
          AdminField('Razorpay payment ID', r.razorpayPaymentId!),

        const AdminHeading('TravAcsers'),
        assignments.when(
          loading: () => const LinearProgressIndicator(),
          error: (e, _) => Text(failureMessage(e)),
          data:
              (list) =>
                  list.isEmpty
                      ? const Text('No TravAcser accepted this trip.')
                      : Column(
                        children: [
                          for (final a in list) _TravAcserCard(assignment: a),
                        ],
                      ),
        ),

        const AdminHeading('Trip log'),
        log.when(
          loading: () => const LinearProgressIndicator(),
          error: (e, _) => Text(failureMessage(e)),
          data:
              (entries) =>
                  entries.isEmpty
                      ? const Text(
                        'Nothing was logged for this trip. It took place '
                        'before the activity log was added.',
                      )
                      : Card(
                        child: Column(
                          children: [
                            for (final e in entries)
                              AuditLogTile(
                                entry: e,
                                linkToTrip: false,
                                showDate: true,
                              ),
                          ],
                        ),
                      ),
        ),
      ],
    );
  }
}

/// Date and start time of a trip, e.g. "Thu, Jan 7, 2027, 10:00 AM".
String tripWhen(Request r) =>
    '${DateFormat.yMMMEd().format(r.scheduledDate)}, '
    '${formatTime12h(r.startTime)}';

/// Trip status, with the reason when the system cancelled it.
String tripOutcome(Request r) =>
    r.cancelReason == 'no_travacser'
        ? 'Cancelled automatically, no TravAcser found'
        : r.status.label;

/// Where the trip's single payment stands.
String tripPayment(Request r) {
  if (r.isPaid) return 'Paid';
  if (r.status != RequestStatus.completed) return 'Nothing to pay';
  if (!r.isPaymentPending) return 'No amount recorded';
  return r.isPaymentReady(DateTime.now())
      ? 'Waiting for the User to pay'
      : 'Amount under review';
}

/// One TravAcser's part in the trip: times, billing, expense claim, ratings.
class _TravAcserCard extends ConsumerWidget {
  const _TravAcserCard({required this.assignment});
  final Assignment assignment;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final a = assignment;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              header: true,
              child: Text(
                a.volunteerName,
                style: Theme.of(
                  context,
                ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700),
              ),
            ),
            AdminField('Status', a.tripStatus.label),
            if (a.volunteerPhone != null)
              AdminField('Phone', a.volunteerPhone!),
            if (a.acceptedAt != null)
              AdminField('Accepted', adminDateTime(a.acceptedAt!)),
            if (a.startedAt != null)
              AdminField('Started', adminDateTime(a.startedAt!)),
            if (a.endedAt != null)
              AdminField('Ended', adminDateTime(a.endedAt!)),
            if (a.durationMinutes != null)
              AdminField('Actual duration', '${a.durationMinutes} min'),
            if (a.amountInr != null)
              AdminField('Amount', '₹${a.amountInr} (${a.amountBreakdown})'),
            if (a.additionalTravelCostClaimedInr != null)
              AdminField(
                'Extra travel cost claimed',
                '₹${a.additionalTravelCostClaimedInr}, '
                    '${a.expenseClaimStatus == 'reviewed' ? 'reviewed' : 'not reviewed'}',
              ),
            if (a.receiptStoragePath != null)
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  icon: const Icon(Icons.receipt_long),
                  label: const Text('Open receipt'),
                  onPressed:
                      () => openTravelReceipt(
                        context,
                        ref,
                        a.receiptStoragePath!,
                      ),
                ),
              ),
            if (a.requesterRatingStars != null)
              AdminField(
                'Rated by the User',
                _rating(a.requesterRatingStars!, a.requesterRatingFeedback),
              ),
            if (a.volunteerRatingStars != null)
              AdminField(
                'Rated the User',
                _rating(a.volunteerRatingStars!, a.volunteerRatingFeedback),
              ),
          ],
        ),
      ),
    );
  }

  static String _rating(int stars, String? feedback) {
    final text = feedback?.trim() ?? '';
    return '$stars out of 5 stars${text.isEmpty ? '' : '. “$text”'}';
  }
}
