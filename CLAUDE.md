# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**`AGENTS.md` is the full project guide** (architecture, data model, function list, milestone history,
toolchain, command cookbook). Read it before non-trivial work. This file gives a short summary and the
points that are easiest to get wrong.

## What this is
TravAcs is an accessibility-first Flutter app (Android) that pairs visually-impaired **Users** with
verified **TravAcsers** for paid, in-person travel assistance. The backend is Firebase (project
`travacs-dev`): Phone-OTP Auth, Firestore, Cloud Functions (TypeScript, Node 22), Storage, Hosting
(public legal/agreement pages in `firebase/public/`), FCM, Crashlytics, and live Razorpay payments.

Naming: the UI says "User"/"TravAcser", but wire values and code identifiers use
`requester`/`volunteer` (`UserRole` in `app/lib/domain/entities/enums.dart`).

## Commands
Paths in `AGENTS.md` (`C:\Users\sauprasad\...`, PowerShell) come from another machine. This checkout
is at `C:\Users\sauprad\automate\travacs`, so check local JDK/Android SDK paths before you use them.

```bash
# Flutter (run in app/). app/lib/firebase_options.dart is gitignored: regenerate it with
# `flutterfire configure --project=travacs-dev`, or the app won't compile.
flutter pub get
flutter analyze                       # must be clean
flutter test                          # all offline tests
flutter test test/domain_test.dart    # one file
flutter test --plain-name "substring" # tests whose name matches

# Backend tests (run in firebase/). Need Java. On JDK 17, pin firebase-tools@13; CI uses JDK 21 + firebase-tools@15.
npx -y firebase-tools@13 emulators:exec --only firestore --project demo-travacs "npm --prefix rules-tests test"
npx -y firebase-tools@13 emulators:exec --only firestore,storage --project demo-travacs "npm --prefix rules-tests run test:storage"
npx -y firebase-tools@13 emulators:exec --only firestore --project demo-travacs "npm --prefix functions test"
# One functions test: append  -- --grep "name"  inside the quoted npm command (mocha + ts-node)

npm --prefix functions run build      # tsc; also the deploy predeploy hook
```
Always use `--project demo-travacs` for emulator runs, so tests never touch real data.

## Deployment caution
- **CI auto-deploys to production** (`travacs-dev`). A push to `master` that passes both test jobs
  deploys functions, Firestore rules and indexes, Storage rules, and Hosting
  (`.github/workflows/ci.yml`). Pushing to `master` is therefore a production release.
- There is no `.firebaserc`, so every manual `firebase` command needs `--project travacs-dev`. Treat it
  as production.
- Razorpay keys live only in Firebase Secret Manager (`RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`).
- Never commit gitignored config: `firebase_options.dart`, `google-services.json`,
  `key.properties`, keystores, or the root helper `*.js` scripts.

## Architecture (big picture)
- **Flutter layering:** `presentation → domain ← data`.
  - `domain/` is pure Dart: entities plus repository *interfaces*.
  - `data/repositories/` holds the Firebase implementations.
  - `presentation/` uses Riverpod 3. Providers expose streams and futures. `*_controller.dart`
    Notifiers run actions.
  - Repositories return `FutureResult<T>` (fpdart `Either<Failure, T>`). Controllers fold on it and
    never catch Firebase exceptions directly.
  - Tests override `firebaseAuthProvider`/`firestoreProvider`/`functionsProvider` to run offline.
- **Routing:** go_router redirect gate in `app/lib/core/router/app_router.dart`. It goes signed-out →
  phone auth, admin claim → `/admin`, no profile → `/complete-profile`, otherwise → `/home` (the
  role-based shell).
- **Server-authoritative state machine:** clients only create requests and edit their own profile
  fields. Every trip transition goes through an `onCall` Cloud Function in
  `firebase/functions/src/index.ts`, using the Admin SDK and often a transaction. Transitions are
  accept → start → complete → expense review → pay → rate, plus reschedule, cancel, verify and ban.
  `firebase/firestore.rules` blocks client writes to `assignments`, roles, verification, ratings and
  amounts. Changing a transition usually touches the function, rules, functions tests, rules tests
  and the Dart repository together.
- **Regions:** callables run in `asia-south2`. Scheduled functions run in `asia-south1`, because
  Cloud Scheduler is not available in south2. The client sets the region in `functionsProvider`.
- **Trip start:** the start code is deterministic and offline (`app/lib/core/util/trip_otp.dart`),
  computed on both clients. The TravAcser enters it, and `startTrip` records `startedAt`. Billing
  anchors to `startedAt`, using the helpers in `Request` (`billedHours`, `computeEstimate`).
- **Data shape:** each TravAcser's per-trip state lives in `requests/{id}/assignments/{volunteerId}`.
  A TravAcser lists their trips through a collection-group query. Its rule gates on
  `resource.data.volunteerId`, not on the path id, which is null during list queries.

## Golden rules (do not regress)
1. **No raw errors in UI.** Map everything through the `Failure` taxonomy in
   `app/lib/core/error/` (`mapFirebaseError`, `failureMessage`). Debug detail goes only to
   Crashlytics via `error_reporter.dart`. `main.dart` installs global error boundaries.
2. **Accessibility is first-class:**
   - semantic labels on every control; icon-only buttons need `Icon(semanticLabel:)`, because a
     tooltip alone isn't announced
   - status changes announced with `A11y.announce`
   - status is never shown by colour alone
   - `MergeSemantics` on cards
   - touch targets ≥48dp
   - text scale clamped to [1.0, 1.8] in `app.dart`

   `test/accessibility_test.dart` enforces guidelines.
3. **Privileged writes are server-only** (see above).
4. **Quality gates before committing:** `flutter analyze` must be clean and `flutter test` green.
   Backend changes also need the emulator suites.
5. **Milestone workflow:** work on `master` and checkpoint each milestone as a branch `master_m<n>`
   pushed to origin. Commit messages end with a `Co-Authored-By: Claude ...` trailer.

## Known intentional gaps
These are documented in `AGENTS.md` → *Known gaps*; don't "fix" them unasked:
- the offline start-code has no presence guarantee
- the one-trip-per-day check has a theoretical race
- the lifecycle for partially-filled multi-TravAcser requests is incomplete
