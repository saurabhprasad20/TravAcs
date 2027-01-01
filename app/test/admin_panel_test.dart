import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:firebase_auth_mocks/firebase_auth_mocks.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:travacs/core/theme/app_theme.dart';
import 'package:travacs/data/repositories/firestore_admin_repository.dart';
import 'package:travacs/data/repositories/firestore_request_repository.dart';
import 'package:travacs/domain/entities/audit_log_entry.dart';
import 'package:travacs/domain/repositories/request_repository.dart';
import 'package:travacs/presentation/features/admin/admin_screen.dart';
import 'package:travacs/presentation/providers/admin_providers.dart';
import 'package:travacs/presentation/providers/auth_providers.dart';
import 'package:travacs/presentation/providers/core_providers.dart';
import 'package:travacs/presentation/providers/request_providers.dart';

import 'contrast_checker.dart';

class _MockFunctions extends Mock implements FirebaseFunctions {}

class _MockStorage extends Mock implements FirebaseStorage {}

/// Admin panel: history and log queries, the screens built on them, and the
/// readability (contrast) of every tab. Runs the real repositories on an
/// in-memory Firestore.
void main() {
  late FakeFirebaseFirestore db;
  late FirestoreRequestRepository requests;
  late FirestoreAdminRepository admin;

  final now = DateTime.now();
  Timestamp ago(Duration d) => Timestamp.fromDate(now.subtract(d));

  Future<void> trip(
    String id,
    String status, {
    required int daysAgo,
    String name = 'Asha',
    Map<String, Object?> extra = const {},
  }) => db.doc('requests/$id').set({
    'requesterId': 'asha',
    'requesterName': name,
    'status': status,
    'serviceArea': 'delhi_ncr',
    'serviceCity': 'delhi_ncr',
    'numTravellers': 1,
    'numTravAcsers': 1,
    'acceptedCount': 1,
    'scheduledDate': ago(Duration(days: daysAgo)),
    'scheduledStartAt': ago(Duration(days: daysAgo)),
    'startTime': '10:00',
    'meetingPoint': 'Rajiv Chowk',
    'destination': 'AIIMS',
    'estimatedAmountInr': 249,
    ...extra,
  });

  Future<void> log(
    String id,
    String type,
    Duration age, {
    String category = 'trips',
    String role = 'requester',
    String? actor = 'asha',
    String? subject,
    String? requestId,
    Map<String, Object?> details = const {},
  }) => db.doc('auditLogs/$id').set({
    'type': type,
    'category': category,
    'actorRole': role,
    'actorId': actor,
    'subjectId': subject,
    'requestId': requestId,
    'participants': [
      if (actor != null && role != 'admin') actor,
      if (subject != null) subject,
    ],
    'details': details,
    'at': ago(age),
  });

  setUp(() async {
    db = FakeFirebaseFirestore();
    requests = FirestoreRequestRepository(
      db,
      MockFirebaseAuth(signedIn: true, mockUser: MockUser(uid: 'root')),
      _MockFunctions(),
      _MockStorage(),
    );
    admin = FirestoreAdminRepository(db, _MockFunctions());

    await db.doc('profiles/asha').set({
      'role': 'requester',
      'fullName': 'Asha Rao',
      'phone': '+919000000001',
    });
    await db.doc('profiles/ravi').set({
      'role': 'volunteer',
      'fullName': 'Ravi Kumar',
      'verificationStatus': 'pending',
    });
    await trip(
      'paid',
      'completed',
      daysAgo: 2,
      extra: {
        'tripAmountInr': 249,
        'paymentStatus': 'confirmed',
        'requesterPaidAt': ago(const Duration(days: 1)),
        'razorpayPaymentId': 'pay_123',
      },
    );
    await trip(
      'unpaid',
      'completed',
      daysAgo: 5,
      name: 'Meera',
      extra: {'tripAmountInr': 398, 'paymentStatus': 'pending'},
    );
    await trip(
      'cancelled',
      'cancelled',
      daysAgo: 40,
      name: 'Kabir',
      extra: {'cancelReason': 'no_travacser', 'acceptedCount': 0},
    );
    await trip('live', 'started', daysAgo: 0, name: 'Live User');
    await db.doc('requests/paid/assignments/ravi').set({
      'volunteerId': 'ravi',
      'volunteerName': 'Ravi Kumar',
      'requesterId': 'asha',
      'scheduledDate': ago(const Duration(days: 2)),
      'startTime': '10:00',
      'tripStatus': 'completed',
      'amountInr': 249,
      'travelCostInr': 100,
      'durationMinutes': 55,
      'requesterRatingStars': 4,
      'requesterRatingFeedback': 'Kind and on time',
    });
    await db.doc('tripLogs/m1').set({
      'userDetails': 'Phone caller',
      'travAcserNames': 'Priya',
      'tripDate': ago(const Duration(days: 3)),
    });
    await log(
      'e1',
      'trip_requested',
      const Duration(days: 3),
      requestId: 'paid',
    );
    await log(
      'e2',
      'payment_received',
      const Duration(days: 1),
      category: 'payments',
      requestId: 'paid',
      details: {'amountInr': 249, 'paymentId': 'pay_123'},
    );
    await log(
      'e3',
      'account_suspended',
      const Duration(hours: 2),
      category: 'accounts',
      role: 'admin',
      actor: 'root',
      subject: 'ravi',
      details: {'reason': 'No-show'},
    );
  });

  group('past trips query', () {
    Future<List<String>> ids(
      PastTripFilter filter, {
      DateTime? from,
      int limit = 10,
    }) async =>
        (await requests
                .watchPastTrips(filter: filter, from: from, limit: limit)
                .first)
            .trips
            .map((r) => r.id)
            .toList();

    test('lists only finished trips, latest first, by outcome', () async {
      expect(await ids(PastTripFilter.all), ['paid', 'unpaid', 'cancelled']);
      expect(await ids(PastTripFilter.completed), ['paid', 'unpaid']);
      expect(await ids(PastTripFilter.unpaid), ['unpaid']);
      expect(await ids(PastTripFilter.cancelled), ['cancelled']);
    });

    test('limits by period and reports whether older trips exist', () async {
      final from = now.subtract(const Duration(days: 30));
      expect(await ids(PastTripFilter.all, from: from), ['paid', 'unpaid']);

      final page =
          await requests
              .watchPastTrips(filter: PastTripFilter.all, limit: 2)
              .first;
      expect(page.trips.length, 2);
      expect(page.hasMore, isTrue);
      final last =
          await requests
              .watchPastTrips(filter: PastTripFilter.all, limit: 3)
              .first;
      expect(last.hasMore, isFalse);
    });

    test('a missing trip is null, not an error', () async {
      expect(await requests.watchTrip('nope').first, isNull);
    });
  });

  group('activity log query', () {
    Future<List<String>> ids({
      AuditLogFilter filter = AuditLogFilter.all,
      String? accountId,
    }) async =>
        (await admin
                .watchAuditLog(filter: filter, accountId: accountId, limit: 10)
                .first)
            .entries
            .map((e) => e.id)
            .toList();

    test('filters by category, by admin action and by account', () async {
      expect(await ids(), ['e3', 'e2', 'e1']);
      expect(await ids(filter: AuditLogFilter.payments), ['e2']);
      expect(await ids(filter: AuditLogFilter.adminActions), ['e3']);
      expect(await ids(filter: AuditLogFilter.automatic), isEmpty);
      expect(await ids(accountId: 'asha'), ['e2', 'e1']);
      expect(await ids(accountId: 'ravi'), ['e3']);
    });

    test('a trip log reads oldest first', () async {
      final entries = await admin.watchTripLog('paid').first;
      expect(entries.map((e) => e.id), ['e1', 'e2']);
    });

    test('an entry type this app version does not know stays readable', () {
      final entry = AuditLogEntry(id: 'x', type: 'new_kind_of_event', at: now);
      expect(entry.title, 'New kind of event');
      expect(
        entry.facts(formatDateTime: (d) => '$d', formatDay: (d) => '$d'),
        isEmpty,
      );
    });

    test('a manual trip shows its day, without a time', () {
      final entry = AuditLogEntry(
        id: 'x',
        type: 'manual_trip_logged',
        at: now,
        details: {'tripDate': DateTime(2026, 12, 26)},
      );
      expect(
        entry.facts(
          formatDateTime: (_) => 'date and time',
          formatDay: (_) => 'day',
        ),
        ['Trip date: day'],
      );
    });
  });

  Future<void> pumpAdmin(WidgetTester tester, ThemeData theme) async {
    tester.view.physicalSize = const Size(1000, 2600);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          requestRepositoryProvider.overrideWithValue(requests),
          adminRepositoryProvider.overrideWithValue(admin),
          authStateChangesProvider.overrideWith((ref) => Stream.value('root')),
          clockProvider.overrideWith((ref) => Stream.value(now)),
        ],
        child: MaterialApp(theme: theme, home: const AdminScreen()),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> openTab(WidgetTester tester, AdminTab tab) async {
    final finder = find.widgetWithText(Tab, tab.label);
    await tester.ensureVisible(finder);
    await tester.tap(finder);
    await tester.pumpAndSettle();
  }

  for (final (name, theme) in [
    ('light', AppTheme.light()),
    ('dark', AppTheme.dark()),
  ]) {
    testWidgets('every admin tab has readable text in $name mode', (
      tester,
    ) async {
      final semantics = tester.ensureSemantics();
      await pumpAdmin(tester, theme);
      for (final tab in AdminTab.values) {
        await openTab(tester, tab);
        expect(await lowContrastText(tester), isEmpty, reason: tab.label);
        await expectLater(
          tester,
          meetsGuideline(labeledTapTargetGuideline),
          reason: tab.label,
        );
      }
      semantics.dispose();
    });

    testWidgets('an opened trip has readable text in $name mode', (
      tester,
    ) async {
      await pumpAdmin(tester, theme);
      await openTab(tester, AdminTab.pastTrips);
      await tester.tap(find.text('Asha'));
      await tester.pumpAndSettle();
      expect(await lowContrastText(tester), isEmpty);
    });
  }

  testWidgets('the contrast check catches labels that match the header', (
    tester,
  ) async {
    final light = AppTheme.light();
    await pumpAdmin(
      tester,
      // What the tabs looked like before the theme set their colours.
      light.copyWith(
        tabBarTheme: TabBarThemeData(
          labelColor: light.colorScheme.primary,
          unselectedLabelColor: light.colorScheme.onSurfaceVariant,
        ),
      ),
    );
    final problems = (await lowContrastText(tester)).join();
    expect(problems, contains('"Overview" is 1.00:1'));
    expect(problems, contains('"Verifications" is 1.45:1'));
  });

  testWidgets('the last row clears the system navigation bar', (tester) async {
    tester.view.padding = const FakeViewPadding(bottom: 48);
    tester.view.viewPadding = const FakeViewPadding(bottom: 48);
    await pumpAdmin(tester, AppTheme.light());
    expect(tester.getRect(find.byType(TabBarView)).bottom, 2600 - 48);
    await openTab(tester, AdminTab.pastTrips);
    await tester.tap(find.text('Asha'));
    await tester.pumpAndSettle();
    expect(tester.getRect(find.byType(ListView)).bottom, 2600 - 48);
  });

  testWidgets('overview counts link to the matching tab', (tester) async {
    final semantics = tester.ensureSemantics();
    await pumpAdmin(tester, AppTheme.light());
    final pending = find.bySemanticsLabel(
      'TravAcsers awaiting verification: 1',
    );
    expect(pending, findsOneWidget);
    expect(find.bySemanticsLabel('Active trips: 1'), findsOneWidget);
    await tester.tap(pending);
    await tester.pumpAndSettle();
    expect(find.text('Approve'), findsOneWidget);
    semantics.dispose();
  });

  testWidgets('a past trip opens with payment, TravAcser, rating and log', (
    tester,
  ) async {
    await pumpAdmin(tester, AppTheme.light());
    await openTab(tester, AdminTab.pastTrips);
    expect(find.text('3 trips'), findsOneWidget);
    expect(find.text('Live User'), findsNothing);

    await tester.enterText(find.byType(TextField), 'meera');
    await tester.pumpAndSettle();
    expect(find.text('1 of 3 loaded trips match'), findsOneWidget);
    expect(find.text('Asha'), findsNothing);
    await tester.tap(find.byIcon(Icons.clear));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Asha'));
    await tester.pumpAndSettle();
    for (final text in [
      'Payment status: Paid',
      'Razorpay payment ID: pay_123',
      'Rated by the User: 4 out of 5 stars. “Kind and on time”',
    ]) {
      expect(find.text(text, findRichText: true), findsOneWidget, reason: text);
    }
    expect(find.text('Trip requested'), findsOneWidget);
    expect(find.text('Payment received'), findsOneWidget);
  });

  testWidgets('log entries are single items naming who did what', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    await pumpAdmin(tester, AppTheme.light());
    await openTab(tester, AdminTab.activity);
    expect(
      find.bySemanticsLabel(
        RegExp(
          r'^Account suspended\. By an admin\. Account: Ravi Kumar\. '
          r'Reason: No-show\. ',
        ),
      ),
      findsOneWidget,
    );
    expect(
      find.bySemanticsLabel(
        RegExp(r'^Payment received\. By Asha Rao \(User\)\. Amount: ₹249\. '),
      ),
      findsOneWidget,
    );
    semantics.dispose();
  });
}
