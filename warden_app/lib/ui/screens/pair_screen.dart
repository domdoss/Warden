import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../../providers/providers.dart';
import '../../theme.dart';

/// First-run pairing: scan the QR shown on the desktop, or type the code in
/// manually. On success the config is persisted and AppBootstrap flips to the
/// normal app.
class PairScreen extends ConsumerStatefulWidget {
  const PairScreen({super.key});

  @override
  ConsumerState<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends ConsumerState<PairScreen> {
  final MobileScannerController _controller = MobileScannerController();
  final _hostCtrl = TextEditingController();
  bool _handling = false;
  bool _showManual = false;
  String? _error;

  @override
  void dispose() {
    _controller.dispose();
    _hostCtrl.dispose();
    super.dispose();
  }

  void _pair(String host, String key) {
    final h = host.trim();
    final k = key.trim();
    if (h.isEmpty) {
      setState(() => _error = 'Enter the host shown on your computer.');
      return;
    }
    if (k.isEmpty) {
      setState(() => _error =
          'That code has no key. Scan the QR on the dashboard, or paste the full warden://pair code — Warden will not connect without a key.');
      return;
    }
    ref.read(settingsProvider.notifier).setPairing(h, k);
  }

  void _onDetect(BarcodeCapture capture) {
    if (_handling) return;
    final raw = capture.barcodes.isNotEmpty
        ? capture.barcodes.first.rawValue
        : null;
    if (raw == null || raw.isEmpty) return;
    if (!raw.startsWith('warden://pair')) return;
    _handling = true;
    try {
      final uri = Uri.parse(raw);
      final host = uri.queryParameters['host'] ?? '';
      final key = uri.queryParameters['key'] ?? '';
      _pair(host, key);
    } catch (e) {
      if (mounted) setState(() => _error = 'Could not read that code: $e');
      _handling = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: WardenColors.background,
      appBar: AppBar(title: const Text('Pair your Warden')),
      body: Column(
        children: [
          Expanded(
            child: Stack(
              fit: StackFit.expand,
              children: [
                MobileScanner(
                  controller: _controller,
                  onDetect: _onDetect,
                ),
                IgnorePointer(
                  child: Center(
                    child: Container(
                      width: 250,
                      height: 250,
                      decoration: BoxDecoration(
                        border: Border.all(
                          color: WardenColors.crimson.withValues(alpha: 0.8),
                          width: 2,
                        ),
                        borderRadius: BorderRadius.circular(24),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  _error ??
                      'On your computer, open Warden → "Pair your phone" and point the camera at the code.',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    color: _error != null ? WardenColors.red : WardenColors.textDim,
                    fontSize: 13.5,
                    height: 1.4,
                  ),
                ),
                const SizedBox(height: 8),
                TextButton.icon(
                  onPressed: () => setState(() => _showManual = !_showManual),
                  icon: Icon(
                    _showManual ? Icons.keyboard_arrow_up : Icons.edit,
                    color: WardenColors.cyan,
                    size: 18,
                  ),
                  label: Text(
                    _showManual ? 'Hide' : 'Enter code manually',
                    style: const TextStyle(color: WardenColors.cyan, fontSize: 13),
                  ),
                ),
                if (_showManual) ...[
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _hostCtrl,
                          style: const TextStyle(
                              color: WardenColors.text, fontSize: 13),
                          decoration: const InputDecoration(
                            hintText: 'warden://pair?host=… or just the host',
                            hintStyle: TextStyle(
                                color: WardenColors.textDim, fontSize: 12),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        style: FilledButton.styleFrom(
                          backgroundColor: WardenColors.crimson,
                          foregroundColor: WardenColors.background,
                        ),
                        onPressed: () {
                          final t = _hostCtrl.text.trim();
                          if (t.startsWith('warden://')) {
                            final u = Uri.tryParse(t);
                            _pair(u?.queryParameters['host'] ?? '',
                                u?.queryParameters['key'] ?? '');
                          } else {
                            _pair(t, '');
                          }
                        },
                        child: const Text('PAIR'),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
