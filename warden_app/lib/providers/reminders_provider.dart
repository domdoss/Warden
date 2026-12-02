import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../models/reminder.dart';
import '../services/notification_service.dart';

class RemindersNotifier extends AsyncNotifier<List<Reminder>> {
  static const _kReminders = 'reminders';

  @override
  Future<List<Reminder>> build() async {
    await NotificationService.instance.init();
    final prefs = await SharedPreferences.getInstance();
    final list = await _load(prefs);
    // Re-schedule so reminders survive reboot / app restarts. Skipping past
    // one-time reminders (they've already fired).
    for (final r in list) {
      if (!r.repeatsDaily && r.when.isBefore(DateTime.now())) continue;
      await NotificationService.instance.schedule(r);
    }
    return list;
  }

  Future<Reminder?> add({
    required String title,
    required String body,
    required DateTime when,
    bool repeatsDaily = false,
  }) async {
    await NotificationService.instance.init();
    final prefs = await SharedPreferences.getInstance();
    final list = await _load(prefs);

    var nextId = 1;
    for (final r in list) {
      if (r.id >= nextId) nextId = r.id + 1;
    }

    final r = Reminder(
      id: nextId,
      title: title,
      body: body,
      when: when,
      repeatsDaily: repeatsDaily,
    );
    await NotificationService.instance.schedule(r);
    list.add(r);
    state = AsyncData(List<Reminder>.from(list));
    await _persist(prefs, list);
    return r;
  }

  Future<void> remove(int id) async {
    await NotificationService.instance.init();
    final prefs = await SharedPreferences.getInstance();
    final list = await _load(prefs);
    list.removeWhere((r) => r.id == id);
    await NotificationService.instance.cancel(id);
    state = AsyncData(List<Reminder>.from(list));
    await _persist(prefs, list);
  }

  Future<List<Reminder>> _load(SharedPreferences prefs) async {
    final raw = prefs.getString(_kReminders);
    if (raw == null || raw.isEmpty) return [];
    try {
      final arr = jsonDecode(raw) as List;
      return arr
          .map((e) => Reminder.fromJson(e as Map<String, dynamic>))
          .toList();
    } catch (_) {
      return [];
    }
  }

  Future<void> _persist(SharedPreferences prefs, List<Reminder> list) async {
    await prefs.setString(
      _kReminders,
      jsonEncode(list.map((r) => r.toJson()).toList()),
    );
  }
}

final remindersProvider =
    AsyncNotifierProvider<RemindersNotifier, List<Reminder>>(
        RemindersNotifier.new);
