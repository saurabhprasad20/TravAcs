import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../core/error/failure.dart';
import '../../../core/util/scheduled_time.dart';
import '../../../domain/entities/audit_log_entry.dart';
import '../../../domain/entities/enums.dart';
import '../../../domain/entities/request.dart';
import '../../../domain/repositories/request_repository.dart';
import '../../providers/admin_providers.dart';
import '../shared/request_card.dart';
import 'admin_common.dart';
import 'admin_trip_detail_screen.dart';

/// Every finished trip: app trips by outcome, or the manually logged ones, for
/// a chosen period, with search over what is loaded.
class PastTripsTab extends ConsumerStatefulWidget {
  const PastTripsTab({super.key});

  @override
  ConsumerState<PastTripsTab> createState() => _PastTripsTabState();
}

class _PastTripsTabState extends ConsumerState<PastTripsTab> {
  static const _periods = {
    null: 'Any time',
    7: 'Last 7 days',
    30: 'Last 30 days',
    90: 'Last 90 days',
    365: 'Last 12 months',
  };

  final _search = TextEditingController();

  /// Null = trips logged by hand.
  PastTripFilter? _filter = PastTripFilter.all;
  int? _days;
  int _limit = kAdminPageSize;

  /// Last rows shown, kept on screen while a longer page loads.
  ({List<Object> rows, bool hasMore})? _shown;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  void _reload(VoidCallback change) => setState(() {
    change();
    _limit = kAdminPageSize;
    _shown = null;
  });

  @override
  Widget build(BuildContext context) {
    final filter = _filter;
    // Date only, so the query stays the same between rebuilds.
    final from =
        _days == null
            ? null
            : DateUtils.addDaysToDate(
              DateUtils.dateOnly(DateTime.now()),
              -_days!,
            );
    final AsyncValue<({List<Object> rows, bool hasMore})> result =
        filter == null
            ? ref
                .watch(manualTripsProvider((from: from, limit: _limit)))
                .whenData((p) => (rows: p.trips, hasMore: p.hasMore))
            : ref
                .watch(
                  pastTripsProvider((
                    filter: filter,
                    from: from,
                    limit: _limit,
                  )),
                )
                .whenData((p) => (rows: p.trips, hasMore: p.hasMore));
    final page = _shown = result.value ?? _shown;

    final query = _search.text.trim().toLowerCase();
    final all = page?.rows ?? const <Object>[];
    final rows =
        query.isEmpty
            ? all
            : all.where((t) => _searchText(t).contains(query)).toList();

    final Widget? message;
    if (result.hasError) {
      message = AdminMessage(failureMessage(result.error!));
    } else if (page == null) {
      message = const Padding(
        padding: EdgeInsets.all(32),
        child: Center(child: CircularProgressIndicator()),
      );
    } else if (rows.isEmpty) {
      message = AdminMessage(
        query.isEmpty
            ? 'No trips match these filters.'
            : 'No loaded trip matches “${_search.text.trim()}”.',
      );
    } else {
      message = null;
    }

    final hasMore = !result.hasError && (page?.hasMore ?? false);
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 16, 12, 24),
      itemCount: 1 + (message != null ? 1 : rows.length) + (hasMore ? 1 : 0),
      itemBuilder: (context, i) {
        if (i == 0) return _controls(rows.length, all.length, hasMore);
        if (message != null && i == 1) return message;
        if (message == null && i <= rows.length) {
          final trip = rows[i - 1];
          return trip is Request
              ? AdminTripRow(trip: trip)
              : _ManualTripRow(trip: trip as ManualTrip);
        }
        return AdminLoadMore(
          loading: result.isLoading,
          label: 'Load older trips',
          onPressed: () => setState(() => _limit += kAdminPageSize),
        );
      },
    );
  }

  Widget _controls(int matching, int loaded, bool hasMore) {
    final searching = _search.text.trim().isNotEmpty;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          DropdownButtonFormField<PastTripFilter?>(
            value: _filter,
            isExpanded: true,
            decoration: const InputDecoration(labelText: 'Show'),
            items: [
              for (final f in PastTripFilter.values)
                DropdownMenuItem(value: f, child: Text(f.label)),
              const DropdownMenuItem(child: Text('Logged manually')),
            ],
            onChanged: (f) => _reload(() => _filter = f),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<int?>(
            value: _days,
            isExpanded: true,
            decoration: const InputDecoration(labelText: 'Period'),
            items: [
              for (final p in _periods.entries)
                DropdownMenuItem(value: p.key, child: Text(p.value)),
            ],
            onChanged: (d) => _reload(() => _days = d),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _search,
            decoration: InputDecoration(
              labelText: 'Search loaded trips',
              helperText: 'By name, place, city or trip ID',
              prefixIcon: const Icon(Icons.search),
              suffixIcon:
                  searching
                      ? IconButton(
                        icon: const Icon(
                          Icons.clear,
                          semanticLabel: 'Clear search',
                        ),
                        onPressed: () => setState(_search.clear),
                      )
                      : null,
            ),
            onChanged: (_) => setState(() {}),
          ),
          if (loaded > 0)
            Semantics(
              liveRegion: true,
              child: AdminHeading(
                searching
                    ? '$matching of $loaded loaded trips match'
                    : hasMore
                    ? 'Latest $loaded trips'
                    : '$loaded trip${loaded == 1 ? '' : 's'}',
              ),
            ),
        ],
      ),
    );
  }

  static String _searchText(Object trip) =>
      switch (trip) {
        Request r =>
          '${r.requesterName} ${r.meetingPoint} ${r.destination} '
              '${r.serviceCity.label} ${r.id}',
        ManualTrip m =>
          '${m.userDetails} ${m.travAcserNames} ${m.meetingPoint} '
              '${m.destination} ${m.id}',
        _ => '',
      }.toLowerCase();
}

/// One app trip in an admin list; opens its full record.
class AdminTripRow extends StatelessWidget {
  const AdminTripRow({super.key, required this.trip});
  final Request trip;

  @override
  Widget build(BuildContext context) {
    final r = trip;
    final finished = r.status == RequestStatus.completed;
    final name = r.requesterName ?? 'User';
    final lines = [
      tripWhen(r),
      '${r.meetingPoint} to ${r.destination}, ${r.serviceCity.label}',
      '${r.acceptedCount} of ${r.numTravAcsers} TravAcsers',
      if (finished) '₹${r.tripAmountInr ?? 0}, ${tripPayment(r).toLowerCase()}',
      if (r.cancelReason != null) tripOutcome(r),
    ];
    void open() => Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => AdminTripDetailScreen(requestId: r.id),
      ),
    );
    return _TripCard(
      title: name,
      lines: lines,
      semanticLabel: '$name. ${r.status.label}. ${lines.join('. ')}',
      badge: RequestStatusChip(status: r.status),
      onTap: open,
    );
  }
}

class _ManualTripRow extends StatelessWidget {
  const _ManualTripRow({required this.trip});
  final ManualTrip trip;

  @override
  Widget build(BuildContext context) {
    final lines = [
      _manualWhen(trip),
      'TravAcsers: ${trip.travAcserNames}',
      if (trip.meetingPoint != null && trip.destination != null)
        '${trip.meetingPoint} to ${trip.destination}',
    ];
    return _TripCard(
      title: trip.userDetails,
      lines: lines,
      semanticLabel:
          '${trip.userDetails}. Logged manually. ${lines.join('. ')}',
      onTap:
          () => Navigator.of(context).push(
            MaterialPageRoute<void>(builder: (_) => _ManualTripScreen(trip)),
          ),
    );
  }
}

String _manualWhen(ManualTrip t) =>
    '${DateFormat.yMMMEd().format(t.tripDate)}'
    '${t.startTime == null ? '' : ', ${formatTime12h(t.startTime!)}'}';

class _ManualTripScreen extends StatelessWidget {
  const _ManualTripScreen(this.trip);
  final ManualTrip trip;

  @override
  Widget build(BuildContext context) {
    final t = trip;
    return Scaffold(
      appBar: AppBar(title: const Text('Manual trip')),
      body: SafeArea(
        top: false,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            AdminField('User', t.userDetails, icon: Icons.person_outline),
            AdminField(
              'TravAcsers',
              t.travAcserNames,
              icon: Icons.volunteer_activism_outlined,
            ),
            AdminField('Trip time', _manualWhen(t), icon: Icons.schedule),
            if (t.meetingPoint != null)
              AdminField(
                'Meeting point',
                t.meetingPoint!,
                icon: Icons.my_location,
              ),
            if (t.destination != null)
              AdminField(
                'Destination',
                t.destination!,
                icon: Icons.place_outlined,
              ),
            if (t.numTravellers != null)
              AdminField(
                'Travellers',
                '${t.numTravellers}',
                icon: Icons.group_outlined,
              ),
            if (t.genderPreference != null)
              AdminField(
                'Gender preference',
                t.genderPreference!.label,
                icon: Icons.wc_outlined,
              ),
            if (t.expectedDurationMinutes != null)
              AdminField(
                'Expected duration',
                '${t.expectedDurationMinutes} min',
                icon: Icons.timelapse,
              ),
            if (t.estimatedAmountInr != null)
              AdminField(
                'Estimated amount',
                '₹${t.estimatedAmountInr}',
                icon: Icons.currency_rupee,
              ),
            if (t.note != null)
              AdminField('Note', t.note!, icon: Icons.sticky_note_2_outlined),
            if (t.createdAt != null)
              AdminField(
                'Logged on',
                adminDateTime(t.createdAt!),
                icon: Icons.history,
              ),
          ],
        ),
      ),
    );
  }
}

/// Shared tappable card: one screen-reader item for the whole trip.
class _TripCard extends StatelessWidget {
  const _TripCard({
    required this.title,
    required this.lines,
    required this.semanticLabel,
    required this.onTap,
    this.badge,
  });
  final String title;
  final List<String> lines;
  final String semanticLabel;
  final VoidCallback onTap;
  final Widget? badge;

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    return Card(
      child: Semantics(
        button: true,
        label: semanticLabel,
        onTapHint: 'view details',
        onTap: onTap,
        excludeSemantics: true,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      // Wraps, so the badge never squeezes a long name or
                      // overflows at large text sizes.
                      Wrap(
                        spacing: 10,
                        runSpacing: 6,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(
                            title,
                            style: text.titleMedium?.copyWith(
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          if (badge != null) badge!,
                        ],
                      ),
                      for (final line in lines)
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Text(line, style: text.bodyMedium),
                        ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                const Icon(Icons.chevron_right),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
