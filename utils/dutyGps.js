// Distance an employee covers on duty, from the points their app sends between check in and Going Home.
// It is kept apart from the rider delivery pings (rider_location_logs), which the fuel figures use.

const MIN_MOVE_M = 25; // a phone lying on a desk drifts by less than this, so it is not movement
const MAX_ACCURACY_M = 100; // a worse fix than this is a guess from a mobile tower
const MAX_SPEED = 45; // metres a second; faster is a GPS jump

function metersBetween(a, b) {
  const rad = (v) => (v * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * The points worth keeping after `last`, each with the metres it adds.
 * Times are in milliseconds. `pauses` ([{ from, to }]) are times off duty: points inside one are dropped,
 * and the way between leaving and coming back is never counted.
 */
function dutyPath(last, points, pauses = []) {
  const kept = [];
  let from = last;
  for (const p of [...points].sort((a, b) => a.at - b.at)) {
    if (p.accuracy > MAX_ACCURACY_M) continue;
    if (from && p.at <= from.at) continue;
    if (pauses.some((x) => p.at >= x.from && p.at < x.to)) continue;
    let meters = 0;
    if (from && !pauses.some((x) => x.from < p.at && x.to > from.at)) {
      meters = metersBetween(from, p);
      if (meters < Math.max(MIN_MOVE_M, Math.min(p.accuracy || 0, 50))) continue;
      if (meters / ((p.at - from.at) / 1000) > MAX_SPEED) continue;
    }
    from = p;
    kept.push({ ...p, meters: Math.round(meters * 10) / 10 });
  }
  return kept;
}

/** Up to `max` points that still show the way: the first, the last, and evenly spaced ones between. */
function samplePath(points, max = 10) {
  if (points.length <= max) return points;
  return Array.from({ length: max }, (_, i) => points[Math.round((i * (points.length - 1)) / (max - 1))]);
}

module.exports = { dutyPath, samplePath, metersBetween };
