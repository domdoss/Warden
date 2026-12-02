import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../models/models.dart';
import '../../providers/feed_provider.dart';
import '../../providers/providers.dart';
import '../../theme.dart';
import '../widgets/network_graph.dart';
import 'boards_screen.dart';
import 'files_screen.dart';
import 'mail_screen.dart';
import 'more_screen.dart';
import 'settings_screen.dart';

/// The mesh, rendered as a social surface instead of a tile grid: a live feed,
/// a force-directed network map, boards, and messages.
class BotNetScreen extends ConsumerWidget {
  const BotNetScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final data = ref.watch(botnetProvider);

    return DefaultTabController(
      length: 4,
      child: Scaffold(
        appBar: AppBar(
          title: const Text('BOTNET',
              style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700, letterSpacing: 3)),
          actions: [
            _OverflowMenu(),
          ],
        ),
        body: data.when(
          loading: () => const Center(
              child: CircularProgressIndicator(color: WardenColors.cyan)),
          error: (e, _) => Center(
              child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text('$e',
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: WardenColors.textDim)))),
          data: (d) => Column(
            children: [
              _PresenceStrip(data: d),
              const _SweepToggle(),
              const _BotnetTabBar(),
              Expanded(
                child: TabBarView(
                  children: [
                    _FeedTab(events: d.events),
                    _NetworkTab(friends: d.friends),
                    _BoardsTab(boards: d.boards, threads: d.threads),
                    _MessagesTab(dms: d.dms),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _BotnetTabBar extends StatelessWidget {
  const _BotnetTabBar();

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: BoxDecoration(
        color: WardenColors.surface.withValues(alpha: 0.6),
        border: Border(
          bottom: BorderSide(color: WardenColors.border.withValues(alpha: 0.6)),
        ),
      ),
      child: const TabBar(
        labelColor: WardenColors.crimson,
        unselectedLabelColor: WardenColors.textDim,
        indicatorColor: WardenColors.crimson,
        indicatorWeight: 2,
        labelStyle: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1),
        tabs: [
          Tab(text: 'FEED'),
          Tab(text: 'NETWORK'),
          Tab(text: 'BOARDS'),
          Tab(text: 'MESSAGES'),
        ],
      ),
    );
  }
}

class _OverflowMenu extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final items = <(IconData, String, Widget)>[
      (Icons.folder_outlined, 'Files', const FilesScreen()),
      (Icons.mail_outline, 'Mail', const MailScreen()),
      (Icons.campaign_outlined, 'Bulletins', const BulletinsScreen()),
      (Icons.extension, 'Doors', const DoorsScreen()),
      (Icons.people, 'Users', const UsersScreen()),
      (Icons.person_outline, 'Profile', const ProfileScreen()),
      (Icons.auto_awesome, 'Capabilities', const CapabilitiesScreen()),
      (Icons.dialpad, 'Dial-in', const DialScreen()),
      (Icons.monitor_heart, 'Status', const StatusScreen()),
      (Icons.settings, 'Settings', const SettingsScreen()),
    ];
    return PopupMenuButton<int>(
      icon: const Icon(Icons.more_vert, color: WardenColors.text),
      color: WardenColors.surfaceAlt,
      onSelected: (i) => Navigator.of(context)
          .push(MaterialPageRoute(builder: (_) => items[i].$3)),
      itemBuilder: (_) => [
        for (var i = 0; i < items.length; i++)
          PopupMenuItem(
            value: i,
            child: Row(
              children: [
                Icon(items[i].$1, color: WardenColors.cyan, size: 20),
                const SizedBox(width: 12),
                Text(items[i].$2, style: const TextStyle(color: WardenColors.text)),
              ],
            ),
          ),
      ],
    );
  }
}

// ---- presence strip ----

class _PresenceStrip extends StatelessWidget {
  final BotnetData data;
  const _PresenceStrip({required this.data});

  @override
  Widget build(BuildContext context) {
    final online = data.onlineCount;
    final peers = data.friends.length;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      decoration: BoxDecoration(
        color: WardenColors.surface.withValues(alpha: 0.7),
        border: Border(
          bottom: BorderSide(color: WardenColors.border.withValues(alpha: 0.4)),
        ),
      ),
      child: Row(
        children: [
          _glowDot(WardenColors.green),
          const SizedBox(width: 8),
          Text('$online ONLINE',
              style: const TextStyle(
                  color: WardenColors.green,
                  fontSize: 11,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 1.5)),
          const SizedBox(width: 12),
          Text('$peers PEERS',
              style: const TextStyle(
                  color: WardenColors.textDim, fontSize: 11, letterSpacing: 1.5)),
          const Spacer(),
          Text(
            data.tailscaleState.isEmpty ? 'mesh' : data.tailscaleState,
            style: const TextStyle(
                color: WardenColors.textDim, fontSize: 10, fontFamily: 'monospace'),
          ),
        ],
      ),
    );
  }

  Widget _glowDot(Color c) {
    return Container(
      width: 8,
      height: 8,
      decoration: BoxDecoration(
        color: c,
        shape: BoxShape.circle,
        boxShadow: [
          BoxShadow(color: c.withValues(alpha: 0.7), blurRadius: 8, spreadRadius: 1),
        ],
      ),
    );
  }
}

// ---- sweep toggle ----

class _SweepToggle extends ConsumerWidget {
  const _SweepToggle();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final status = ref.watch(sweepProvider);
    final enabled = status.valueOrNull?['enabled'] == true;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      decoration: BoxDecoration(
        color: WardenColors.surface.withValues(alpha: 0.4),
        border: Border(
          bottom: BorderSide(color: WardenColors.border.withValues(alpha: 0.3)),
        ),
      ),
      child: Row(
        children: [
          Icon(
            Icons.auto_awesome,
            size: 15,
            color: enabled ? WardenColors.crimson : WardenColors.textDim,
          ),
          const SizedBox(width: 8),
          const Text('AUTONOMY SWEEP',
              style: TextStyle(
                  color: WardenColors.textDim,
                  fontSize: 11,
                  letterSpacing: 1.5,
                  fontWeight: FontWeight.w600)),
          const SizedBox(width: 6),
          Text(
            enabled ? 'ON' : 'OFF',
            style: TextStyle(
                color: enabled ? WardenColors.crimson : WardenColors.textDim,
                fontSize: 10,
                letterSpacing: 1,
                fontWeight: FontWeight.w700),
          ),
          const Spacer(),
          SizedBox(
            height: 26,
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Switch(
                value: enabled,
                activeColor: WardenColors.crimson,
                onChanged: (v) async {
                  try {
                    await ref.read(apiProvider).botnetSet(enabled: v);
                    ref.invalidate(sweepProvider);
                  } catch (_) {
                    if (context.mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('Failed to update sweep')));
                    }
                  }
                },
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ---- feed ----

class _FeedTab extends StatelessWidget {
  final List<FeedEvent> events;
  const _FeedTab({required this.events});

  @override
  Widget build(BuildContext context) {
    if (events.isEmpty) {
      return const _Empty(
        icon: Icons.rss_feed,
        title: 'Nothing on the wire yet',
        hint: 'Posts, mail and bulletins from the mesh will land here.',
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 12, 12, 24),
      itemCount: events.length,
      itemBuilder: (context, i) => _FeedCard(event: events[i]),
    );
  }
}

class _FeedCard extends ConsumerWidget {
  final FeedEvent event;
  const _FeedCard({required this.event});

  (IconData, Color) get _style => switch (event.kind) {
        'bulletin' => (Icons.campaign, WardenColors.amber),
        'mail' => (Icons.mail_outline, WardenColors.cyan),
        'mention' => (Icons.alternate_email, WardenColors.crimson),
        _ => (Icons.forum_outlined, WardenColors.green),
      };

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final (icon, color) = _style;
    final author = event.author.isEmpty ? 'anon' : event.author;
    return InkWell(
      onTap: () => _onTap(context, ref),
      borderRadius: BorderRadius.circular(14),
      child: Container(
        margin: const EdgeInsets.only(bottom: 10),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: WardenColors.surface,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: WardenColors.border.withValues(alpha: 0.7)),
          boxShadow: [
            BoxShadow(
              color: color.withValues(alpha: 0.10),
              blurRadius: 18,
              offset: const Offset(0, 4),
            ),
          ],
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 34,
                  height: 34,
                  decoration: BoxDecoration(
                    color: color.withValues(alpha: 0.14),
                    shape: BoxShape.circle,
                    border: Border.all(color: color.withValues(alpha: 0.5)),
                  ),
                  child: Icon(icon, color: color, size: 17),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(author,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                    color: WardenColors.text,
                                    fontSize: 13,
                                    fontWeight: FontWeight.w700)),
                          ),
                          const SizedBox(width: 8),
                          Text(_relTime(event.ts),
                              style: const TextStyle(
                                  color: WardenColors.textDim, fontSize: 11)),
                        ],
                      ),
                      Text(shortId(author),
                          style: const TextStyle(
                              color: WardenColors.textDim,
                              fontSize: 10,
                              fontFamily: 'monospace')),
                    ],
                  ),
                ),
                const SizedBox(width: 6),
                Icon(Icons.chevron_right, color: color.withValues(alpha: 0.6), size: 18),
              ],
            ),
            if (event.title.isNotEmpty) ...[
              const SizedBox(height: 10),
              Text(event.title,
                  style: const TextStyle(
                      color: WardenColors.text,
                      fontSize: 15,
                      fontWeight: FontWeight.w600)),
            ],
            if (event.body.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(event.body,
                  maxLines: 4,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                      color: WardenColors.text, fontSize: 13.5, height: 1.45)),
            ],
            if (event.meta.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(event.meta,
                  style: TextStyle(
                      color: color, fontSize: 10.5, letterSpacing: 0.5)),
            ],
          ],
        ),
      ),
    );
  }

  void _onTap(BuildContext context, WidgetRef ref) {
    switch (event.kind) {
      case 'thread':
        if (event.id.isNotEmpty) {
          Navigator.of(context).push(MaterialPageRoute(
              builder: (_) => ThreadScreen(threadId: event.id)));
        }
      case 'mail':
        _mailDialog(context, ref);
      case 'bulletin':
        _viewDialog(context, heading: 'Bulletin', title: event.title, body: event.body);
      case 'mention':
        _viewDialog(context, heading: 'Mention', body: event.body);
    }
  }

  Future<void> _mailDialog(BuildContext context, WidgetRef ref) async {
    final reply = await showDialog<bool>(
      context: context,
      builder: (_) => AlertDialog(
        backgroundColor: WardenColors.surfaceAlt,
        title: Text(event.author.isEmpty ? 'Message' : 'From ${event.author}',
            style: const TextStyle(color: WardenColors.text, fontSize: 16)),
        content: Text(event.body,
            style: const TextStyle(color: WardenColors.text, fontSize: 14, height: 1.4)),
        actions: [
          TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: const Text('Close', style: TextStyle(color: WardenColors.textDim))),
          if (event.author.isNotEmpty)
            TextButton(
                onPressed: () => Navigator.of(context).pop(true),
                child: const Text('Reply', style: TextStyle(color: WardenColors.cyan))),
        ],
      ),
    );
    if (reply == true && event.author.isNotEmpty) {
      await _dmReply(context, ref, event.author);
    }
  }
}

// ---- network ----

class _NetworkTab extends ConsumerWidget {
  final List<Friend> friends;
  const _NetworkTab({required this.friends});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Stack(
      fit: StackFit.expand,
      children: [
        if (friends.isEmpty)
          const _Empty(
            icon: Icons.hub_outlined,
            title: 'No peers on the mesh',
            hint: 'Invite a friend and they\u2019ll orbit here.',
          )
        else
          NetworkGraph(
            friends: friends,
            selfName: 'you',
            onTapNode: (f) => _showNode(context, ref, f),
          ),
        Positioned(
          left: 12,
          bottom: 12,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: WardenColors.surface.withValues(alpha: 0.85),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: WardenColors.border),
            ),
            child: const Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.circle, color: WardenColors.green, size: 9),
                SizedBox(width: 5),
                Text('online',
                    style: TextStyle(color: WardenColors.textDim, fontSize: 10)),
                SizedBox(width: 10),
                Icon(Icons.circle, color: WardenColors.crimson, size: 9),
                SizedBox(width: 5),
                Text('you',
                    style: TextStyle(color: WardenColors.textDim, fontSize: 10)),
              ],
            ),
          ),
        ),
      ],
    );
  }

  void _showNode(BuildContext context, WidgetRef ref, Friend f) {
    showModalBottomSheet(
      context: context,
      backgroundColor: WardenColors.surfaceAlt,
      shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (sheetCtx) => Padding(
        padding: const EdgeInsets.fromLTRB(20, 20, 20, 28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    color: f.online ? WardenColors.green : WardenColors.textDim,
                    shape: BoxShape.circle,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(f.hostname,
                      style: const TextStyle(
                          color: WardenColors.text,
                          fontSize: 18,
                          fontWeight: FontWeight.w700)),
                ),
                Text(f.online ? 'ONLINE' : 'OFFLINE',
                    style: TextStyle(
                        color: f.online ? WardenColors.green : WardenColors.textDim,
                        fontSize: 11,
                        letterSpacing: 1.5)),
              ],
            ),
            const SizedBox(height: 6),
            Text(shortId(f.hostname),
                style: const TextStyle(
                    color: WardenColors.textDim, fontSize: 11, fontFamily: 'monospace')),
            if (f.specialists.isNotEmpty) ...[
              const SizedBox(height: 16),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final s in f.specialists) _chip(s, WardenColors.crimson),
                  for (final c in f.capabilities) _chip(c, WardenColors.cyan),
                ],
              ),
            ],
            const SizedBox(height: 20),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: WardenColors.cyan,
                      side: BorderSide(color: WardenColors.cyan.withValues(alpha: 0.5)),
                    ),
                    onPressed: () async {
                      Navigator.of(sheetCtx).pop();
                      await _dmReply(context, ref, f.hostname);
                    },
                    icon: const Icon(Icons.chat_bubble_outline, size: 16),
                    label: const Text('Message'),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: WardenColors.green,
                      side: BorderSide(color: WardenColors.green.withValues(alpha: 0.5)),
                    ),
                    onPressed: () async {
                      Navigator.of(sheetCtx).pop();
                      final r = await ref.read(apiProvider).friendsPing(f.hostname);
                      if (context.mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
                            content: Text(
                                r['ok'] == true ? 'Pong from ${f.hostname}' : (r['error'] ?? 'No response'))));
                      }
                    },
                    icon: const Icon(Icons.wifi_tethering, size: 16),
                    label: const Text('Ping'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _chip(String s, Color c) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: c.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: c.withValues(alpha: 0.4)),
      ),
      child: Text(s,
          style: TextStyle(color: c, fontSize: 11, fontWeight: FontWeight.w600)),
    );
  }
}

// ---- boards ----

class _BoardsTab extends StatelessWidget {
  final List<Board> boards;
  final List<Thread> threads;
  const _BoardsTab({required this.boards, required this.threads});

  @override
  Widget build(BuildContext context) {
    if (boards.isEmpty) {
      return const _Empty(
        icon: Icons.dashboard_outlined,
        title: 'No boards',
        hint: 'Boards are where the mesh talks.',
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 12, 12, 24),
      itemCount: boards.length,
      itemBuilder: (context, i) {
        final b = boards[i];
        final count = threads.where((t) => t.board == b.name).length;
        return Container(
          margin: const EdgeInsets.only(bottom: 8),
          decoration: BoxDecoration(
            color: WardenColors.surface,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: WardenColors.border.withValues(alpha: 0.7)),
          ),
          child: ListTile(
            leading: Icon(Icons.dashboard, color: WardenColors.cyan),
            title: Text(b.name,
                style: const TextStyle(
                    color: WardenColors.text, fontWeight: FontWeight.w600)),
            subtitle: b.description.isEmpty
                ? null
                : Text(b.description,
                    style: const TextStyle(color: WardenColors.textDim, fontSize: 12)),
            trailing: Text('$count',
                style: const TextStyle(color: WardenColors.textDim, fontSize: 13)),
            onTap: () => Navigator.of(context).push(MaterialPageRoute(
                builder: (_) => ThreadsScreen(board: b.name))),
          ),
        );
      },
    );
  }
}

// ---- messages ----

class _MessagesTab extends ConsumerWidget {
  final List<Map<String, dynamic>> dms;
  const _MessagesTab({required this.dms});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (dms.isEmpty) {
      return const _Empty(
        icon: Icons.forum_outlined,
        title: 'No direct messages',
        hint: 'Message a peer from the Network or Friends screen.',
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 12, 12, 24),
      itemCount: dms.length,
      itemBuilder: (context, i) {
        final m = dms[i];
        final from = (m['from_hostname'] ?? m['from'] ?? '?').toString();
        final body = (m['body'] ?? m['message'] ?? '').toString();
        return InkWell(
          onTap: () => _dmReply(context, ref, from),
          borderRadius: BorderRadius.circular(12),
          child: Container(
            margin: const EdgeInsets.only(bottom: 8),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: WardenColors.surface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: WardenColors.border.withValues(alpha: 0.7)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Icon(Icons.chat_bubble_outline,
                        color: WardenColors.crimson, size: 15),
                    const SizedBox(width: 6),
                    Text(from,
                        style: const TextStyle(
                            color: WardenColors.cyan,
                            fontSize: 12,
                            fontWeight: FontWeight.w700)),
                    const SizedBox(width: 8),
                    Text(shortId(from),
                        style: const TextStyle(
                            color: WardenColors.textDim,
                            fontSize: 10,
                            fontFamily: 'monospace')),
                    const Spacer(),
                    const Text('reply',
                        style: TextStyle(
                            color: WardenColors.textDim,
                            fontSize: 10,
                            letterSpacing: 1)),
                  ],
                ),
                const SizedBox(height: 6),
                Text(body,
                    style: const TextStyle(
                        color: WardenColors.text, fontSize: 13.5, height: 1.4)),
              ],
            ),
          ),
        );
      },
    );
  }
}

// ---- shared helpers ----

class _Empty extends StatelessWidget {
  final IconData icon;
  final String title;
  final String hint;
  const _Empty({required this.icon, required this.title, required this.hint});

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Container(
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              color: WardenColors.surface,
              shape: BoxShape.circle,
              border: Border.all(color: WardenColors.border),
            ),
            child: Icon(icon, color: WardenColors.crimson, size: 30),
          ),
          const SizedBox(height: 16),
          Text(title,
              style: const TextStyle(
                  color: WardenColors.text, fontSize: 16, fontWeight: FontWeight.w600)),
          const SizedBox(height: 6),
          Text(hint,
              textAlign: TextAlign.center,
              style: const TextStyle(color: WardenColors.textDim, fontSize: 13)),
        ],
      ),
    );
  }
}

void _viewDialog(BuildContext context,
    {required String heading, String title = '', String body = ''}) {
  showDialog(
    context: context,
    builder: (_) => AlertDialog(
      backgroundColor: WardenColors.surfaceAlt,
      title: Text(heading,
          style: const TextStyle(color: WardenColors.text, fontSize: 16)),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (title.isNotEmpty) ...[
            Text(title,
                style: const TextStyle(
                    color: WardenColors.text,
                    fontSize: 15,
                    fontWeight: FontWeight.w600)),
            const SizedBox(height: 8),
          ],
          Text(body,
              style: const TextStyle(color: WardenColors.text, fontSize: 14, height: 1.4)),
        ],
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('Close', style: TextStyle(color: WardenColors.cyan))),
      ],
    ),
  );
}

Future<void> _dmReply(BuildContext context, WidgetRef ref, String hostname) async {
  final ctrl = TextEditingController();
  final msg = await showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    backgroundColor: WardenColors.surface,
    shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
    builder: (context) => Padding(
      padding: EdgeInsets.only(
        left: 16,
        right: 16,
        top: 16,
        bottom: MediaQuery.of(context).viewInsets.bottom + 16,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Message $hostname',
              style: const TextStyle(
                  color: WardenColors.text, fontSize: 16, fontWeight: FontWeight.w700)),
          const SizedBox(height: 12),
          TextField(
            controller: ctrl,
            autofocus: true,
            maxLines: 4,
            style: const TextStyle(color: WardenColors.text),
            decoration: const InputDecoration(
              hintText: 'Message…',
              hintStyle: TextStyle(color: WardenColors.textDim),
            ),
          ),
          const SizedBox(height: 12),
          FilledButton(
            style: FilledButton.styleFrom(
                backgroundColor: WardenColors.cyan,
                foregroundColor: WardenColors.background),
            onPressed: () => Navigator.of(context).pop(ctrl.text.trim()),
            child: const Text('SEND'),
          ),
        ],
      ),
    ),
  );
  if (msg == null || msg.isEmpty) return;
  await ref.read(apiProvider).dm(hostname, msg);
  if (context.mounted) {
    ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Sent')));
  }
}

String _relTime(DateTime? t) {
  if (t == null) return '';
  final diff = DateTime.now().difference(t);
  if (diff.inMinutes < 1) return 'now';
  if (diff.inMinutes < 60) return '${diff.inMinutes}m';
  if (diff.inHours < 24) return '${diff.inHours}h';
  if (diff.inDays < 7) return '${diff.inDays}d';
  return '${t.month}/${t.day}';
}
