import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/accessibility/announce.dart';
import '../../../domain/entities/enums.dart';
import '../../../domain/entities/profile.dart';
import '../../providers/core_providers.dart';

/// Rows loaded at a time in the admin history and activity log.
const int kAdminPageSize = 30;

String adminDateTime(DateTime at) => DateFormat.yMMMd().add_jm().format(at);

/// Name to show for an account id. Admins have no profile, and a deleted
/// account's name is gone by design.
String adminAccountName(
  Map<String, Profile> accounts,
  String? id, {
  UserRole? role,
}) {
  if (role == UserRole.admin) return 'Admin';
  final name = accounts[id]?.fullName.trim() ?? '';
  if (name.isNotEmpty) return name;
  return id == null ? (role?.label ?? 'Unknown') : 'Deleted account';
}

/// Section heading, exposed to screen readers as a heading.
class AdminHeading extends StatelessWidget {
  const AdminHeading(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 20, bottom: 6),
    child: Semantics(
      header: true,
      child: Text(
        text,
        style: Theme.of(
          context,
        ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700),
      ),
    ),
  );
}

/// One "Label: value" line, read as a single item by screen readers.
class AdminField extends StatelessWidget {
  const AdminField(this.label, this.value, {super.key, this.icon});
  final String label;
  final String value;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: '$label: $value',
      excludeSemantics: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (icon != null) ...[
              Icon(icon, size: 20),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: Text.rich(
                TextSpan(
                  children: [
                    TextSpan(
                      text: '$label: ',
                      style: const TextStyle(fontWeight: FontWeight.w700),
                    ),
                    TextSpan(text: value),
                  ],
                ),
                style: Theme.of(context).textTheme.bodyLarge,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Centered message for empty and error states.
class AdminMessage extends StatelessWidget {
  const AdminMessage(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(24),
      child: Text(
        text,
        textAlign: TextAlign.center,
        style: Theme.of(context).textTheme.bodyLarge,
      ),
    ),
  );
}

/// "Load more" button at the end of a paged list.
class AdminLoadMore extends StatelessWidget {
  const AdminLoadMore({
    super.key,
    required this.loading,
    required this.label,
    required this.onPressed,
  });
  final bool loading;
  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 12),
    child: OutlinedButton(
      onPressed: loading ? null : onPressed,
      child: Text(loading ? 'Loading…' : label),
    ),
  );
}

/// Opens a TravAcser's uploaded travel receipt in the browser.
Future<void> openTravelReceipt(
  BuildContext context,
  WidgetRef ref,
  String path,
) async {
  void showError() {
    const message = 'The receipt could not be opened. Please try again.';
    A11y.announce(context, message);
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(const SnackBar(content: Text(message)));
  }

  try {
    final url =
        await ref.read(firebaseStorageProvider).ref(path).getDownloadURL();
    final opened = await launchUrl(
      Uri.parse(url),
      mode: LaunchMode.externalApplication,
    );
    if (!opened && context.mounted) showError();
  } on FirebaseException {
    if (context.mounted) showError();
  }
}
