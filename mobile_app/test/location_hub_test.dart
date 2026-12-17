import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:geolocator/geolocator.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';
import 'package:servenow/services/location_hub.dart';

/// Counts how often the phone's one position stream is opened, and for what.
class _FakeGeolocator extends GeolocatorPlatform
    with MockPlatformInterfaceMixin {
  final List<LocationSettings?> opened = [];
  StreamController<Position>? open;

  @override
  Future<LocationPermission> checkPermission() async =>
      LocationPermission.whileInUse;

  @override
  Stream<Position> getPositionStream({LocationSettings? locationSettings}) {
    opened.add(locationSettings);
    open = StreamController<Position>(onCancel: () => open = null);
    return open!.stream;
  }
}

Position _position(double latitude) => Position(
  latitude: latitude,
  longitude: 67,
  timestamp: DateTime(2026, 12, 18),
  accuracy: 5,
  altitude: 0,
  altitudeAccuracy: 0,
  heading: 0,
  headingAccuracy: 0,
  speed: 0,
  speedAccuracy: 0,
);

Future<void> _settle() => Future<void>.delayed(const Duration(milliseconds: 5));

void main() {
  test('one stream, opened for whoever needs it most', () async {
    final phone = _FakeGeolocator();
    GeolocatorPlatform.instance = phone;
    final hub = LocationHub.instance;
    final screen = <double>[];
    final duty = <double>[];

    final idle = hub
        .watch(LocationNeed.idle)
        .listen((p) => screen.add(p.latitude));
    await _settle();
    expect(phone.opened.single?.distanceFilter, 100);

    // Checking in: closer, and both get every position.
    final onDuty = hub
        .watch(LocationNeed.duty)
        .listen((p) => duty.add(p.latitude));
    await _settle();
    expect(phone.opened.length, 2);
    expect(phone.opened.last?.distanceFilter, 10);
    phone.open!.add(_position(24.1));
    await _settle();
    expect(screen, [24.1]);
    expect(duty, [24.1]);

    // A delivery starting or ending while on duty does not restart it.
    final delivery = hub.watch(LocationNeed.delivery).listen((_) {});
    await _settle();
    await delivery.cancel();
    await _settle();
    expect(phone.opened.length, 2);

    // Rest: back to what the screen needs.
    await onDuty.cancel();
    await _settle();
    expect(phone.opened.length, 3);
    expect(phone.opened.last?.distanceFilter, 100);

    // Nobody listening: the phone's GPS is off.
    await idle.cancel();
    await _settle();
    expect(phone.open, isNull);
  });
}
