import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../models/models.dart';
import '../../theme.dart';

/// A living, force-directed view of the mesh: you at the center, peers
/// orbiting, faint chords hinting at the peer-to-peer fabric. Online nodes
/// glow green; offline nodes dim out.
class NetworkGraph extends StatefulWidget {
  final List<Friend> friends;
  final String selfName;
  final void Function(Friend friend)? onTapNode;
  const NetworkGraph({
    super.key,
    required this.friends,
    this.selfName = 'you',
    this.onTapNode,
  });

  @override
  State<NetworkGraph> createState() => _NetworkGraphState();
}

class _NetworkGraphState extends State<NetworkGraph>
    with SingleTickerProviderStateMixin {
  List<Offset> _positions = const [];
  late final AnimationController _pulse = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 3),
  )..repeat();

  @override
  void initState() {
    super.initState();
    _layout();
  }

  @override
  void didUpdateWidget(covariant NetworkGraph old) {
    super.didUpdateWidget(old);
    _layout();
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  void _layout() {
    final n = widget.friends.length;
    if (n == 0) {
      _positions = const [];
      return;
    }
    final rng = math.Random(42);
    final pos = List<Offset>.generate(n, (i) {
      final angle = 2 * math.pi * i / n + rng.nextDouble() * 0.6;
      final r = 0.32 + rng.nextDouble() * 0.10;
      return Offset(0.5 + math.cos(angle) * r, 0.5 + math.sin(angle) * r);
    });

    // Force-directed settle: mutual repulsion + spring back toward a ring.
    for (var iter = 0; iter < 260; iter++) {
      for (var i = 0; i < n; i++) {
        double fx = 0, fy = 0;
        for (var j = 0; j < n; j++) {
          if (i == j) continue;
          final dx = pos[i].dx - pos[j].dx;
          final dy = pos[i].dy - pos[j].dy;
          final d2 = dx * dx + dy * dy + 0.02;
          final d = math.sqrt(d2);
          final rep = 0.0011 / d2;
          fx += (dx / d) * rep;
          fy += (dy / d) * rep;
        }
        final cx = pos[i].dx - 0.5;
        final cy = pos[i].dy - 0.5;
        final cd = math.sqrt(cx * cx + cy * cy) + 0.0001;
        final pull = (cd - 0.38) * 0.07;
        fx -= (cx / cd) * pull;
        fy -= (cy / cd) * pull;
        pos[i] = Offset(
          (pos[i].dx + fx).clamp(0.05, 0.95),
          (pos[i].dy + fy).clamp(0.05, 0.95),
        );
      }
    }
    _positions = pos;
  }

  void _handleTap(TapDownDetails d) {
    if (widget.onTapNode == null) return;
    final size = context.size;
    if (size == null) return;
    final w = size.width, h = size.height;
    double best = double.infinity;
    var bestIdx = -1;
    for (var i = 0; i < widget.friends.length; i++) {
      final p = Offset(w * _positions[i].dx, h * _positions[i].dy);
      final dist = (d.localPosition - p).distance;
      if (dist < best) {
        best = dist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && best < 44) {
      widget.onTapNode!(widget.friends[bestIdx]);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _pulse,
      builder: (context, _) => GestureDetector(
        onTapDown: _handleTap,
        child: CustomPaint(
          size: Size.infinite,
          painter: _GraphPainter(
            friends: widget.friends,
            positions: _positions,
            selfName: widget.selfName,
            t: _pulse.value,
          ),
        ),
      ),
    );
  }
}

class _GraphPainter extends CustomPainter {
  final List<Friend> friends;
  final List<Offset> positions;
  final String selfName;
  final double t;

  _GraphPainter({
    required this.friends,
    required this.positions,
    required this.selfName,
    required this.t,
  });

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width, h = size.height;
    final self = Offset(w * 0.5, h * 0.5);
    final pts = <Offset>[
      for (var i = 0; i < friends.length; i++)
        Offset(w * positions[i].dx, h * positions[i].dy),
    ];

    // Edges: self → peers, plus faint chords between peers (the mesh fabric).
    final edgePaint = Paint()
      ..color = WardenColors.cyan.withValues(alpha: 0.14)
      ..strokeWidth = 1.1;
    final meshPaint = Paint()
      ..color = WardenColors.border.withValues(alpha: 0.55)
      ..strokeWidth = 0.6;
    for (final p in pts) {
      canvas.drawLine(self, p, edgePaint);
    }
    for (var i = 0; i < pts.length; i++) {
      for (var j = i + 1; j < pts.length; j++) {
        if ((pts[i] - pts[j]).distance < w * 0.40) {
          canvas.drawLine(pts[i], pts[j], meshPaint);
        }
      }
    }

    final pulse = 0.5 + 0.5 * math.sin(t * 2 * math.pi);

    for (var i = 0; i < friends.length; i++) {
      final f = friends[i];
      final cap = f.capabilities.length + f.specialists.length;
      final r = 5.0 + math.min(cap, 6) * 1.1;
      _node(
        canvas,
        pts[i],
        r,
        f.online ? WardenColors.green : const Color(0xFF3A2A30),
        f.online ? 0.30 + 0.35 * pulse : 0.0,
        f.hostname,
        isSelf: false,
      );
    }

    _node(
      canvas,
      self,
      11.0,
      WardenColors.crimson,
      0.45 + 0.45 * pulse,
      selfName,
      isSelf: true,
    );
  }

  void _node(Canvas canvas, Offset p, double r, Color color, double glow,
      String label,
      {required bool isSelf}) {
    if (glow > 0.01) {
      canvas.drawCircle(
        p,
        r + 6 + 4 * glow,
        Paint()
          ..color = color.withValues(alpha: 0.10 * glow)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 8),
      );
    }
    canvas.drawCircle(p, r, Paint()..color = color);
    canvas.drawCircle(
      p,
      r,
      Paint()
        ..color = Colors.white.withValues(alpha: 0.18)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1,
    );
    if (label.isNotEmpty) {
      final tp = TextPainter(
        text: TextSpan(
          text: label,
          style: TextStyle(
            color: isSelf ? WardenColors.crimson : WardenColors.textDim,
            fontSize: 8.5,
            fontFamily: 'monospace',
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(p.dx - tp.width / 2, p.dy + r + 4));
    }
  }

  @override
  bool shouldRepaint(covariant _GraphPainter old) =>
      old.t != t || old.friends != friends || old.positions != positions;
}
