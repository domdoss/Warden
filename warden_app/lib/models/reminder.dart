/// An on-device reminder: a local scheduled notification. Distinct from the
/// server-side `Alarm` model — these live on the phone and are fired by
/// flutter_local_notifications.
class Reminder {
  final int id;
  final String title;
  final String body;
  final DateTime when;
  final bool repeatsDaily;

  const Reminder({
    required this.id,
    required this.title,
    required this.body,
    required this.when,
    this.repeatsDaily = false,
  });

  Map<String, dynamic> toJson() => {
        'id': id,
        'title': title,
        'body': body,
        'when': when.toIso8601String(),
        'repeatsDaily': repeatsDaily,
      };

  factory Reminder.fromJson(Map<String, dynamic> m) => Reminder(
        id: (m['id'] as num?)?.toInt() ?? 0,
        title: m['title']?.toString() ?? '',
        body: m['body']?.toString() ?? '',
        when: DateTime.tryParse(m['when']?.toString() ?? '')?.toLocal() ??
            DateTime.now(),
        repeatsDaily: m['repeatsDaily'] == true,
      );
}
