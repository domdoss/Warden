import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'providers/providers.dart';
import 'services/notification_service.dart';
import 'services/tailscale_service.dart';
import 'theme.dart';
import 'ui/home_shell.dart';
import 'ui/screens/agenda_screen.dart';
import 'ui/screens/pair_screen.dart';

final GlobalKey<NavigatorState> navigatorKey = GlobalKey<NavigatorState>();

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const ProviderScope(child: WardenApp()));
}

class WardenApp extends StatelessWidget {
  const WardenApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Warden',
      navigatorKey: navigatorKey,
      debugShowCheckedModeBanner: false,
      theme: wardenTheme(),
      home: const AppBootstrap(),
    );
  }
}

/// Loads settings, configures the embedded Tailscale node, and starts it once.
class AppBootstrap extends ConsumerWidget {
  const AppBootstrap({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.listen(settingsProvider, (prev, next) {
      if (next.hasValue && !_tailscaleStarted) {
        final s = next.value!;
        // Only bring up the tunnel when a secure pairing key is present.
        if (s.authKey.isNotEmpty) {
          _tailscaleStarted = true;
          TailscaleService.instance.configure(authKey: s.authKey, host: s.pairHost);
          unawaited(TailscaleService.instance.start());
        }
      }
    });
    if (!_voiceWarmStarted) {
      _voiceWarmStarted = true;
      // Warm the on-device Kokoro voice at launch so the first answer isn't
      // delayed by the one-time model extraction / load.
      unawaited(ref.read(ttsProvider).initialize());
    }
    if (!_notifsStarted) {
      _notifsStarted = true;
      unawaited(NotificationService.instance.init(
        onTap: () {
          navigatorKey.currentState?.push(
            MaterialPageRoute(
                builder: (_) => const AgendaScreen(initialIndex: 3)),
          );
        },
      ));
    }
    // Require a paired host AND a secure pairing key before entering the app.
    // No key = no connection — never an open, unkeyed channel to Warden.
    final s = ref.watch(settingsProvider).valueOrNull;
    if (s == null || s.pairHost.isEmpty || s.authKey.isEmpty) {
      return const PairScreen();
    }
    return const HomeShell();
  }
}

bool _tailscaleStarted = false;
bool _voiceWarmStarted = false;
bool _notifsStarted = false;
