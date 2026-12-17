// GPS distance of riders, worked out from the location pings their app sends.
function calculateLocationDistanceKm(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return 0;

  const toRadians = (value) => (value * Math.PI) / 180;
  let previous = null;
  let meters = 0;

  for (const row of rows) {
    const latitude = Number.parseFloat(row.latitude);
    const longitude = Number.parseFloat(row.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;

    const current = { latitude, longitude };
    if (previous) {
      const earthRadiusMeters = 6371000;
      const dLat = toRadians(current.latitude - previous.latitude);
      const dLng = toRadians(current.longitude - previous.longitude);
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRadians(previous.latitude)) *
          Math.cos(toRadians(current.latitude)) *
          Math.sin(dLng / 2) *
          Math.sin(dLng / 2);
      const segmentMeters =
        earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

      // Ignore obvious GPS jumps while keeping normal city delivery movement.
      if (Number.isFinite(segmentMeters) && segmentMeters >= 3 && segmentMeters <= 5000) {
        meters += segmentMeters;
      }
    }
    previous = current;
  }

  return Number((meters / 1000).toFixed(3));
}

// A ping is saved once for every order the rider carries. Keep one copy of
// each, in time order, so a road is not counted once per order.
function uniqueLocationPings(rows) {
  if (!Array.isArray(rows)) return [];
  const time = (row) => {
    const value = new Date(row.created_at).getTime();
    return Number.isFinite(value) ? value : 0;
  };
  const sorted = rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => time(a.row) - time(b.row) || a.index - b.index);
  const seen = new Set();
  const unique = [];
  for (const { row } of sorted) {
    const key = `${time(row)}|${Number.parseFloat(row.latitude)}|${Number.parseFloat(row.longitude)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

function summarizeLocationRows(rows) {
  const safeRows = uniqueLocationPings(rows);
  return {
    points: safeRows.length,
    distance_km: calculateLocationDistanceKm(safeRows),
    started_at: safeRows[0]?.created_at || null,
    updated_at: safeRows[safeRows.length - 1]?.created_at || null,
  };
}

// Fuel entries ([{ riderId, date }]) -> Map "riderId|date" -> GPS km of that rider on that day.
// Read a month at a time, so a long period does not load every ping at once.
const riderDay = (riderId, date) => `${riderId}|${date}`;
async function gpsKmByRiderDay(db, entries) {
  const wanted = new Set(entries.map((e) => riderDay(e.riderId, e.date)));
  const months = new Map();
  for (const e of entries) {
    const key = e.date.slice(0, 7);
    if (!months.has(key)) months.set(key, { riders: new Set(), from: e.date, to: e.date });
    const m = months.get(key);
    m.riders.add(e.riderId);
    if (e.date < m.from) m.from = e.date;
    if (e.date > m.to) m.to = e.date;
  }
  const out = new Map();
  for (const m of months.values()) {
    const ids = [...m.riders];
    let rows = [];
    try {
      [rows] = await db.query(
        `SELECT DISTINCT rider_id, latitude, longitude, created_at, DATE_FORMAT(created_at, '%Y-%m-%d') AS date
         FROM rider_location_logs
         WHERE rider_id IN (${ids.map(() => '?').join(', ')}) AND created_at >= ? AND created_at < ? + INTERVAL 1 DAY`,
        [...ids, m.from, m.to]);
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error; // the table is made by the first ping
    }
    const days = new Map();
    for (const row of rows) {
      const key = riderDay(row.rider_id, row.date);
      if (!wanted.has(key)) continue;
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(row);
    }
    for (const [key, list] of days) out.set(key, summarizeLocationRows(list).distance_km);
  }
  return out;
}

module.exports = { uniqueLocationPings, summarizeLocationRows, gpsKmByRiderDay, riderDay };
