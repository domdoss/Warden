import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:path_provider/path_provider.dart';
import 'package:sherpa_onnx/sherpa_onnx.dart';

import '../config/app_config.dart';
import '../ui/voice_level.dart';

/// bm_george — British male (the "gb george" voice).
const int _voiceSid = 24;

/// Runs in a background isolate: owns the OfflineTts engine and does the
/// (slow) model extraction + inference off the UI thread, so the app never
/// freezes. Replies are sent back over `mainSendPort`.
void _ttsIsolateMain(SendPort mainSendPort) {
  // Each isolate has its own sherpa-onnx FFI binding state — it must be
  // initialized here or OfflineTts(config) throws "initialize sherpa-onnx first".
  initBindings();
  final port = ReceivePort();
  mainSendPort.send(port.sendPort);

  OfflineTts? tts;

  void reply(List<Object?> msg) => mainSendPort.send(msg);

  port.listen((msg) {
    if (msg is! List) return;
    final cmd = msg[0] as String;
    try {
      if (cmd == 'init') {
        final dirPath = msg[1] as String;
        final bytes = msg[2] as Uint8List;
        final dir = Directory(dirPath);
        if (!dir.existsSync() ||
            !File('$dirPath/model.int8.onnx').existsSync()) {
          dir.createSync(recursive: true);
          final tarBytes = BZip2Decoder().decodeBytes(bytes);
          final archive = TarDecoder().decodeBytes(tarBytes);
          for (final f in archive) {
            if (f.isFile) {
              // Strip the tar's top-level folder (kokoro-int8-multi-lang-v1_0/)
              // so files land directly in $dirPath, where the engine looks.
              final name = f.name;
              final rel =
                  name.contains('/') ? name.substring(name.indexOf('/') + 1) : name;
              final p = '$dirPath/$rel';
              File(p).parent.createSync(recursive: true);
              File(p).writeAsBytesSync(f.content as List<int>);
            }
          }
        }
        tts = OfflineTts(OfflineTtsConfig(
          model: OfflineTtsModelConfig(
            kokoro: OfflineTtsKokoroModelConfig(
              model: '$dirPath/model.int8.onnx',
              voices: '$dirPath/voices.bin',
              tokens: '$dirPath/tokens.txt',
              dataDir: '$dirPath/espeak-ng-data',
              lexicon:
                  '$dirPath/lexicon-us-en.txt,$dirPath/lexicon-gb-en.txt',
              dictDir: '$dirPath/dict',
            ),
            numThreads: 4,
            debug: false,
            provider: 'cpu',
          ),
          maxNumSentences: 2,
        ));
        reply(['ready']);
      } else if (cmd == 'speak') {
        final text = msg[1] as String;
        final speed = msg[2] as double;
        final audio = tts!.generate(text: text, sid: _voiceSid, speed: speed);
        reply(['audio', audio.samples, audio.sampleRate]);
      }
    } catch (e) {
      reply(['error', '$e']);
    }
  });
}

/// On-device Kokoro TTS (sherpa-onnx), British male George, fully offline after
/// first launch. Heavy work runs in a background isolate.
class TtsService {
  final AudioPlayer _player = AudioPlayer();
  SendPort? _isolate;
  ReceivePort? _receive;
  Completer<void>? _initCompleter;
  Timer? _levelTimer;

  /// Flips true once the model is extracted + loaded and the isolate is ready.
  /// Drives the "warming up voice…" indicator.
  final ValueNotifier<bool> ready = ValueNotifier(false);

  /// Set when init fails, so the UI can show "voice offline" instead of a
  /// forever-spinner.
  final ValueNotifier<String?> lastError = ValueNotifier<String?>(null);

  void Function()? onSpeechComplete;

  Future<void> initialize() async {
    if (ready.value) return;
    if (_initCompleter != null) return _initCompleter!.future;
    final c = Completer<void>();
    _initCompleter = c;
    try {
      final docs = await getApplicationDocumentsDirectory();
      final dir = '${docs.path}/kokoro';
      final data =
          await rootBundle.load('assets/kokoro/kokoro-int8-multi-lang-v1_0.tar.bz2');
      final bytes =
          data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes);

      _receive = ReceivePort();
      _player.onPlayerComplete.listen((_) {
        _stopSimulatedLevel();
        voiceLevel.value = 0;
        onSpeechComplete?.call();
      });

      _receive!.listen((msg) {
        if (msg is SendPort) {
          // Isolate handshake arrives first; then we kick off init.
          _isolate = msg;
          _isolate!.send(['init', dir, bytes]);
        } else {
          _onIsolateMsg(msg);
        }
      });

      await Isolate.spawn(_ttsIsolateMain, _receive!.sendPort);
      // Wait for the isolate to finish extraction + model load and send 'ready'.
      // Timeout is a safety net so a silently-hung isolate can't block forever.
      await c.future.timeout(const Duration(seconds: 120), onTimeout: () {
        if (!c.isCompleted) c.complete();
        _report('init timed out (isolate never became ready)');
      });
    } catch (e) {
      ready.value = false;
      lastError.value = 'init failed: $e';
      if (!c.isCompleted) c.complete();
      _report('init failed: $e');
    } finally {
      _initCompleter = null;
    }
  }

  void _onIsolateMsg(dynamic msg) {
    if (msg is! List) return;
    final cmd = msg[0] as String;
    if (cmd == 'ready') {
      ready.value = true;
      lastError.value = null;
      if (_initCompleter != null && !_initCompleter!.isCompleted) {
        _initCompleter!.complete();
      }
    } else if (cmd == 'audio') {
      final samples = msg[1] as Float32List;
      final sampleRate = msg[2] as int;
      _send({
        'info': 'audio',
        'samples': samples.length,
        'seconds': (samples.length / sampleRate).toStringAsFixed(2),
      });
      _play(_toWav(samples, sampleRate));
    } else if (cmd == 'error') {
      _stopSimulatedLevel();
      voiceLevel.value = 0;
      ready.value = false;
      lastError.value = '${msg[1]}';
      if (_initCompleter != null && !_initCompleter!.isCompleted) {
        _initCompleter!.complete();
      }
      _report('${msg[1]}');
    }
  }

  Future<void> _report(String err) => _send({'error': err});

  Future<void> _send(Map<String, dynamic> data) async {
    try {
      final client = HttpClient();
      final req = await client
          .postUrl(Uri.parse('${AppConfig.embeddedServerUrl}/api/debug-log'));
      req.headers.contentType = ContentType.json;
      req.write(jsonEncode({'tag': 'kokoro_tts', 'data': data}));
      await req.close();
      client.close();
    } catch (_) {}
  }

  Future<void> speak(String text, {String? reportUrl, double speed = 1.5}) async {
    if (text.trim().isEmpty) return;
    await initialize();
    if (!ready.value || _isolate == null) return;
    final cleaned = _clean(text);
    if (cleaned.isEmpty) return;

    _startSimulatedLevel(cleaned);
    _isolate!.send(['speak', cleaned, speed]);
  }

  Future<void> _play(Uint8List wav) async {
    try {
      // Write to a file and play via DeviceFileSource: in-memory BytesSource
      // playback drops the first buffer on Android (the "starts mid-sentence"
      // symptom). A seekable file avoids that entirely.
      final docs = await getApplicationDocumentsDirectory();
      final file = File('${docs.path}/tts_cache/last.wav');
      await file.parent.create(recursive: true);
      await file.writeAsBytes(wav, flush: true);
      await _player.stop();
      await _player.play(DeviceFileSource(file.path, mimeType: 'audio/wav'));
    } catch (e) {
      _stopSimulatedLevel();
      voiceLevel.value = 0;
      _report('play failed: $e');
    }
  }

  Future<void> stop() async {
    _stopSimulatedLevel();
    voiceLevel.value = 0;
    await _player.stop();
  }

  String _clean(String t) {
    return t
        .replaceAll(RegExp(r'\[\s*DONE\s*\]', caseSensitive: false), '')
        .replaceAll(RegExp(r'```[^`]*```', dotAll: true), ' ')
        .replaceAll(RegExp(r'`([^`]*)`'), r'$1')
        .replaceAll(RegExp(r'\*\*([^*]+)\*\*'), r'$1')
        .replaceAll(RegExp(r'\*([^*]+)\*'), r'$1')
        .replaceAll(RegExp(r'#{1,6}\s*'), '')
        .replaceAll(RegExp(r'\$\s*(\d[\d,.]*)'), r'$1 dollars')
        .replaceAll(RegExp(r'\$'), 'dollars')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
  }

  /// Float32 mono → 16-bit PCM WAV (audioplayers needs a real container).
  Uint8List _toWav(Float32List samples, int sampleRate) {
    final pcm = Int16List(samples.length);
    for (int i = 0; i < samples.length; i++) {
      final v = (samples[i] * 32767.0).clamp(-32768.0, 32767.0).toDouble();
      pcm[i] = v.toInt();
    }
    final b = ByteData(44 + pcm.length * 2);
    void ascii(int off, String s) {
      for (int i = 0; i < s.length; i++) {
        b.setUint8(off + i, s.codeUnitAt(i));
      }
    }

    ascii(0, 'RIFF');
    b.setUint32(4, 36 + pcm.length * 2, Endian.little);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    b.setUint32(16, 16, Endian.little);
    b.setUint16(20, 1, Endian.little);
    b.setUint16(22, 1, Endian.little);
    b.setUint32(24, sampleRate, Endian.little);
    b.setUint32(28, sampleRate * 2, Endian.little);
    b.setUint16(32, 2, Endian.little);
    b.setUint16(34, 16, Endian.little);
    ascii(36, 'data');
    b.setUint32(40, pcm.length * 2, Endian.little);
    for (int i = 0; i < pcm.length; i++) {
      b.setInt16(44 + i * 2, pcm[i], Endian.little);
    }
    return b.buffer.asUint8List();
  }

  void _startSimulatedLevel(String text) {
    _stopSimulatedLevel();
    final estimatedMs =
        ((text.length / 5) * (60000 / 150)).toInt().clamp(500, 30000);
    final steps = (estimatedMs / 50).toInt().clamp(10, 600);
    int step = 0;
    _levelTimer = Timer.periodic(const Duration(milliseconds: 50), (timer) {
      if (step >= steps) {
        timer.cancel();
        voiceLevel.value = 0;
        return;
      }
      final phase = step / steps;
      final level = (phase < 0.5) ? phase * 2.0 : (1.0 - phase) * 2.0;
      voiceLevel.value = level.clamp(0.0, 1.0);
      step++;
    });
  }

  void _stopSimulatedLevel() {
    _levelTimer?.cancel();
    _levelTimer = null;
  }
}
