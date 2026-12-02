/// Result of parsing a "remind me…" message into a schedulable reminder.
class ParsedReminder {
  final String title;
  final String body;
  final DateTime when;
  final bool repeatsDaily;

  const ParsedReminder({
    required this.title,
    required this.body,
    required this.when,
    this.repeatsDaily = false,
  });
}

/// A pragmatic, on-device parser for reminder messages. Handles the common
/// phrasings; fuzzy cases return null (the server-side LLM intent will catch
/// them later).
class ReminderParser {
  static final _intent = RegExp(
    r'\b(remind me|remind|set (?:a |an )?reminder|set (?:a |an )?alarm|'
    r'alert me|notify me|ping me|nudge me|wake me)\b',
  );
  static final _repeat = RegExp(
      r'\b(every day|daily|each day|every morning|every evening)\b');
  static final _relative = RegExp(
      r'\bin\s+(\d+)\s*(second|sec|minute|min|hour|hr|day|week)s?\b');
  static final _time = RegExp(
      r'\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b');
  static final _weekday = RegExp(
      r'\b(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|'
      r'sunday|mon|tue|wed|thu|fri|sat|sun)\b');

  static ParsedReminder? parse(String raw) {
    final text = raw.toLowerCase().trim();
    if (!_intent.hasMatch(text)) return null;

    final repeatsDaily = _repeat.hasMatch(text);
    final now = DateTime.now();
    final when = _relativeTime(text, now) ?? _absoluteTime(text, now);
    if (when == null) return null;

    final title = _extractTitle(raw);
    return ParsedReminder(
      title: title,
      body: 'Reminder: $title',
      when: when,
      repeatsDaily: repeatsDaily,
    );
  }

  static DateTime? _relativeTime(String text, DateTime now) {
    final m = _relative.firstMatch(text);
    if (m == null) return null;
    final n = int.tryParse(m.group(1)!);
    final unit = m.group(2)!;
    if (n == null) return null;
    switch (unit) {
      case 'second':
      case 'sec':
        return now.add(Duration(seconds: n));
      case 'minute':
      case 'min':
        return now.add(Duration(minutes: n));
      case 'hour':
      case 'hr':
        return now.add(Duration(hours: n));
      case 'day':
        return now.add(Duration(days: n));
      case 'week':
        return now.add(Duration(days: n * 7));
    }
    return null;
  }

  static DateTime? _absoluteTime(String text, DateTime now) {
    var base = DateTime(now.year, now.month, now.day);
    var hasDate = false;

    if (text.contains('tomorrow')) {
      base = base.add(const Duration(days: 1));
      hasDate = true;
    } else if (text.contains('today')) {
      hasDate = true;
    }

    final dayMatch = _weekday.firstMatch(text);
    if (dayMatch != null) {
      final target = _weekdayIndex(dayMatch.group(2)!);
      final start = dayMatch.group(1) != null
          ? base.add(const Duration(days: 1))
          : base;
      base = _nextWeekday(start, target);
      hasDate = true;
    }

    int hour = 0;
    int minute = 0;
    var hasTime = false;

    final tm = _time.firstMatch(text);
    if (tm != null) {
      hour = int.tryParse(tm.group(1)!) ?? 0;
      minute = int.tryParse(tm.group(2) ?? '') ?? 0;
      final meridiem = tm.group(3);
      final isPm = meridiem?.contains('p') ?? false;
      final isAm = meridiem?.contains('a') ?? false;
      if (isPm && hour < 12) hour += 12;
      if (isAm && hour == 12) hour = 0;
      if (!isAm && !isPm) {
        // No am/pm: treat small hours as afternoon ("at 3" → 3pm).
        if (text.contains('tonight')) {
          if (hour < 12) hour += 12;
        } else if (hour <= 6) {
          hour += 12;
        }
      }
      hasTime = true;
    } else if (text.contains('tonight')) {
      hour = 20;
      minute = 0;
      hasTime = true;
    }

    if (!hasDate && !hasTime) return null;
    if (!hasTime) {
      hour = 9;
      minute = 0; // default 9am
    }
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

    var result = DateTime(base.year, base.month, base.day, hour, minute);
    if (!hasDate && result.isBefore(now)) {
      result = result.add(const Duration(days: 1));
    }
    return result;
  }

  static int _weekdayIndex(String s) {
    const days = [
      'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
      'sunday', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun',
    ];
    const vals = [1, 2, 3, 4, 5, 6, 7, 1, 2, 3, 4, 5, 6, 7];
    final i = days.indexOf(s);
    return i >= 0 ? vals[i] : 1;
  }

  static DateTime _nextWeekday(DateTime from, int target) {
    var d = DateTime(from.year, from.month, from.day);
    while (d.weekday != target) {
      d = d.add(const Duration(days: 1));
    }
    return d;
  }

  static String _extractTitle(String raw) {
    var s = raw;
    s = s.replaceAll(RegExp(_intent.pattern, caseSensitive: false), ' ');
    s = s.replaceAll(RegExp(_relative.pattern), ' ');
    s = s.replaceAll(RegExp(_time.pattern), ' ');
    s = s.replaceAll(RegExp(_weekday.pattern), ' ');
    s = s.replaceAll(
        RegExp(_repeat.pattern), ' ');
    s = s.replaceAll(
        RegExp(r'\b(today|tonight|tomorrow)\b', caseSensitive: false), ' ');
    s = s.replaceAll(
        RegExp(r'\b(me to|about|to|that|about that)\b', caseSensitive: false),
        ' ');
    s = s.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (s.isEmpty) s = 'Reminder';
    return s[0].toUpperCase() + s.substring(1);
  }
}
