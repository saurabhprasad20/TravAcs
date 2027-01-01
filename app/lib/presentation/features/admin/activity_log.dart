import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../core/error/failure.dart';
import '../../../domain/entities/audit_log_entry.dart';
import '../../../domain/entities/enums.dart';
import '../../../domain/entities/profile.dart';
import '../../../domain/repositories/admin_repository.dart';
import '../../providers/admin_providers.dart';
import 'admin_common.dart';
import 'admin_trip_detail_screen.dart';

/// Everything that happened on the platform, newest first.
class ActivityLogTab extends StatefulWidget {
  const ActivityLogTab({super.key});

  @override
  State<ActivityLogTab> createState() => _ActivityLogTabState();
}

class _ActivityLogTabState extends State<ActivityLogTab> {
  AuditLogFilter _filter = AuditLogFilter.all;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
          child: DropdownButtonFormField<AuditLogFilter>(
            value: _filter,
            isExpanded: true,
            decoration: const InputDecoration(labelText: 'Show'),
            items: [
              for (final f in AuditLogFilter.values)
                DropdownMenuItem(value: f, child: Text(f.label)),
            ],
            onChanged: (f) => setState(() => _filter = f ?? _filter),
          ),
        ),
        // A new key per filter starts again from the first page.
        Expanded(child: AuditLogList(key: ValueKey(_filter), filter: _filter)),
      ],
    );
  }
}

/// Every log entry involving one account, including its trips.
class AccountActivityScreen extends StatelessWidget {
  const AccountActivityScreen({super.key, required this.account});
  final Profile account;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text('Activity of ${account.fullName}')),
    body: SafeArea(top: false, child: AuditLogList(accountId: account.id)),
  );
}

/// Paged log list, grouped under a heading per day.
class AuditLogList extends ConsumerStatefulWidget {
  const AuditLogList({
    super.key,
    this.filter = AuditLogFilter.all,
    this.accountId,
  });
  final AuditLogFilter filter;
  final String? accountId;

  @override
  ConsumerState<AuditLogList> createState() => _AuditLogListState();
}

class _AuditLogListState extends ConsumerState<AuditLogList> {
  int _limit = kAdminPageSize;

  /// Last page shown, kept on screen while a longer one loads.
  AuditLogPage? _shown;

  @override
  Widget build(BuildContext context) {
    final result = ref.watch(
      auditLogProvider((
        filter: widget.filter,
        accountId: widget.accountId,
        limit: _limit,
      )),
    );
    if (result.hasError) return AdminMessage(failureMessage(result.error!));
    final page = _shown = result.value ?? _shown;
    if (page == null) return const Center(child: CircularProgressIndicator());
    if (page.entries.isEmpty) {
      return const AdminMessage('Nothing has been logged here yet.');
    }

    // Flatten into day headings (String) and entries.
    final rows = <Object>[];
    String? day;
    for (final entry in page.entries) {
      final entryDay = DateFormat.yMMMMEEEEd().format(entry.at);
      if (entryDay != day) rows.add(day = entryDay);
      rows.add(entry);
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 24),
      itemCount: rows.length + (page.hasMore ? 1 : 0),
      itemBuilder: (context, i) {
        if (i == rows.length) {
          return AdminLoadMore(
            loading: result.isLoading,
            label: 'Load older activity',
            onPressed: () => setState(() => _limit += kAdminPageSize),
          );
        }
        final row = rows[i];
        return row is AuditLogEntry
            ? Card(child: AuditLogTile(entry: row))
            : AdminHeading(row as String);
      },
    );
  }
}

/// One log entry: what happened, who did it, the details and the time. Opens
/// the trip when there is one ([linkToTrip] is off on the trip's own page).
class AuditLogTile extends ConsumerWidget {
  const AuditLogTile({
    super.key,
    required this.entry,
    this.linkToTrip = true,
    this.showDate = false,
  });
  final AuditLogEntry entry;
  final bool linkToTrip;

  /// Show the full date, for lists that aren't grouped under day headings.
  final bool showDate;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(adminAccountsByIdProvider);
    final requestId = linkToTrip ? entry.requestId : null;
    final role = entry.actorRole;
    final by = switch (role) {
      null => 'Automatic',
      UserRole.admin => 'By an admin',
      _ =>
        'By ${adminAccountName(accounts, entry.actorId, role: role)} '
            '(${role.label})',
    };
    final subject = entry.subjectId;
    final lines = [
      by,
      if (subject != null && subject != entry.actorId)
        'Account: ${adminAccountName(accounts, subject)}',
      ...entry.facts(
        formatDateTime: adminDateTime,
        formatDay: DateFormat.yMMMd().format,
      ),
      'Logged: ${showDate ? adminDateTime(entry.at) : DateFormat.jm().format(entry.at)}',
    ];
    final text = Theme.of(context).textTheme;
    void openTrip() => Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => AdminTripDetailScreen(requestId: requestId!),
      ),
    );

    return Semantics(
      container: true,
      button: requestId != null,
      label: '${entry.title}. ${lines.join('. ')}',
      onTapHint: requestId == null ? null : 'open the trip',
      onTap: requestId == null ? null : openTrip,
      excludeSemantics: true,
      child: InkWell(
        onTap: requestId == null ? null : openTrip,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: [
              Icon(_icon(entry.type), size: 24),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      entry.title,
                      style: text.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    for (final line in lines)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(line, style: text.bodyMedium),
                      ),
                  ],
                ),
              ),
              if (requestId != null) const Icon(Icons.chevron_right),
            ],
          ),
        ),
      ),
    );
  }

  static IconData _icon(String type) => switch (type) {
    'payment_received' ||
    'payment_started' ||
    'payment_review_finalized' ||
    'compensation_set' => Icons.currency_rupee,
    'expense_submitted' => Icons.receipt_long,
    'trip_completed' || 'verification_approved' => Icons.check_circle_outline,
    'trip_cancelled' ||
    'trip_auto_cancelled' ||
    'travacser_cancelled' ||
    'reschedule_declined' ||
    'reschedule_expired' ||
    'verification_rejected' => Icons.cancel_outlined,
    'trip_started' => Icons.directions_walk,
    'trip_rescheduled' || 'reschedule_confirmed' => Icons.event_repeat,
    'travacser_rated' || 'user_rated' => Icons.star_outline,
    'account_suspended' => Icons.block,
    'suspension_lifted' => Icons.lock_open,
    'account_created' ||
    'account_deleted' ||
    'profile_updated' ||
    'availability_changed' => Icons.person_outline,
    _ => Icons.history,
  };
}
