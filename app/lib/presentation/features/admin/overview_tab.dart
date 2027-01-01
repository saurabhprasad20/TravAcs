import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/error/failure.dart';
import '../../../domain/entities/audit_log_entry.dart';
import '../../providers/admin_providers.dart';
import 'activity_log.dart';
import 'admin_common.dart';
import 'admin_screen.dart';

/// What needs the admin's attention right now, plus the latest activity.
class OverviewTab extends ConsumerWidget {
  const OverviewTab({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final latest = ref.watch(
      auditLogProvider((filter: AuditLogFilter.all, accountId: null, limit: 5)),
    );
    return ListView(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 24),
      children: [
        const AdminHeading('Right now'),
        _count(
          context,
          Icons.how_to_reg_outlined,
          'TravAcsers awaiting verification',
          ref.watch(pendingVolunteersProvider).whenData((l) => l.length),
          AdminTab.verifications,
        ),
        _count(
          context,
          Icons.directions_walk,
          'Active trips',
          ref.watch(activeTripsProvider).whenData((l) => l.length),
          AdminTab.activeTrips,
        ),
        _count(
          context,
          Icons.currency_rupee,
          'Trip amounts to review',
          ref.watch(paymentReviewsProvider).whenData((l) => l.length),
          AdminTab.billing,
        ),
        _count(
          context,
          Icons.block,
          'Suspended accounts',
          ref
              .watch(adminAccountsProvider)
              .whenData((l) => l.where((a) => a.isBanned).length),
          AdminTab.moderation,
        ),
        const AdminHeading('Latest activity'),
        latest.when(
          loading: () => const LinearProgressIndicator(),
          error: (e, _) => Text(failureMessage(e)),
          data:
              (page) =>
                  page.entries.isEmpty
                      ? const Text('Nothing has been logged yet.')
                      : Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          for (final e in page.entries)
                            Card(child: AuditLogTile(entry: e, showDate: true)),
                          const SizedBox(height: 8),
                          OutlinedButton(
                            onPressed: () => _open(context, AdminTab.activity),
                            child: const Text('See all activity'),
                          ),
                        ],
                      ),
        ),
      ],
    );
  }

  void _open(BuildContext context, AdminTab tab) =>
      DefaultTabController.of(context).animateTo(tab.index);

  Widget _count(
    BuildContext context,
    IconData icon,
    String label,
    AsyncValue<int> count,
    AdminTab tab,
  ) {
    final value =
        count.hasError
            ? 'Unavailable'
            : count.hasValue
            ? '${count.value}'
            : 'Loading';
    final text = Theme.of(context).textTheme;
    return Card(
      child: Semantics(
        button: true,
        label: '$label: $value',
        onTapHint: 'open ${tab.label}',
        onTap: () => _open(context, tab),
        excludeSemantics: true,
        child: ListTile(
          leading: Icon(icon),
          title: Text(label, style: text.titleMedium),
          trailing: Text(
            value,
            style: text.titleLarge?.copyWith(fontWeight: FontWeight.w800),
          ),
          onTap: () => _open(context, tab),
        ),
      ),
    );
  }
}
