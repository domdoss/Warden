import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../models/models.dart';
import 'providers.dart';

/// Everything the BotNet surface needs, aggregated from existing endpoints.
class BotnetData {
  final List<FeedEvent> events;
  final List<Friend> friends;
  final List<Board> boards;
  final List<Thread> threads;
  final List<Map<String, dynamic>> dms;
  final String tailscaleState;

  const BotnetData({
    this.events = const [],
    this.friends = const [],
    this.boards = const [],
    this.threads = const [],
    this.dms = const [],
    this.tailscaleState = '',
  });

  int get onlineCount => friends.where((f) => f.online).length;
}

/// Merges bulletins, mail, mentions and board activity into one
/// reverse-chronological feed — all client-side, no backend endpoint.
final botnetProvider = FutureProvider<BotnetData>((ref) async {
  final api = ref.watch(apiProvider);
  final results = await Future.wait<dynamic>([
    api.friends(),
    api.bbsBulletins(),
    api.bbsMail(),
    api.bbsState(),
  ]);

  final friendsRaw = results[0] as Map<String, dynamic>;
  final bulletins = results[1] as Map<String, dynamic>;
  final mail = results[2] as Map<String, dynamic>;
  final bbs = results[3] as Map<String, dynamic>;

  final events = <FeedEvent>[];

  for (final m
      in (bulletins['bulletins'] as List? ?? const []).whereType<Map>()) {
    final b = Bulletin.fromJson(Map<String, dynamic>.from(m));
    events.add(FeedEvent(
        kind: 'bulletin',
        id: b.id,
        author: 'sysop',
        title: b.title,
        body: b.body,
        ts: b.at));
  }
  for (final m in (mail['messages'] as List? ?? const []).whereType<Map>()) {
    final mm = MailMessage.fromJson(Map<String, dynamic>.from(m));
    events.add(FeedEvent(
        kind: 'mail', id: mm.id, author: mm.from, body: mm.body, ts: mm.at));
  }
  for (final m in (mail['mentions'] as List? ?? const []).whereType<Map>()) {
    final mm = Mention.fromJson(Map<String, dynamic>.from(m));
    events.add(FeedEvent(kind: 'mention', id: mm.id, body: mm.body, ts: mm.at));
  }

  final threads = (bbs['threads'] as List? ?? const [])
      .whereType<Map>()
      .map((m) => Thread.fromJson(Map<String, dynamic>.from(m)))
      .toList();
  for (final t in threads) {
    events.add(FeedEvent(
      kind: 'thread',
      id: t.id,
      author: t.host,
      title: t.title,
      body: t.board,
      meta: '${t.posts} posts',
      ts: t.updated,
    ));
  }

  events.sort((a, b) {
    final ta = a.ts, tb = b.ts;
    if (ta == null && tb == null) return 0;
    if (ta == null) return 1;
    if (tb == null) return -1;
    return tb.compareTo(ta);
  });

  final friends = (friendsRaw['friends'] as List? ?? const [])
      .whereType<Map>()
      .map((m) => Friend.fromJson(Map<String, dynamic>.from(m)))
      .toList();
  final boards = (bbs['boards'] as List? ?? const [])
      .whereType<Map>()
      .map((m) => Board.fromJson(Map<String, dynamic>.from(m)))
      .toList();
  final dms = (friendsRaw['messages'] as List? ?? const [])
      .whereType<Map>()
      .map((m) => Map<String, dynamic>.from(m))
      .toList();
  final tsState = friendsRaw['tailscale'] is Map
      ? (friendsRaw['tailscale']['state'] ?? '').toString()
      : '';

  return BotnetData(
    events: events,
    friends: friends,
    boards: boards,
    threads: threads,
    dms: dms,
    tailscaleState: tsState,
  );
});

/// The BotNet autonomy sweep's on/off state, toggled from the app.
final sweepProvider = FutureProvider<Map<String, dynamic>>(
    (ref) => ref.watch(apiProvider).botnetStatus());
