import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/foundation.dart';

import '../../firebase_options.dart';

/// Initializes Firebase. Call once during startup before `runApp`. Throws if
/// `firebase_options.dart` is still the placeholder (i.e. `flutterfire
/// configure` hasn't been run) — main() catches that and shows a clear screen.
class FirebaseBootstrap {
  const FirebaseBootstrap._();

  /// Set with `--dart-define=FIREBASE_EMULATOR_HOST=<host>` to run against the
  /// local Firebase emulators. Ignored in release builds.
  static const _emulatorHost = String.fromEnvironment('FIREBASE_EMULATOR_HOST');

  static Future<void> initialize() async {
    await Firebase.initializeApp(
      options: DefaultFirebaseOptions.currentPlatform,
    );
    if (!kReleaseMode && _emulatorHost.isNotEmpty) await _useEmulators();
  }

  /// Ports mirror `firebase/firebase.json`. Host mapping is off because the
  /// phone reaches 127.0.0.1 through `adb reverse`, not the Android emulator's
  /// 10.0.2.2 alias.
  static Future<void> _useEmulators() async {
    await FirebaseAuth.instance.useAuthEmulator(
      _emulatorHost,
      9099,
      automaticHostMapping: false,
    );
    FirebaseFirestore.instance.useFirestoreEmulator(
      _emulatorHost,
      8080,
      automaticHostMapping: false,
    );
    FirebaseFunctions.instanceFor(
      region: 'asia-south2',
    ).useFunctionsEmulator(_emulatorHost, 5001, automaticHostMapping: false);
    await FirebaseStorage.instance.useStorageEmulator(
      _emulatorHost,
      9199,
      automaticHostMapping: false,
    );
  }
}
