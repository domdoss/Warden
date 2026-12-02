import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:camera/camera.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

import '../../providers/providers.dart';
import '../../theme.dart';

/// A video call with Warden, ChatGPT-style: the call auto-engages — it's always
/// listening, and when you ask ("what type of dog is that?") it looks at the
/// current frame and answers out loud. Two controls: flip camera, hang up.
/// Nothing is saved.
class VideoCallScreen extends ConsumerStatefulWidget {
  const VideoCallScreen({super.key});

  @override
  ConsumerState<VideoCallScreen> createState() => _VideoCallScreenState();
}

class _VideoCallScreenState extends ConsumerState<VideoCallScreen> {
  List<CameraDescription> _cameras = const [];
  int _camIndex = 0;
  CameraController? _cam;
  bool _initialized = false;
  bool _thinking = false;
  bool _inCall = true;
  String _status = 'starting camera…';
  Completer<void>? _speechDone;

  @override
  void initState() {
    super.initState();
    _init();
  }

  Future<void> _init() async {
    try {
      final cams = await availableCameras();
      if (cams.isEmpty) {
        setState(() => _status = 'no camera on this device');
        return;
      }
      final back = cams.indexWhere((c) => c.lensDirection == CameraLensDirection.back);
      _camIndex = back >= 0 ? back : 0;
      _cameras = cams;
      await _startCam(cams[_camIndex]);
      if (!mounted) return;
      setState(() => _initialized = true);
      // Auto-engage: start the listen → look → speak → listen loop.
      ref.read(ttsProvider).onSpeechComplete = () {
        if (_speechDone != null && !_speechDone!.isCompleted) {
          _speechDone!.complete();
        }
      };
      // Keep the screen awake for the whole call.
      await WakelockPlus.enable();
      unawaited(_loop());
    } catch (e) {
      if (mounted) setState(() => _status = 'camera error: $e');
    }
  }

  Future<void> _startCam(CameraDescription desc) async {
    await _cam?.dispose();
    final cam = CameraController(desc, ResolutionPreset.high, enableAudio: false);
    await cam.initialize();
    if (!mounted) {
      await cam.dispose();
      return;
    }
    setState(() => _cam = cam);
  }

  Future<void> _flip() async {
    if (_cameras.length < 2) return;
    _camIndex = (_camIndex + 1) % _cameras.length;
    try {
      await _startCam(_cameras[_camIndex]);
    } catch (_) {}
  }

  Future<String?> _grabFrame() async {
    final cam = _cam;
    if (cam == null) return null;
    try {
      final shot = await cam.takePicture();
      final bytes = await shot.readAsBytes();
      try {
        File(shot.path).deleteSync(); // never keep frames on-device
      } catch (_) {}
      return base64Encode(bytes);
    } catch (_) {
      return null;
    }
  }

  /// Look at the current frame and answer the question, spoken only.
  Future<void> _look(String question) async {
    if (_thinking) return;
    setState(() => _thinking = true);
    final b64 = await _grabFrame();
    if (b64 == null) {
      if (mounted) setState(() => _thinking = false);
      return;
    }
    try {
      final desc = await ref.read(apiProvider).visionDescribe(b64, question: question);
      if (mounted) setState(() => _thinking = false);
      if (desc.isNotEmpty) {
        await ref.read(ttsProvider).speak(
              desc,
              speed: ref.read(settingsProvider).valueOrNull?.ttsSpeed ?? 1.5,
            );
      }
    } catch (_) {
      if (mounted) setState(() => _thinking = false);
    }
  }

  Future<void> _loop() async {
    while (_inCall && mounted) {
      final text = await ref.read(speechProvider).listen();
      if (!_inCall || !mounted) return;
      if (text != null && text.trim().isNotEmpty) {
        _speechDone = Completer<void>();
        await _look(text.trim());
        await _speechDone!.future.timeout(
          const Duration(seconds: 30),
          onTimeout: () {},
        );
        _speechDone = null;
      } else {
        await Future<void>.delayed(const Duration(milliseconds: 700));
      }
    }
  }

  Future<void> _hangUp() async {
    _inCall = false;
    await ref.read(speechProvider).stop();
    await ref.read(ttsProvider).stop();
    await WakelockPlus.disable();
    await _cam?.dispose();
    if (mounted) Navigator.of(context).pop();
  }

  @override
  void dispose() {
    _inCall = false;
    unawaited(WakelockPlus.disable());
    _cam?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        fit: StackFit.expand,
        children: [
          if (_initialized && _cam != null)
            CameraPreview(_cam!)
          else
            Center(
              child: Text(_status,
                  style: const TextStyle(color: WardenColors.textDim, fontSize: 14)),
            ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    _control(Icons.cameraswitch, WardenColors.textDim, _flip),
                    const SizedBox(width: 48),
                    _control(Icons.call_end, WardenColors.red, _hangUp),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _control(IconData icon, Color color, VoidCallback onTap) {
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        child: Icon(icon, color: Colors.white, size: 26),
      ),
    );
  }
}
