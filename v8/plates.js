// FleetPro: one bike, all its plates (Bounce task 15, 16 Dec 2026).
// Bikes are moving from the old BLRBD / NCRBD / HYDBD plate to a new KA plate.
// Supabase table vehicle_plate_map (refreshed daily 06:40 IST) holds every plate of a bike
// with its chassis and bike_id. Pages use this helper so that a search on either plate or
// on the chassis (full or last 5+ characters) finds the bike, and lookups by plate read
// every plate of that bike.
//
//   FPPlates.search(q, cfg)        -> index of the vehicles matching a typed text (rpc vehicle_search_plates)
//   FPPlates.resolve(keys, cfg)    -> index of the vehicles of these plates / chassis (rpc vehicle_plates_for,
//                                     falls back to reading vehicle_plate_map directly)
//   FPPlates.filterSet(cfg, redraw) -> fn(q) for client-side filters: returns the index once loaded, else null
//   index: {list, best, of(plateOrChassis), byBike[bike_id], hit(reg, chassis, bike_id)}
//   vehicle: {key, chassis, bike_id, plates[], oldPlate, newPlate, current}
//   cfg: {url, anon, token} or a function returning it.
// Every call fails soft: on any error it returns an empty index and the page keeps its
// plate-only behaviour.
(function (w) {
  'use strict';
  function norm(s) { return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function cfgOf(c) { return typeof c === 'function' ? c() : c; }
  function hdr(c, json) {
    var h = { apikey: c.anon, Authorization: 'Bearer ' + (c.token || c.anon) };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  function inList(arr) {
    return encodeURIComponent('(' + arr.map(function (x) { return '"' + String(x).replace(/"/g, '') + '"'; }).join(',') + ')');
  }
  function uniq(arr) {
    var o = [], s = {};
    arr.forEach(function (x) { if (x != null && x !== '' && !s[x]) { s[x] = 1; o.push(x); } });
    return o;
  }

  function group(rows) {
    var by = {}, list = [];
    (rows || []).forEach(function (r) {
      if (!r || !r.vehicle_key) return;
      var v = by[r.vehicle_key];
      if (!v) {
        v = by[r.vehicle_key] = { key: r.vehicle_key, chassis: r.chassis_number || null,
          bike_id: r.bike_id != null ? r.bike_id : null, plates: [], oldPlate: null, newPlate: null };
        list.push(v);
      }
      if (r.reg_number && v.plates.indexOf(r.reg_number) < 0) v.plates.push(r.reg_number);
      if (r.plate_role === 'old') v.oldPlate = r.reg_number;
      if (r.plate_role === 'new') v.newPlate = r.reg_number;
      if (v.bike_id == null && r.bike_id != null) v.bike_id = r.bike_id;
      if (!v.chassis && r.chassis_number) v.chassis = r.chassis_number;
    });
    list.forEach(function (v) {
      v.current = v.newPlate || v.plates[0] || null;
      // new plate first, then the rest
      v.plates.sort(function (a, b) { return (b === v.newPlate) - (a === v.newPlate); });
    });
    return list;
  }

  function index(list, q) {
    var byPlate = {}, byChassis = {}, byBike = {};
    list.forEach(function (v) {
      v.plates.forEach(function (p) { byPlate[p] = v; });
      if (v.chassis) byChassis[v.chassis] = v;
      if (v.bike_id != null) byBike[v.bike_id] = v;
    });
    var n = norm(q);
    var best = !n ? (list[0] || null)
      : (list.filter(function (v) { return v.plates.indexOf(n) >= 0; })[0]
        || list.filter(function (v) { return v.chassis === n; })[0]
        || list.filter(function (v) { return v.chassis && n.length >= 5 && v.chassis.slice(-n.length) === n; })[0]
        || list[0] || null);
    return {
      list: list, best: best, byPlate: byPlate, byChassis: byChassis, byBike: byBike,
      of: function (x) { var k = norm(x); return byPlate[k] || byChassis[k] || null; },
      hit: function (reg, chassis, bikeId) {
        return !!((reg && byPlate[norm(reg)]) || (chassis && byChassis[norm(chassis)]) ||
          (bikeId != null && bikeId !== '' && byBike[bikeId]));
      }
    };
  }

  async function viaTable(ks, c) {
    var keys = [];
    for (var i = 0; i < ks.length; i += 100) {
      var l = inList(ks.slice(i, i + 100));
      var r = await fetch(c.url + '/rest/v1/vehicle_plate_map?select=vehicle_key&or=(reg_number.in.' + l + ',chassis_number.in.' + l + ')', { headers: hdr(c) });
      if (!r.ok) throw new Error('vehicle_plate_map ' + r.status);
      (await r.json()).forEach(function (x) { keys.push(x.vehicle_key); });
    }
    keys = uniq(keys);
    var rows = [];
    for (var j = 0; j < keys.length; j += 100) {
      var r2 = await fetch(c.url + '/rest/v1/vehicle_plate_map?select=vehicle_key,chassis_number,bike_id,reg_number,plate_role&vehicle_key=in.' + inList(keys.slice(j, j + 100)), { headers: hdr(c) });
      if (!r2.ok) throw new Error('vehicle_plate_map ' + r2.status);
      rows = rows.concat(await r2.json());
    }
    return rows;
  }

  async function resolve(keys, cfg) {
    var c = cfgOf(cfg);
    var ks = uniq((keys || []).map(norm).filter(function (k) { return k.length >= 4; }));
    if (!ks.length || !c) return index([]);
    var rows = null;
    try {
      var r = await fetch(c.url + '/rest/v1/rpc/vehicle_plates_for', { method: 'POST', headers: hdr(c, true), body: JSON.stringify({ p_keys: ks }) });
      if (r.ok) rows = await r.json();
    } catch (_) { rows = null; }
    if (!Array.isArray(rows)) {
      try { rows = await viaTable(ks, c); } catch (_) { rows = []; }
    }
    return index(group(rows), ks.length === 1 ? ks[0] : '');
  }

  async function search(q, cfg) {
    var c = cfgOf(cfg), n = norm(q);
    if (n.length < 4 || !c) return index([]);
    try {
      var r = await fetch(c.url + '/rest/v1/rpc/vehicle_search_plates', { method: 'POST', headers: hdr(c, true), body: JSON.stringify({ p_q: n }) });
      if (!r.ok) return index([]);
      var rows = await r.json();
      if (!Array.isArray(rows) || !rows.length) return index([]);
      // vehicle_search_plates has no bike_id: read it from the map by vehicle_key
      try {
        var keys = uniq(rows.map(function (x) { return x.vehicle_key; }));
        var r2 = await fetch(c.url + '/rest/v1/vehicle_plate_map?select=vehicle_key,bike_id&bike_id=not.is.null&vehicle_key=in.' + inList(keys), { headers: hdr(c) });
        if (r2.ok) {
          var bk = {};
          (await r2.json()).forEach(function (x) { bk[x.vehicle_key] = x.bike_id; });
          rows.forEach(function (x) { x.bike_id = bk[x.vehicle_key] != null ? bk[x.vehicle_key] : null; });
        }
      } catch (_) {}
      return index(group(rows), n);
    } catch (_) { return index([]); }
  }

  // For client-side filters that run on every keystroke: returns the vehicles for q once
  // loaded (cached per text), else null, and calls redraw() when a new result arrives.
  function filterSet(cfg, redraw) {
    var cache = {}, pending = {}, timer = null, waiting = null;
    return function (q) {
      var n = norm(q);
      if (n.length < 4) return null;
      if (cache[n]) return cache[n];
      if (!pending[n]) {
        if (waiting) { clearTimeout(timer); delete pending[waiting]; }
        pending[n] = 1; waiting = n;
        timer = setTimeout(function () {
          waiting = null;
          search(n, cfg).then(function (ix) {
            cache[n] = ix; delete pending[n];
            if (ix.list.length && typeof redraw === 'function') redraw();
          });
        }, 250);
      }
      return null;
    };
  }

  // "KA05AT9312 (was BLRBD02670)" for a vehicle with two plates, else its one plate
  function label(v) {
    if (!v) return '';
    var others = v.plates.filter(function (p) { return p !== v.current; });
    return (v.current || '') + (others.length ? ' (also ' + others.join(', ') + ')' : '');
  }

  w.FPPlates = { norm: norm, search: search, resolve: resolve, filterSet: filterSet, label: label, inList: inList };
})(window);
