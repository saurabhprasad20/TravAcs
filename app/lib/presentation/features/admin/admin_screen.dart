import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../core/accessibility/announce.dart';
import '../../../core/config/constants.dart';
import '../../../core/error/failure.dart';
import '../../../domain/entities/enums.dart';
import '../../../domain/entities/assignment.dart';
import '../../../domain/entities/pending_volunteer.dart';
import '../../../domain/entities/profile.dart';
import '../../../domain/entities/request.dart';
import '../../providers/admin_providers.dart';
import '../../providers/request_providers.dart';
import '../menu/app_menu_drawer.dart';
import 'activity_log.dart';
import 'admin_common.dart';
import 'admin_controller.dart';
import 'overview_tab.dart';
import 'past_trips_tab.dart';

/// The admin panel's tabs, in display order.
enum AdminTab {
  overview('Overview'),
  verifications('Verifications'),
  activeTrips('Active trips'),
  pastTrips('Past trips'),
  activity('Activity log'),
  billing('Billing review'),
  moderation('Moderation'),
  manualEntry('Manual entry');

  const AdminTab(this.label);
  final String label;
}

/// In-app admin panel (admin claim only): what needs attention, live and past
/// trips, the activity log, billing, moderation and manual trip entry.
class AdminScreen extends StatelessWidget {
  const AdminScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return DefaultTabController(
      length: AdminTab.values.length,
      child: Scaffold(
        appBar: AppBar(
          title: const Text('Admin'),
          bottom: TabBar(
            isScrollable: true,
            tabs: [for (final t in AdminTab.values) Tab(text: t.label)],
          ),
        ),
        drawer: const AppMenuDrawer(),
        body: SafeArea(
          top: false,
          child: TabBarView(
            children: [
              for (final t in AdminTab.values)
                switch (t) {
                  AdminTab.overview => const OverviewTab(),
                  AdminTab.verifications => const _VerificationsTab(),
                  AdminTab.activeTrips => const _ActiveTripsTab(),
                  AdminTab.pastTrips => const PastTripsTab(),
                  AdminTab.activity => const ActivityLogTab(),
                  AdminTab.billing => const _BillingReviewsTab(),
                  AdminTab.moderation => const _ModerationTab(),
                  AdminTab.manualEntry => const _ManualEntryTab(),
                },
            ],
          ),
        ),
      ),
    );
  }
}

/// Pending-TravAcser verification queue (the original admin view).
class _VerificationsTab extends ConsumerWidget {
  const _VerificationsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final pending = ref.watch(pendingVolunteersProvider);

    return pending.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => Center(child: Text(failureMessage(e))),
      data: (list) {
        if (list.isEmpty) {
          return const Center(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Text(
                'No TravAcsers awaiting verification.',
                textAlign: TextAlign.center,
              ),
            ),
          );
        }
        return ListView.builder(
          padding: const EdgeInsets.all(12),
          itemCount: list.length,
          itemBuilder: (context, i) => _PendingCard(v: list[i]),
        );
      },
    );
  }
}

/// Live tabular dashboard of every active (open / assigned / in-progress) trip.
class _ActiveTripsTab extends ConsumerWidget {
  const _ActiveTripsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final trips = ref.watch(activeTripsProvider);

    return trips.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => Center(child: Text(failureMessage(e))),
      data: (list) {
        if (list.isEmpty) {
          return const Center(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Text(
                'No active trips right now.',
                textAlign: TextAlign.center,
              ),
            ),
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
              child: Semantics(
                header: true,
                child: Text(
                  '${list.length} active trip'
                  '${list.length == 1 ? '' : 's'}',
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
            ),
            Expanded(
              child: ListView.builder(
                padding: const EdgeInsets.all(12),
                itemCount: list.length,
                itemBuilder: (context, i) => AdminTripRow(trip: list[i]),
              ),
            ),
          ],
        );
      },
    );
  }
}

class _BillingReviewsTab extends ConsumerWidget {
  const _BillingReviewsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final reviews = ref.watch(paymentReviewsProvider);
    return reviews.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => Center(child: Text(failureMessage(e))),
      data: (list) {
        if (list.isEmpty) {
          return const Center(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Text(
                'No trip payments are awaiting review.',
                textAlign: TextAlign.center,
              ),
            ),
          );
        }
        return ListView.builder(
          padding: const EdgeInsets.all(12),
          itemCount: list.length,
          itemBuilder: (context, index) {
            final request = list[index];
            final deadline = request.paymentReviewEndsAt;
            return Card(
              child: ListTile(
                title: Text(request.requesterName ?? 'User'),
                subtitle: Text(
                  'Current total: ₹${request.tripAmountInr ?? 0}'
                  '${deadline == null ? '' : '\nAuto-finalizes ${DateFormat.yMMMd().add_jm().format(deadline)}'}',
                ),
                isThreeLine: deadline != null,
                trailing: const Icon(Icons.chevron_right),
                onTap:
                    () => Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => _BillingReviewScreen(request: request),
                      ),
                    ),
              ),
            );
          },
        );
      },
    );
  }
}

class _BillingReviewScreen extends ConsumerWidget {
  const _BillingReviewScreen({required this.request});

  final Request request;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final assignments = ref.watch(requestAssignmentsProvider(request.id));
    final busy = ref.watch(adminControllerProvider).isLoading;
    return Scaffold(
      appBar: AppBar(title: const Text('Review trip payment')),
      body: SafeArea(
        top: false,
        child: assignments.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (e, _) => Center(child: Text(failureMessage(e))),
          data:
              (list) => ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  Semantics(
                    header: true,
                    child: Text(
                      request.requesterName ?? 'User',
                      style: Theme.of(context).textTheme.titleLarge,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text('Current trip total: ₹${request.tripAmountInr ?? 0}'),
                  if (request.paymentReviewEndsAt != null)
                    Text(
                      'Automatic finalization: '
                      '${DateFormat.yMMMd().add_jm().format(request.paymentReviewEndsAt!)}',
                    ),
                  const SizedBox(height: 16),
                  for (final assignment in list)
                    if (assignment.tripStatus == TripStatus.completed)
                      _expenseCard(context, ref, assignment, busy),
                  const SizedBox(height: 16),
                  FilledButton.icon(
                    icon: const Icon(Icons.check_circle_outline),
                    label: const Text('Finalize amount and enable payment'),
                    onPressed: busy ? null : () => _finalize(context, ref),
                  ),
                ],
              ),
        ),
      ),
    );
  }

  Widget _expenseCard(
    BuildContext context,
    WidgetRef ref,
    Assignment assignment,
    bool busy,
  ) {
    final claim = assignment.additionalTravelCostClaimedInr;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              assignment.volunteerName,
              style: Theme.of(context).textTheme.titleMedium,
            ),
            Text(
              'Service charge: ₹${(assignment.amountInr ?? 0) - (assignment.travelCostInr ?? 0)}',
            ),
            Text(
              'Current travel compensation: '
              '₹${assignment.travelCostInr ?? AppConstants.travelCostInr}',
            ),
            Text(
              claim == null
                  ? 'No additional travel cost submitted.'
                  : 'Requested additional travel cost: ₹$claim',
            ),
            if (assignment.receiptStoragePath != null)
              TextButton.icon(
                icon: const Icon(Icons.receipt_long),
                label: const Text('Open receipt'),
                onPressed:
                    () => openTravelReceipt(
                      context,
                      ref,
                      assignment.receiptStoragePath!,
                    ),
              ),
            Align(
              alignment: Alignment.centerRight,
              child: OutlinedButton(
                onPressed:
                    busy
                        ? null
                        : () => _adjustCompensation(context, ref, assignment),
                child: const Text('Set travel compensation'),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _adjustCompensation(
    BuildContext context,
    WidgetRef ref,
    Assignment assignment,
  ) async {
    final suggested =
        AppConstants.travelCostInr +
        (assignment.additionalTravelCostClaimedInr ?? 0);
    final controller = TextEditingController(text: '$suggested');
    String? error;
    final amount = await showDialog<int>(
      context: context,
      builder:
          (dialogContext) => StatefulBuilder(
            builder:
                (context, setDialogState) => AlertDialog(
                  title: Text(
                    'Travel compensation for ${assignment.volunteerName}',
                  ),
                  content: TextField(
                    controller: controller,
                    keyboardType: TextInputType.number,
                    decoration: InputDecoration(
                      labelText: 'Final travel compensation in rupees',
                      prefixText: '₹',
                      errorText: error,
                    ),
                  ),
                  actions: [
                    TextButton(
                      onPressed: () => Navigator.pop(dialogContext),
                      child: const Text('Cancel'),
                    ),
                    FilledButton(
                      onPressed: () {
                        final value = int.tryParse(controller.text.trim());
                        if (value == null || value < 0 || value > 20000) {
                          setDialogState(() {
                            error = 'Enter an amount from ₹0 to ₹20,000.';
                          });
                          return;
                        }
                        Navigator.pop(dialogContext, value);
                      },
                      child: const Text('Save'),
                    ),
                  ],
                ),
          ),
    );
    controller.dispose();
    if (amount == null || !context.mounted) return;
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .setTravelCompensation(request.id, assignment.volunteerId, amount);
    if (!context.mounted) return;
    ok
        ? A11y.announce(context, 'Travel compensation updated.')
        : _adminError(context, ref);
  }

  Future<void> _finalize(BuildContext context, WidgetRef ref) async {
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .finalizePaymentReview(request.id);
    if (!context.mounted) return;
    if (ok) {
      A11y.announce(context, 'Payment amount finalized.');
      Navigator.of(context).pop();
    } else {
      _adminError(context, ref);
    }
  }

  void _adminError(BuildContext context, WidgetRef ref) {
    final message = failureMessage(ref.read(adminControllerProvider).error);
    A11y.announce(context, message);
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(message)));
  }
}

class _ModerationTab extends ConsumerStatefulWidget {
  const _ModerationTab();

  @override
  ConsumerState<_ModerationTab> createState() => _ModerationTabState();
}

class _ModerationTabState extends ConsumerState<_ModerationTab> {
  final _reasonController = TextEditingController();
  String? _selectedUid;
  int _durationDays = 1;

  @override
  void dispose() {
    _reasonController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final accounts = ref.watch(adminAccountsProvider);
    final busy = ref.watch(adminControllerProvider).isLoading;
    return accounts.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => Center(child: Text(failureMessage(e))),
      data: (list) {
        final selected = _findSelected(list);
        final canBan =
            selected != null &&
            !selected.isBanned &&
            _reasonController.text.trim().isNotEmpty &&
            !busy;
        return ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Semantics(
              header: true,
              child: Text(
                'Temporary account suspension',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            const SizedBox(height: 8),
            const Text(
              'Select a User or TravAcser. A suspended account is signed out of '
              'the app shell and cannot read trips or perform trip actions until '
              'the suspension expires or an admin lifts it.',
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              value: selected?.id,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'Account'),
              items: [
                for (final account in list)
                  DropdownMenuItem(
                    value: account.id,
                    child: Text(
                      '${account.fullName} — ${account.role.label}'
                      '${account.isBanned ? ' — suspended' : ''}',
                    ),
                  ),
              ],
              onChanged:
                  busy
                      ? null
                      : (uid) => setState(() {
                        _selectedUid = uid;
                        _reasonController.clear();
                      }),
            ),
            if (selected != null) ...[
              const SizedBox(height: 12),
              _accountSummary(context, selected),
            ],
            if (selected != null)
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  icon: const Icon(Icons.history),
                  label: const Text('View account activity'),
                  onPressed:
                      () => Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder:
                              (_) => AccountActivityScreen(account: selected),
                        ),
                      ),
                ),
              ),
            if (selected?.isBanned == true) ...[
              const SizedBox(height: 16),
              FilledButton.icon(
                icon: const Icon(Icons.lock_open),
                label: const Text('Lift suspension now'),
                onPressed: busy ? null : () => _unban(selected!),
              ),
            ] else ...[
              const SizedBox(height: 16),
              DropdownButtonFormField<int>(
                value: _durationDays,
                decoration: const InputDecoration(
                  labelText: 'Suspension duration',
                ),
                items: const [
                  DropdownMenuItem(value: 1, child: Text('1 day')),
                  DropdownMenuItem(value: 7, child: Text('7 days')),
                  DropdownMenuItem(value: 30, child: Text('30 days')),
                  DropdownMenuItem(value: 90, child: Text('90 days')),
                ],
                onChanged:
                    busy
                        ? null
                        : (days) => setState(() => _durationDays = days ?? 1),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _reasonController,
                maxLength: 500,
                maxLines: 3,
                decoration: const InputDecoration(
                  labelText: 'Reason',
                  helperText:
                      'This explanation is shown to the suspended account.',
                ),
                onChanged: (_) => setState(() {}),
              ),
              const SizedBox(height: 8),
              FilledButton.icon(
                icon: const Icon(Icons.block),
                label: const Text('Temporarily suspend account'),
                onPressed: canBan ? () => _ban(selected) : null,
              ),
            ],
          ],
        );
      },
    );
  }

  Profile? _findSelected(List<Profile> accounts) {
    for (final account in accounts) {
      if (account.id == _selectedUid) return account;
    }
    return null;
  }

  Widget _accountSummary(BuildContext context, Profile account) {
    final until = account.bannedUntil;
    return Semantics(
      label:
          account.isBanned
              ? '${account.fullName}, ${account.role.label}, suspended until '
                  '${DateFormat.yMMMd().add_jm().format(until!)}'
              : '${account.fullName}, ${account.role.label}, active',
      child: Card(
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                account.fullName,
                style: Theme.of(context).textTheme.titleSmall,
              ),
              Text('Role: ${account.role.label}'),
              if (account.phone != null) Text('Phone: ${account.phone}'),
              Text(
                account.isBanned
                    ? 'Status: Suspended until '
                        '${DateFormat.yMMMd().add_jm().format(until!)}'
                    : 'Status: Active',
              ),
              if (account.banReason?.isNotEmpty == true)
                Text('Reason: ${account.banReason}'),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _ban(Profile account) async {
    final until = DateTime.now().add(Duration(days: _durationDays));
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .ban(account.id, until: until, reason: _reasonController.text.trim());
    if (!mounted) return;
    if (ok) {
      A11y.announce(context, '${account.fullName} temporarily suspended.');
      _reasonController.clear();
      setState(() {});
    } else {
      _showError();
    }
  }

  Future<void> _unban(Profile account) async {
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .unban(account.id);
    if (!mounted) return;
    ok
        ? A11y.announce(context, '${account.fullName} suspension lifted.')
        : _showError();
  }

  void _showError() {
    final message = failureMessage(ref.read(adminControllerProvider).error);
    A11y.announce(context, message);
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(message)));
  }
}

/// Manual trip entry — logs a phone-booked trip into the telemetry collection.
/// Uses the same fields as the trip request form (travellers, TravAcsers, gender
/// preference, date, time, duration, meeting point, destination) plus a
/// free-text field for one or more TravAcser names (item 12).
class _ManualEntryTab extends ConsumerStatefulWidget {
  const _ManualEntryTab();

  @override
  ConsumerState<_ManualEntryTab> createState() => _ManualEntryTabState();
}

class _ManualEntryTabState extends ConsumerState<_ManualEntryTab> {
  final _formKey = GlobalKey<FormState>();
  final _userController = TextEditingController();
  final _travAcserNamesController = TextEditingController();
  final _meetingController = TextEditingController();
  final _destinationController = TextEditingController();
  final _noteController = TextEditingController();
  DateTime? _date;
  TimeOfDay? _time;
  int _numTravellers = 1;
  int _numTravAcsers = 1;
  GenderPreference _genderPreference = GenderPreference.anyGender;
  int _durationMinutes = 60;

  static const int _minDurationMinutes = 60;
  static const int _maxDurationMinutes = 480;
  static const int _durationStepMinutes = 30;
  static const int _maxTravellers = 6;

  int get _minTravAcsers => Request.suggestedTravAcsers(_numTravellers);
  int get _estimate =>
      Request.computeEstimate(_durationMinutes, _numTravellers, _numTravAcsers);

  @override
  void dispose() {
    _userController.dispose();
    _travAcserNamesController.dispose();
    _meetingController.dispose();
    _destinationController.dispose();
    _noteController.dispose();
    super.dispose();
  }

  Future<void> _pickDate() async {
    final now = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _date ?? now,
      firstDate: DateUtils.dateOnly(now),
      lastDate: now.add(const Duration(days: 365)),
      helpText: 'Trip date',
    );
    if (picked != null && mounted) {
      setState(() => _date = DateUtils.dateOnly(picked));
    }
  }

  Future<void> _pickTime() async {
    final picked = await showTimePicker(
      context: context,
      initialTime: _time ?? TimeOfDay.now(),
    );
    if (picked != null && mounted) setState(() => _time = picked);
  }

  String _durationText(int minutes) {
    final h = minutes ~/ 60;
    final m = minutes % 60;
    final hLabel = h == 1 ? '1 hour' : '$h hours';
    return m == 0 ? hLabel : '$hLabel $m min';
  }

  Future<void> _submit() async {
    if (!(_formKey.currentState?.validate() ?? false)) return;
    if (_date == null) {
      _announce('Please choose the trip date.');
      return;
    }
    if (_time == null) {
      _announce('Please choose the start time.');
      return;
    }
    final startTime =
        '${_time!.hour.toString().padLeft(2, '0')}:${_time!.minute.toString().padLeft(2, '0')}';
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .logManualTrip(
          userDetails: _userController.text.trim(),
          travAcserNames: _travAcserNamesController.text.trim(),
          tripDate: _date!,
          startTime: startTime,
          numTravellers: _numTravellers,
          numTravAcsers: _numTravAcsers,
          genderPreference: _genderPreference,
          durationMinutes: _durationMinutes,
          meetingPoint: _meetingController.text.trim(),
          destination: _destinationController.text.trim(),
          estimatedAmountInr: _estimate,
          note:
              _noteController.text.trim().isEmpty
                  ? null
                  : _noteController.text.trim(),
        );
    if (!mounted) return;
    if (ok) {
      _announce('Manual trip logged.');
      _formKey.currentState?.reset();
      _userController.clear();
      _travAcserNamesController.clear();
      _meetingController.clear();
      _destinationController.clear();
      _noteController.clear();
      setState(() {
        _date = null;
        _time = null;
        _numTravellers = 1;
        _numTravAcsers = 1;
        _genderPreference = GenderPreference.anyGender;
        _durationMinutes = 60;
      });
    } else {
      _announce(failureMessage(ref.read(adminControllerProvider).error));
    }
  }

  void _announce(String msg) {
    A11y.announce(context, msg);
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(msg)));
  }

  String? _required(String? v) =>
      (v == null || v.trim().isEmpty) ? 'Required' : null;

  @override
  Widget build(BuildContext context) {
    final busy = ref.watch(adminControllerProvider).isLoading;
    final maxTravAcsers = _numTravellers;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Form(
          key: _formKey,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                'Log a trip booked outside the app (e.g. by phone) in the same '
                'format as a request, so it is captured in the trip records.',
                style: Theme.of(context).textTheme.bodyMedium,
              ),
              const SizedBox(height: 16),
              TextFormField(
                controller: _userController,
                decoration: const InputDecoration(
                  labelText: 'User details',
                  hintText: 'Name and phone of the User',
                ),
                validator: _required,
              ),
              const SizedBox(height: 12),
              // The extra field (item 12): one or more TravAcser names.
              TextFormField(
                controller: _travAcserNamesController,
                decoration: const InputDecoration(
                  labelText: 'TravAcser names (one or more)',
                  hintText: 'e.g. Ravi Kumar, Priya Singh',
                ),
                validator: _required,
              ),
              const Divider(height: 24),
              DropdownButtonFormField<int>(
                value: _numTravellers,
                decoration: const InputDecoration(
                  labelText: 'Number of travellers',
                ),
                items: [
                  for (var i = 1; i <= _maxTravellers; i++)
                    DropdownMenuItem(value: i, child: Text('$i')),
                ],
                onChanged:
                    (v) => setState(() {
                      _numTravellers = v ?? 1;
                      // Reset to the suggested count so the TravAcser value always
                      // stays within the (min..travellers) dropdown range.
                      _numTravAcsers = Request.suggestedTravAcsers(
                        _numTravellers,
                      );
                    }),
              ),
              const SizedBox(height: 12),
              DropdownButtonFormField<int>(
                value: _numTravAcsers,
                decoration: const InputDecoration(
                  labelText: 'Number of TravAcsers',
                ),
                items: [
                  for (var i = _minTravAcsers; i <= maxTravAcsers; i++)
                    DropdownMenuItem(value: i, child: Text('$i')),
                ],
                onChanged:
                    (v) => setState(() => _numTravAcsers = v ?? _minTravAcsers),
              ),
              const SizedBox(height: 12),
              DropdownButtonFormField<GenderPreference>(
                value: _genderPreference,
                isExpanded: true,
                decoration: const InputDecoration(
                  labelText: 'TravAcser gender preference',
                ),
                items:
                    GenderPreference.values
                        .map(
                          (g) =>
                              DropdownMenuItem(value: g, child: Text(g.label)),
                        )
                        .toList(),
                onChanged:
                    (g) => setState(
                      () => _genderPreference = g ?? GenderPreference.anyGender,
                    ),
              ),
              const Divider(height: 24),
              Semantics(
                button: true,
                excludeSemantics: true,
                label:
                    'Trip date, ${_date == null ? 'not set' : DateFormat.yMMMEd().format(_date!)}',
                child: ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Trip date'),
                  subtitle: Text(
                    _date == null
                        ? 'Not set'
                        : DateFormat.yMMMEd().format(_date!),
                  ),
                  trailing: const Icon(Icons.calendar_today),
                  onTap: _pickDate,
                ),
              ),
              Semantics(
                button: true,
                excludeSemantics: true,
                label: 'Start time, ${_time?.format(context) ?? 'not set'}',
                child: ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Start time'),
                  subtitle: Text(_time?.format(context) ?? 'Not set'),
                  trailing: const Icon(Icons.access_time),
                  onTap: _pickTime,
                ),
              ),
              const SizedBox(height: 12),
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Expected duration: ${_durationText(_durationMinutes)}',
                    style: Theme.of(context).textTheme.labelLarge,
                  ),
                  Slider(
                    value: _durationMinutes.toDouble(),
                    min: _minDurationMinutes.toDouble(),
                    max: _maxDurationMinutes.toDouble(),
                    divisions:
                        (_maxDurationMinutes - _minDurationMinutes) ~/
                        _durationStepMinutes,
                    label: _durationText(_durationMinutes),
                    semanticFormatterCallback: (v) => _durationText(v.round()),
                    onChanged:
                        (v) => setState(() => _durationMinutes = v.round()),
                  ),
                ],
              ),
              const Divider(height: 24),
              TextFormField(
                controller: _meetingController,
                decoration: const InputDecoration(labelText: 'Meeting point'),
                validator: _required,
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: _destinationController,
                decoration: const InputDecoration(labelText: 'Destination'),
                validator: _required,
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: _noteController,
                maxLines: 2,
                decoration: const InputDecoration(labelText: 'Note (optional)'),
              ),
              const SizedBox(height: 12),
              Text(
                'Estimated amount: ₹$_estimate',
                style: Theme.of(context).textTheme.titleMedium,
              ),
              const SizedBox(height: 20),
              FilledButton(
                onPressed: busy ? null : _submit,
                child:
                    busy
                        ? const SizedBox(
                          height: 22,
                          width: 22,
                          child: CircularProgressIndicator(strokeWidth: 2.5),
                        )
                        : const Text('Log trip'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _PendingCard extends ConsumerWidget {
  const _PendingCard({required this.v});
  final PendingVolunteer v;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final busy = ref.watch(adminControllerProvider).isLoading;
    final region = [
      v.city?.label,
      v.state?.label,
    ].where((s) => s != null).join(', ');

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(v.fullName, style: Theme.of(context).textTheme.titleMedium),
            if (v.phone != null) _row(Icons.phone_outlined, v.phone!),
            if (region.isNotEmpty) _row(Icons.place_outlined, region),
            if (v.address != null) _row(Icons.home_outlined, v.address!),
            if (v.gender != null) _row(Icons.person_outline, v.gender!.label),
            const SizedBox(height: 12),
            // The theme's FilledButton is full-width, which has no finite size
            // inside a Row, so both buttons must be Expanded.
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size(0, 52),
                    ),
                    onPressed: busy ? null : () => _reject(context, ref),
                    child: const Text('Reject'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: FilledButton(
                    onPressed: busy ? null : () => _approve(context, ref),
                    child: const Text('Approve'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _approve(BuildContext context, WidgetRef ref) async {
    final ok = await ref.read(adminControllerProvider.notifier).approve(v.uid);
    if (context.mounted) {
      ok
          ? A11y.announce(context, '${v.fullName} approved.')
          : _err(context, ref);
    }
  }

  Future<void> _reject(BuildContext context, WidgetRef ref) async {
    final controller = TextEditingController();
    final reason = await showDialog<String>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text('Reject ${v.fullName}?'),
            content: TextField(
              controller: controller,
              autofocus: true,
              decoration: const InputDecoration(labelText: 'Reason (optional)'),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: const Text('Cancel'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, controller.text.trim()),
                child: const Text('Reject'),
              ),
            ],
          ),
    );
    controller.dispose();
    if (reason == null) return; // cancelled
    final ok = await ref
        .read(adminControllerProvider.notifier)
        .reject(v.uid, reason.isEmpty ? null : reason);
    if (context.mounted) {
      ok
          ? A11y.announce(context, '${v.fullName} rejected.')
          : _err(context, ref);
    }
  }

  void _err(BuildContext context, WidgetRef ref) {
    final msg = failureMessage(ref.read(adminControllerProvider).error);
    A11y.announce(context, msg);
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(msg)));
  }

  Widget _row(IconData icon, String text) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 2),
    child: Row(
      children: [
        Icon(icon, size: 18),
        const SizedBox(width: 8),
        Expanded(child: Text(text)),
      ],
    ),
  );
}
