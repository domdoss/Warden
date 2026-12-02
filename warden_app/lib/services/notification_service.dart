import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_timezone/flutter_timezone.dart';
import 'package:timezone/data/latest_all.dart' as tzdata;
import 'package:timezone/timezone.dart' as tz;

import '../models/reminder.dart';

/// Owns local notification scheduling/display — the on-device reminder engine.
class NotificationService {
  NotificationService._();
  static final NotificationService instance = NotificationService._();

  final FlutterLocalNotificationsPlugin _plugin =
      FlutterLocalNotificationsPlugin();
  Future<void>? _initFuture;
  bool _ready = false;

  /// Fired when the user taps a reminder notification.
  void Function()? onReminderTap;

  static const channelId = 'reminders';

  /// Idempotent: concurrent callers share one init future. [onTap], when
  /// provided, (re)wires the tap handler.
  Future<void> init({void Function()? onTap}) {
    if (onTap != null) onReminderTap = onTap;
    return _initFuture ??= _doInit();
  }

  Future<void> _doInit() async {
    try {
      tzdata.initializeTimeZones();
      try {
        final info = await FlutterTimezone.getLocalTimezone();
        tz.setLocalLocation(tz.getLocation(info.identifier));
      } catch (_) {
        // Fall back to UTC; reminder times may then be off by the device offset.
        tz.setLocalLocation(tz.getLocation('UTC'));
      }

      const android = AndroidInitializationSettings('@mipmap/ic_launcher');
      await _plugin.initialize(
        settings: const InitializationSettings(android: android),
        onDidReceiveNotificationResponse: (_) => onReminderTap?.call(),
      );

      await _plugin
          .resolvePlatformSpecificImplementation<
              AndroidFlutterLocalNotificationsPlugin>()
          ?.createNotificationChannel(const AndroidNotificationChannel(
            channelId,
            'Reminders',
            description: 'Scheduled reminders and alerts',
            importance: Importance.max,
          ));
      _ready = true;
    } catch (_) {
      _ready = false;
    }
  }

  /// Asks for Android 13+ notification permission and exact-alarm access.
  Future<bool?> requestPermissions() async {
    final android = _plugin.resolvePlatformSpecificImplementation<
        AndroidFlutterLocalNotificationsPlugin>();
    if (android == null) return true;
    final notif = await android.requestNotificationsPermission();
    await android.requestExactAlarmsPermission();
    return notif;
  }

  Future<bool?> canScheduleExact() async {
    final android = _plugin.resolvePlatformSpecificImplementation<
        AndroidFlutterLocalNotificationsPlugin>();
    if (android == null) return true;
    return android.canScheduleExactNotifications();
  }

  Future<void> schedule(Reminder r) async {
    if (!_ready) return;
    final when = tz.TZDateTime.from(r.when, tz.local);
    await _plugin.zonedSchedule(
      id: r.id,
      title: r.title,
      body: r.body,
      scheduledDate: when,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          channelId,
          'Reminder',
          channelDescription: 'Scheduled reminders and alerts',
          importance: Importance.max,
          priority: Priority.high,
          category: AndroidNotificationCategory.reminder,
        ),
      ),
      androidScheduleMode: AndroidScheduleMode.exactAllowWhileIdle,
      matchDateTimeComponents: r.repeatsDaily ? DateTimeComponents.time : null,
    );
  }

  Future<void> cancel(int id) async {
    if (!_ready) return;
    await _plugin.cancel(id: id);
  }

  Future<void> cancelAll() async {
    if (!_ready) return;
    await _plugin.cancelAll();
  }
}
