import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:geolocator/geolocator.dart';

import 'api_service.dart';
import 'location_hub.dart';

/// Distance covered on duty, for attendance.
///
/// It runs from check in to Going Home and stops during rest, lunch and
/// personal time. The server decides when: every answer says whether to go on,
/// so a rest started at the office kiosk stops the phone as well. It is
/// separate from delivery tracking, which the customer's map and the fuel
/// figures use.
class DutyTrackingService extends ChangeNotifier {
  DutyTrackingService._();

  static final DutyTrackingService instance = DutyTrackingService._();

  static const Duration _sendEvery = Duration(seconds: 60);
  static const Duration _tellAliveEvery = Duration(minutes: 5);
  static const Duration _lookEvery = Duration(minutes: 2);
  static const int _batch = 400;
  static const int _keepAtMost = 4000;

  bool _tracking = false;
  double _km = 0;
  StreamSubscription<Position>? _positions;
  Timer? _timer;
  Timer? _lookout;
  Future<void>? _sending;
  DateTime _lastSent = DateTime.fromMillisecondsSinceEpoch(0);
  final List<_Point> _waiting = [];

  bool get tracking => _tracking;
  double get km => _km;

  /// Asks the server whether this person is on duty. For sign in and for
  /// coming back to the app, as they may have marked at the kiosk. For people
  /// on the staff list it goes on looking while the app is open.
  Future<void> refresh() async {
    final token = ApiService.readSessionToken?.call();
    if (token == null || token.isEmpty || kIsWeb) return;
    try {
      final data = await ApiService.getMyAttendance(token);
      if (data['employee'] is! Map) return;
      await apply(data['gps']);
      _lookout ??= Timer.periodic(_lookEvery, (_) {
        // Android lets location start only while the app is on the screen.
        final onScreen =
            WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;
        if (!_tracking && onScreen) unawaited(refresh());
      });
    } catch (_) {
      // Offline: keep doing what we were doing.
    }
  }

  /// Takes the `gps` part of a server answer.
  Future<void> apply(Object? gps) async {
    if (gps is! Map) return; // an older server
    _km = double.tryParse('${gps['km']}') ?? _km;
    if (gps['tracking'] == true) {
      await _start();
    } else {
      _stop();
    }
    notifyListeners();
  }

  Future<void> _start() async {
    if (_tracking || kIsWeb) return;
    final permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied ||
        permission == LocationPermission.deniedForever) {
      return; // checking in from the phone asks for it
    }
    if (_tracking) return;
    _tracking = true;
    _lastSent = DateTime.now();
    _positions = LocationHub.instance.watch(LocationNeed.duty).listen((p) {
      if (p.isMocked || p.accuracy > 100) return;
      _waiting.add(_Point(p.latitude, p.longitude, p.accuracy, DateTime.now()));
      if (_waiting.length > _keepAtMost) _waiting.removeAt(0);
    }, onError: (Object _) {});
    _timer = Timer.periodic(_sendEvery, (_) {
      final quiet = DateTime.now().difference(_lastSent) >= _tellAliveEvery;
      if (_waiting.isNotEmpty || quiet) unawaited(flush());
    });
  }

  void _stop() {
    _tracking = false;
    _timer?.cancel();
    _timer = null;
    unawaited(_positions?.cancel());
    _positions = null;
    _waiting.clear();
  }

  /// Sends what is waiting. Called before a mark too, so the day closes with
  /// the whole distance. What could not be sent waits for the next time.
  Future<void> flush() {
    return _sending ??= _send().whenComplete(() => _sending = null);
  }

  Future<void> _send() async {
    final token = ApiService.readSessionToken?.call();
    if (!_tracking || token == null || token.isEmpty) return;
    try {
      Object? gps;
      do {
        final part = _waiting.take(_batch).toList();
        final now = DateTime.now();
        final data = await ApiService.sendDutyPoints(token, [
          for (final p in part) p.toJson(now),
        ]);
        _waiting.removeWhere(part.contains);
        _lastSent = DateTime.now();
        gps = data['gps'];
      } while (_waiting.length >= _batch);
      await apply(gps);
    } catch (_) {
      // No connection: the points stay for the next try.
    }
  }

  /// Signing out.
  void end() {
    _stop();
    _lookout?.cancel();
    _lookout = null;
    _km = 0;
    notifyListeners();
  }
}

class _Point {
  _Point(this.latitude, this.longitude, this.accuracy, this.at);

  final double latitude;
  final double longitude;
  final double accuracy;
  final DateTime at;

  /// The age instead of the time, so a wrong phone clock does no harm.
  Map<String, dynamic> toJson(DateTime now) => {
    'latitude': latitude,
    'longitude': longitude,
    'accuracy': accuracy.round(),
    'age': now.difference(at).inMilliseconds / 1000,
  };
}
