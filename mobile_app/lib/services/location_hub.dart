import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';

/// How closely somebody needs the position, weakest first.
enum LocationNeed {
  /// Only the "Current location" label: balanced accuracy, every 100 m.
  idle,

  /// A delivery under way: GPS every 10 m, for the customer's live map.
  delivery,

  /// On duty (attendance): as close as a delivery, and it keeps running with
  /// the phone locked. While on duty this one setting covers deliveries too,
  /// so nothing has to restart while the app is in the background.
  duty,
}

/// The one position stream of the app.
///
/// Geolocator has a single stream: a second listener silently gets the first
/// one's settings. So everybody listens here, and the stream is opened for
/// whoever needs it most.
class LocationHub {
  LocationHub._();

  static final LocationHub instance = LocationHub._();

  final Map<StreamController<Position>, LocationNeed> _listeners = {};
  StreamSubscription<Position>? _source;
  LocationNeed? _openFor;
  Future<void> _work = Future.value();

  /// Positions for as long as the returned stream is listened to.
  Stream<Position> watch(LocationNeed need) {
    late final StreamController<Position> controller;
    controller = StreamController<Position>(
      onListen: () {
        _listeners[controller] = need;
        _sync();
      },
      onCancel: () {
        _listeners.remove(controller);
        _sync();
      },
    );
    return controller.stream;
  }

  void _sync() {
    _work = _work.then((_) => _apply()).catchError((Object _) {});
  }

  Future<void> _apply() async {
    LocationNeed? wanted;
    for (final need in _listeners.values) {
      if (wanted == null || need.index > wanted.index) wanted = need;
    }
    if (wanted == _openFor) return;
    await _source?.cancel();
    _source = null;
    _openFor = null;
    if (wanted == null) return;
    final settings = await _settingsFor(wanted);
    _openFor = wanted;
    _source = Geolocator.getPositionStream(locationSettings: settings).listen(
      (position) {
        for (final controller in List.of(_listeners.keys)) {
          controller.add(position);
        }
      },
      onError: (Object error) {
        for (final controller in List.of(_listeners.keys)) {
          controller.addError(error);
        }
      },
    );
  }

  static Future<LocationSettings> _settingsFor(LocationNeed need) async {
    if (need == LocationNeed.idle) {
      return const LocationSettings(
        accuracy: LocationAccuracy.medium,
        distanceFilter: 100,
      );
    }
    final onDuty = need == LocationNeed.duty;
    if (defaultTargetPlatform == TargetPlatform.android) {
      // With "all the time" permission the delivery tracking has its own
      // service; otherwise this stream runs as one, with a notification.
      if (onDuty ||
          await Geolocator.checkPermission() == LocationPermission.whileInUse) {
        return AndroidSettings(
          accuracy: LocationAccuracy.bestForNavigation,
          distanceFilter: 10,
          foregroundNotificationConfig: ForegroundNotificationConfig(
            notificationTitle: onDuty
                ? 'ServeNow: you are on duty'
                : 'ServeNow delivery in progress',
            notificationText: onDuty
                ? 'Your location is recorded until rest, lunch or going home.'
                : 'Sharing your location with the customer.',
            notificationChannelName: 'ServeNow rider tracking',
            enableWakeLock: true,
            setOngoing: true,
          ),
        );
      }
    }
    if (onDuty && defaultTargetPlatform == TargetPlatform.iOS) {
      return AppleSettings(
        accuracy: LocationAccuracy.bestForNavigation,
        distanceFilter: 10,
        pauseLocationUpdatesAutomatically: false,
        showBackgroundLocationIndicator: true,
      );
    }
    return const LocationSettings(
      accuracy: LocationAccuracy.bestForNavigation,
      distanceFilter: 10,
    );
  }
}
