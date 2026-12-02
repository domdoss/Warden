import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../models/models.dart';
import '../services/api_client.dart';
import '../services/reminder_parser.dart';
import 'providers.dart';

class ChatState {
  final List<ChatMessage> messages;
  final bool streaming; // an assistant reply is in progress
  final bool listening; // mic is open
  final bool sending; // user message in flight
  final String streamingText; // live preview while streaming
  final String? error;
  final bool planMode; // read-only planning phase
  final Map<String, dynamic>? planReady; // pending approval card

  const ChatState({
    this.messages = const [],
    this.streaming = false,
    this.listening = false,
    this.sending = false,
    this.streamingText = '',
    this.error,
    this.planMode = false,
    this.planReady,
  });

  ChatState copyWith({
    List<ChatMessage>? messages,
    bool? streaming,
    bool? listening,
    bool? sending,
    String? streamingText,
    String? error,
    bool clearError = false,
    bool? planMode,
    Map<String, dynamic>? planReady,
    bool clearPlanReady = false,
  }) =>
      ChatState(
        messages: messages ?? this.messages,
        streaming: streaming ?? this.streaming,
        listening: listening ?? this.listening,
        sending: sending ?? this.sending,
        streamingText: streamingText ?? this.streamingText,
        error: clearError ? null : (error ?? this.error),
        planMode: planMode ?? this.planMode,
        planReady: clearPlanReady ? null : (planReady ?? this.planReady),
      );
}

class ChatNotifier extends AsyncNotifier<ChatState> {
  StreamSubscription<ChatEvent>? _sub;
  Timer? _resyncTimer;
  bool _resyncing = false;
  final List<String> _liveLines = [];

  @override
  Future<ChatState> build() async {
    final api = ref.watch(apiProvider);
    _sub?.cancel();
    _sub = api.notifications().listen(_onEvent, onError: (_) {});
    // The SSE stream reconnects by itself, but a reconnect delivers no history:
    // anything that landed while it was down is lost to the UI forever. Resync
    // on every (re)connect and on a slow tick so the transcript cannot freeze.
    _resyncTimer?.cancel();
    _resyncTimer =
        Timer.periodic(const Duration(seconds: 10), (_) => _resync());
    ref.onDispose(() {
      _sub?.cancel();
      _resyncTimer?.cancel();
    });

    List<ChatMessage> msgs = [];
    bool planMode = false;
    Map<String, dynamic>? planReady;
    try {
      msgs = await api.messages();
      final meta = await api.chatMeta();
      planMode = meta['planMode'] == true;
      planReady = meta['planReady'];
    } catch (_) {
      // history is best-effort; the stream still works
    }
    return ChatState(messages: msgs, planMode: planMode, planReady: planReady);
  }

  void _onEvent(ChatEvent e) {
    final t = e.type;
    if (t == 'connected') {
      unawaited(_resync());
      return;
    }
    if (t == 'ping' || t == 'keepalive') return;

    if (t == 'agent_activity') {
      final line = _filterLine(e.line);
      if (line.isEmpty) return;
      _liveLines.add(line);
      final s = state.valueOrNull;
      if (s != null) {
        state = AsyncData(
            s.copyWith(streaming: true, streamingText: _liveLines.join('\n')));
      }
      return;
    }

    if (t == 'done' ||
        t == 'turn_end' ||
        t == 'complete' ||
        t == 'agent_done' ||
        t == 'chat_complete') {
      final finalText = e.message.trim().isNotEmpty
          ? e.message
          : _liveLines.join('\n').trim();
      unawaited(ref.read(apiProvider).reportDebug('chat_complete', {
        'type': t,
        'msg': e.message,
        'msgLen': e.message.length,
        'finalTextLen': finalText.length,
        'liveLines': _liveLines.length,
      }));
      final s = state.valueOrNull;
      if (s != null) {
        var msgs = List<ChatMessage>.from(s.messages);
        if (finalText.isNotEmpty) {
          msgs.add(ChatMessage(
            id: 'a-${DateTime.now().microsecondsSinceEpoch}',
            fromUser: false,
            content: finalText,
            timestamp: DateTime.now(),
          ));
          // Speech is opt-in: the chat toggle, or the home voice loop.
          final speak = ref.read(voiceConversationProvider) ||
              (ref.read(settingsProvider).valueOrNull?.speakReplies ?? false);
          if (speak) {
            unawaited(ref.read(ttsProvider).speak(
              finalText,
              reportUrl: ref.read(apiProvider).baseUrl,
              speed: ref.read(settingsProvider).valueOrNull?.ttsSpeed ?? 1.5,
            ));
          }
        }
        state = AsyncData(
            s.copyWith(messages: msgs, streaming: false, streamingText: ''));
      }
      _liveLines.clear();
    }
  }

  /// Re-read the server transcript and reconcile it with what is on screen.
  ///
  /// Live events only cover replies that arrive while the socket is up. A
  /// Warden restart, a reply answered in Telegram or the dashboard, or any drop
  /// longer than a turn leaves the UI frozen at the last event it saw. This
  /// pulls the authoritative history and keeps only the local optimistic
  /// bubbles the server has not stored yet, so a send in flight is not lost and
  /// a delivered reply is not shown twice.
  Future<void> _resync() async {
    if (_resyncing) return;
    if (state.valueOrNull == null) return;
    _resyncing = true;
    try {
      final server = await ref.read(apiProvider).messages();
      final meta = await ref.read(apiProvider).chatMeta();
      final cur = state.valueOrNull;
      if (cur == null) return;
      String key(ChatMessage m) => '${m.fromUser}|${m.content.trim()}';
      final onServer = server.map(key).toSet();
      final pendingLocal = cur.messages.where((m) =>
          (m.id.startsWith('u-') || m.id.startsWith('a-')) &&
          !onServer.contains(key(m)));
      final merged = [...server, ...pendingLocal]
        ..sort((a, b) => (a.timestamp ?? DateTime.now())
            .compareTo(b.timestamp ?? DateTime.now()));
      // Publish only on a real change — a 10s tick must not rebuild the list
      // (and re-scroll the chat) when nothing moved.
      String sig(List<ChatMessage> ms) => ms.map((m) => m.id).join(',');
      var next = cur.copyWith(
        messages: merged,
        planMode: meta['planMode'] == true,
        planReady: meta['planReady'],
      );

      // If the reply is already in the server transcript but the live
      // completion event was missed (SSE drop, app backgrounded), clear the
      // busy state instead of leaving "thinking…" on screen forever.
      if ((cur.streaming || cur.sending) && server.isNotEmpty) {
        final last = server.last;
        if (!last.fromUser) {
          final alreadyShown = cur.messages.any((m) =>
              !m.fromUser && m.content.trim() == last.content.trim());
          if (!alreadyShown) {
            next = next.copyWith(
                streaming: false, sending: false, streamingText: '');
            _liveLines.clear();
          }
        }
      }
      if (sig(merged) != sig(cur.messages) ||
          next.streaming != cur.streaming ||
          next.sending != cur.sending ||
          next.planMode != cur.planMode ||
          next.planReady != cur.planReady) {
        state = AsyncData(next);
      }
    } catch (_) {
      // best-effort: the live stream still works
    } finally {
      _resyncing = false;
    }
  }

  Future<void> send(String text, {String? model}) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return;

    // Schedule a reminder if this looks like a "remind me…".
    final parsed = ReminderParser.parse(trimmed);
    if (parsed != null) {
      unawaited(ref.read(remindersProvider.notifier).add(
            title: parsed.title,
            body: parsed.body,
            when: parsed.when,
            repeatsDaily: parsed.repeatsDaily,
          ));
    }

    final s = state.valueOrNull ?? const ChatState();
    final userMsg = ChatMessage(
      id: 'u-${DateTime.now().microsecondsSinceEpoch}',
      fromUser: true,
      content: trimmed,
      timestamp: DateTime.now(),
    );
    state = AsyncData(s.copyWith(
      messages: [...s.messages, userMsg],
      streaming: true,
      streamingText: '',
      sending: true,
      clearError: true,
    ));

    try {
      await ref.read(apiProvider).sendMessage(trimmed, model: model);
      final cur = state.valueOrNull;
      if (cur != null) {
        // The POST is accepted; the reply arrives on the SSE stream. Don't
        // leave the composer stuck on "sending…" for the whole turn.
        state = AsyncData(cur.copyWith(sending: false));
      }
    } catch (e) {
      final cur = state.valueOrNull;
      if (cur != null) {
        state = AsyncData(cur.copyWith(
            sending: false, streaming: false, error: 'Send failed: $e'));
      }
    }
  }

  Future<void> stop() async {
    await ref.read(apiProvider).stopChat();
    await ref.read(ttsProvider).stop();
    final s = state.valueOrNull;
    if (s != null) {
      state = AsyncData(s.copyWith(streaming: false, sending: false));
    }
    _liveLines.clear();
  }

  void setListening(bool v) {
    final s = state.valueOrNull;
    if (s != null) state = AsyncData(s.copyWith(listening: v));
  }

  Future<void> clearConversation() async {
    await ref.read(apiProvider).clearConversation();
    state = AsyncData(const ChatState());
  }

  Future<void> togglePlanMode() async {
    final s = state.valueOrNull ?? const ChatState();
    final next = !s.planMode;
    state = AsyncData(s.copyWith(planMode: next));
    try {
      await ref.read(apiProvider).setPlanMode(next);
      unawaited(_resync());
    } catch (_) {
      final cur = state.valueOrNull;
      if (cur != null) state = AsyncData(cur.copyWith(planMode: !next));
    }
  }

  Future<void> approvePlan() async {
    await ref.read(apiProvider).approvePlan();
    final s = state.valueOrNull;
    if (s != null) {
      state = AsyncData(s.copyWith(planMode: false, clearPlanReady: true));
    }
    unawaited(_resync());
  }

  Future<void> keepPlan() async {
    await ref.read(apiProvider).keepPlan();
    final s = state.valueOrNull;
    if (s != null) state = AsyncData(s.copyWith(clearPlanReady: true));
  }

  /// Drop noisy agent-log lines so the live preview reads like a reply.
  String _filterLine(String line) {
    final stripped = line.trimLeft();
    if (stripped.isEmpty) return '';
    if (stripped.startsWith('[') && stripped.contains(']') && stripped.length < 60) {
      return '';
    }
    if (RegExp(r'^[A-Z][A-Z0-9_]*=').hasMatch(stripped)) return '';
    if (stripped.startsWith('{"model"') ||
        stripped.startsWith('{"id"') ||
        stripped.startsWith('{"role"')) {
      return '';
    }
    if (stripped.startsWith('🤔') ||
        stripped.startsWith('────') ||
        stripped.startsWith('🔧') ||
        stripped.startsWith('→')) {
      return '';
    }
    if (stripped.startsWith('✅') ||
        stripped.startsWith('❌') ||
        stripped.startsWith('⚠️')) {
      return '';
    }
    if (stripped.startsWith('[agent-runner]')) return '';
    return line.trim();
  }
}

final chatProvider =
    AsyncNotifierProvider<ChatNotifier, ChatState>(ChatNotifier.new);
