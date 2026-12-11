import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../config/app_config.dart';
import '../services/api_client.dart';
import '../services/speech_service.dart';
import '../services/tailscale_service.dart';
import '../services/tts_service.dart';

export 'reminders_provider.dart';

/// User-configurable settings persisted across launches.
class AppSettings {
  final String serverUrl; // custom server override; '' = auto
  final String authKey; // tailscale key override; '' = baked
  final String handle; // BBS handle (profile)
  final double ttsSpeed; // Kokoro speech rate, 1.0 = normal
  final String pairHost; // server tailnet host from QR pairing; '' = not paired
  final bool speakReplies; // read chat replies out loud (off by default)

  const AppSettings({
    this.serverUrl = '',
    this.authKey = '',
    this.handle = '',
    this.ttsSpeed = 1.5,
    this.pairHost = '',
    this.speakReplies = false,
  });

  AppSettings copyWith({
    String? serverUrl,
    String? authKey,
    String? handle,
    double? ttsSpeed,
    String? pairHost,
    bool? speakReplies,
  }) =>
      AppSettings(
        serverUrl: serverUrl ?? this.serverUrl,
        authKey: authKey ?? this.authKey,
        handle: handle ?? this.handle,
        ttsSpeed: ttsSpeed ?? this.ttsSpeed,
        pairHost: pairHost ?? this.pairHost,
        speakReplies: speakReplies ?? this.speakReplies,
      );
}

class SettingsNotifier extends AsyncNotifier<AppSettings> {
  static const _kServerUrl = 'server_url';
  static const _kHandle = 'handle';
  static const _kAuthKey = 'ts_authkey';
  static const _kTtsSpeed = 'tts_speed';
  static const _kPairHost = 'pair_host';
  static const _kSpeakReplies = 'speak_replies';

  @override
  Future<AppSettings> build() async {
    final prefs = await SharedPreferences.getInstance();
    final sec = const FlutterSecureStorage();
    String authKey = '';
    String pairHost = '';
    try {
      authKey = await sec.read(key: _kAuthKey) ?? '';
      pairHost = await sec.read(key: _kPairHost) ?? '';
    } catch (_) {}
    return AppSettings(
      serverUrl: prefs.getString(_kServerUrl) ?? '',
      authKey: authKey,
      handle: prefs.getString(_kHandle) ?? '',
      ttsSpeed: prefs.getDouble(_kTtsSpeed) ?? 1.5,
      pairHost: pairHost,
      speakReplies: prefs.getBool(_kSpeakReplies) ?? false,
    );
  }

  Future<void> setServerUrl(String v) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kServerUrl, v.trim());
    state = AsyncData(state.valueOrNull!.copyWith(serverUrl: v.trim()));
  }

  Future<void> setAuthKey(String v) async {
    const sec = FlutterSecureStorage();
    try {
      if (v.trim().isEmpty) {
        await sec.delete(key: _kAuthKey);
      } else {
        await sec.write(key: _kAuthKey, value: v.trim());
      }
    } catch (_) {}
    state = AsyncData(state.valueOrNull!.copyWith(authKey: v.trim()));
    // Reconfigure the tunnel so a new key takes effect on retry.
    TailscaleService.instance.configure(authKey: v.trim());
  }

  Future<void> setHandle(String v) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kHandle, v.trim());
    state = AsyncData(state.valueOrNull!.copyWith(handle: v.trim()));
  }

  Future<void> setTtsSpeed(double v) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(_kTtsSpeed, v);
    state = AsyncData(state.valueOrNull!.copyWith(ttsSpeed: v));
  }

  /// Read chat replies out loud. Off by default; the chat header toggles it.
  Future<void> setSpeakReplies(bool v) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kSpeakReplies, v);
    state = AsyncData(state.valueOrNull!.copyWith(speakReplies: v));
  }

  /// Store the QR-pairing result and (re)connect the embedded node to the
  /// scanned host + auth key.
  Future<void> setPairing(String host, String key) async {
    const sec = FlutterSecureStorage();
    try {
      await sec.write(key: _kPairHost, value: host.trim());
      await sec.write(key: _kAuthKey, value: key.trim());
    } catch (_) {}
    final cur = state.valueOrNull;
    state = AsyncData((cur ?? const AppSettings()).copyWith(
      pairHost: host.trim(),
      authKey: key.trim(),
    ));
    TailscaleService.instance.configure(authKey: key.trim(), host: host.trim());
    unawaited(TailscaleService.instance.start());
  }

  /// Disconnect the tunnel and clear the stored pairing so the app returns to
  /// the QR pairing screen to re-scan a new code.
  Future<void> clearPairing() async {
    const sec = FlutterSecureStorage();
    try {
      await sec.delete(key: _kPairHost);
      await sec.delete(key: _kAuthKey);
    } catch (_) {}
    final cur = state.valueOrNull;
    state = AsyncData((cur ?? const AppSettings()).copyWith(
      pairHost: '',
      authKey: '',
    ));
    unawaited(TailscaleService.instance.stop());
  }
}

final settingsProvider =
    AsyncNotifierProvider<SettingsNotifier, AppSettings>(SettingsNotifier.new);

final tailscaleStateProvider =
    StreamProvider<TailscaleState>((ref) => TailscaleService.instance.stateStream);

/// The base URL the app talks to. No secure pairing key → no target (the UI
/// stays on PairScreen). With a key: the encrypted embedded tunnel wins,
/// otherwise the custom URL, otherwise HTTPS over the tailnet.
final baseUrlProvider = Provider<String>((ref) {
  final s = ref.watch(settingsProvider).valueOrNull;
  if (s == null || s.authKey.isEmpty) return '';
  final st =
      ref.watch(tailscaleStateProvider).valueOrNull ?? TailscaleState.stopped;
  if (st == TailscaleState.connected) return AppConfig.embeddedServerUrl;
  if (s.serverUrl.isNotEmpty) return s.serverUrl;
  if (s.pairHost.isNotEmpty) return 'https://${s.pairHost}';
  return '';
});

final apiProvider = Provider<ApiClient>((ref) => ApiClient(ref.watch(baseUrlProvider)));

final speechProvider = Provider<SpeechService>((ref) => SpeechService());
final ttsProvider = Provider<TtsService>((ref) => TtsService());

/// True while the home-screen voice conversation is running. Replies are
/// always spoken then, whether or not the chat "speak replies" toggle is on.
final voiceConversationProvider = StateProvider<bool>((ref) => false);
