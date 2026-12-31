/* Routing and instruction generation.
 *
 * Routes are never authored by hand. The surveyor draws corridors as a graph of
 * points and connections; this file finds the shortest path through it and then
 * turns that path into the plain sentences a patient reads — comparing the
 * compass bearing of one corridor segment against the next to decide whether
 * that junction is a left, a right, or just more of the same corridor. */
var Graph = (function () {

  /* Cost of moving between floors, expressed in metres-of-walking so it can be
     compared against corridor lengths. Stairs are deliberately expensive: many
     people here are unwell, elderly, or carrying a child, so the router should
     send them to the lift unless the stairs are dramatically shorter.

     A ramp costs what it actually is. Climbing a storey at the gradient these
     are built to is the better part of forty metres of walking, which is why it
     loses to the lift -- but it is forty metres on the flat, so it beats the
     stairs, and that is the right order for the people this is built for. */
  var LIFT_BASE = 12, LIFT_PER_LEVEL = 5;
  var RAMP_BASE = 8, RAMP_PER_LEVEL = 40;
  var STAIR_BASE = 10, STAIR_PER_LEVEL = 45;

  var STEP_LENGTH_M = 0.72;   // an average adult pace
  var WALK_SPEED_MS = 1.1;    // unhurried indoor walking
  var FOLD_FINAL_M = 8;       // a last hop shorter than this becomes "on your left"

  function floorOf(building, id) {
    for (var i = 0; i < building.floors.length; i++) {
      if (building.floors[i].id === id) return building.floors[i];
    }
    return null;
  }

  function byId(building) {
    var m = {};
    building.nodes.forEach(function (n) { m[n.id] = n; });
    return m;
  }

  /* Straight-line distance between two points on the SAME floor, in metres. */
  function metres(building, a, b) {
    var f = floorOf(building, a.floor);
    var scale = (f && f.metresPerUnit) || 75;
    var dx = b.x - a.x, dy = b.y - a.y;
    return Math.sqrt(dx * dx + dy * dy) * scale;
  }

  /* 0 = up the plan, 90 = right, 180 = down, 270 = left. */
  function bearing(a, b) {
    var deg = Math.atan2(b.x - a.x, -(b.y - a.y)) * 180 / Math.PI;
    return (deg + 360) % 360;
  }

  /* Signed change of heading, -180..180. Negative is a left turn. */
  function turnAngle(from, to) {
    return ((to - from + 540) % 360) - 180;
  }

  function classifyTurn(t) {
    var a = Math.abs(t), rightward = t > 0;
    if (a <= 20) return { key: 'straight', icon: '⬆' };
    if (a <= 55) return { key: rightward ? 'slightRight' : 'slightLeft', icon: rightward ? '↗' : '↖' };
    if (a <= 125) return { key: rightward ? 'right' : 'left', icon: rightward ? '➡' : '⬅' };
    if (a <= 160) return { key: rightward ? 'sharpRight' : 'sharpLeft', icon: rightward ? '➡' : '⬅' };
    return { key: 'around', icon: '↩' };
  }

  /* How the two ends of a vertical link agree on what they are. Both ends have
     to be the same thing: a lift on one floor and a staircase on the next is
     not a shaft anyone can travel, and costing it as either would be a lie. */
  function verticalKind(a, b) {
    return (a.kind === b.kind && (a.kind === 'lift' || a.kind === 'ramp'))
      ? a.kind : 'stair';
  }

  function verticalCost(a, b, levels) {
    var kind = verticalKind(a, b);
    if (kind === 'lift') return LIFT_BASE + LIFT_PER_LEVEL * levels;
    if (kind === 'ramp') return RAMP_BASE + RAMP_PER_LEVEL * levels;
    return STAIR_BASE + STAIR_PER_LEVEL * levels;
  }

  /* Adjacency including the implicit vertical links: any two nodes that share
     a shaft id are connected. A shaft is whatever carries people between
     floors in one place -- a lift, a staircase, or the ramp, which is one
     continuous climb drawn in pieces on each floor's plan.

     opts.allow names the ways up a patient will accept -- 'lift', 'ramp',
     'stair' -- and the rest are dropped out of the graph rather than made
     dear. To someone in a chair a flight of stairs is not an expensive route,
     it is a wall, and no amount of weighting says that honestly. */
  function adjacency(building, opts) {
    var allow = opts && opts.allow;
    var staff = !!(opts && opts.staff);
    var nodes = byId(building);
    var adj = {};
    building.nodes.forEach(function (n) { adj[n.id] = []; });

    building.edges.forEach(function (e) {
      var a = nodes[e[0]], b = nodes[e[1]];
      if (!a || !b || a.floor !== b.floor) return;
      /* A corridor the hospital keeps for its own. Unlike the lift gate this
         one is about walking, not riding, so it takes the whole edge out for
         a patient: a corridor you may not walk down is not a corridor you may
         stand in the middle of either. Staff keep it. */
      if (!staff && (a.staffWay || b.staffWay)) return;
      var d = metres(building, a, b);
      adj[a.id].push({ to: b.id, cost: d, vertical: false });
      adj[b.id].push({ to: a.id, cost: d, vertical: false });
    });

    var shafts = {};
    building.nodes.forEach(function (n) {
      if (!n.shaft) return;
      (shafts[n.shaft] = shafts[n.shaft] || []).push(n);
    });

    Object.keys(shafts).forEach(function (key) {
      var group = shafts[key];
      for (var i = 0; i < group.length; i++) {
        for (var j = i + 1; j < group.length; j++) {
          var a = group[i], b = group[j];
          if (a.floor === b.floor) continue;
          var fa = floorOf(building, a.floor), fb = floorOf(building, b.floor);
          if (!fa || !fb) continue;
          if (allow && !allow[verticalKind(a, b)]) continue;
          /* A service lift is for trolleys and goods. Nobody is routed
             through one, staff included, so this gate comes first and takes
             no account of who is walking. */
          if (a.service || b.service) continue;
          /* A lift marked staff is the hospital's, not the public's. Patients
             are never routed through one -- which is the default, so somebody
             who has set nothing is never sent to a door that will not open
             for them. It gates the ride between floors only: walking past a
             staff lift, or through the lobby it stands in, is untouched. */
          if (!staff && (a.staff || b.staff)) continue;
          var levels = Math.abs((fa.level || 0) - (fb.level || 0)) || 1;
          var cost = verticalCost(a, b, levels);
          adj[a.id].push({ to: b.id, cost: cost, vertical: true });
          adj[b.id].push({ to: a.id, cost: cost, vertical: true });
        }
      }
    });

    return adj;
  }

  /* Plain Dijkstra with a linear scan for the next node. The graph is a few
     hundred points at most, so a real priority queue buys nothing. */
  function route(building, fromId, toId, opts) {
    var nodes = byId(building);
    if (!nodes[fromId] || !nodes[toId]) return null;
    if (fromId === toId) return [nodes[fromId]];

    var adj = adjacency(building, opts);
    var dist = {}, prev = {}, done = {};
    building.nodes.forEach(function (n) { dist[n.id] = Infinity; });
    dist[fromId] = 0;

    while (true) {
      var best = null, bestD = Infinity;
      for (var id in dist) {
        if (!done[id] && dist[id] < bestD) { best = id; bestD = dist[id]; }
      }
      if (best === null) break;
      if (best === toId) break;
      done[best] = true;
      (adj[best] || []).forEach(function (link) {
        var nd = bestD + link.cost;
        if (nd < dist[link.to]) { dist[link.to] = nd; prev[link.to] = best; }
      });
    }

    if (dist[toId] === Infinity) return null;
    var path = [], cur = toId;
    while (cur !== undefined) { path.unshift(nodes[cur]); cur = prev[cur]; }
    return path;
  }

  /* Names and landmarks can each carry a Telugu and a Hindi version, entered in
     the survey editor. Without this the app would hand a Telugu-speaking
     patient Telugu verbs wrapped around an English landmark, which is worse
     than useless to the person this whole thing is for. */
  function loc(n, key) {
    var lang = I18N.get();
    if (lang !== 'en' && n[key + '_' + lang]) return n[key + '_' + lang];
    return n[key] || '';
  }

  /* "137 — EEG": the room number the signage uses, and the one thing out of
     several behind that door that the patient asked for. */
  function labelWith(n, label) {
    if (!n) return label || '';
    if (!label) return placeName(n);
    return n.room ? n.room + ' — ' + label : label;
  }

  function placeName(n) {
    if (!n) return '';
    var name = loc(n, 'name');
    if (n.room && name) return n.room + ' — ' + name;
    return name || n.room || 'this point';
  }

  /* What the patient can actually see when they get there. Corridor points are
     bookkeeping — they have no landmark and their names ("Main corridor") mean
     nothing to a stranger, so they deliberately return nothing and the sentence
     that would have quoted them is dropped instead. */
  function landmarkOf(n) {
    if (!n) return '';
    var mark = loc(n, 'landmark');
    if (mark) return mark;
    if (n.kind === 'junction') return '';
    return loc(n, 'name') || n.room || '';
  }

  function floorName(building, floorId) {
    var f = floorOf(building, floorId);
    if (!f) return '';
    return f.label || ((f.level === 0 ? I18N.t('ground') : I18N.t('floor') + ' ' + f.level));
  }

  /* Round to something a person would actually say: exact-ish when it is close,
     to the nearest five once the number gets big enough that precision is fake. */
  function roundNice(v) {
    if (v < 20) return Math.max(1, Math.round(v));
    return Math.round(v / 5) * 5;
  }

  function distanceText(m) {
    return I18N.t('about') + ' ' + roundNice(m) + ' ' + I18N.t('metres') +
           ' (' + roundNice(m / STEP_LENGTH_M) + ' ' + I18N.t('steps') + ')';
  }

  /* Turn a path into the cards the patient swipes through. */
  /* destLabel, when given, is the thing the patient searched for — the one
     service out of several behind the final door. Every card that names the
     destination says that, not whichever service happens to be listed first. */
  function directions(building, path, destLabel) {
    var steps = [];
    if (!path || path.length < 2) return steps;

    var last = path[path.length - 1];
    var n = path.length;

    /* Should the final hop be folded into the arrival card rather than becoming
       its own "turn left" then "you have arrived, one metre later"? */
    var foldFinal = false, arrivalSide = null;
    if (n >= 3 && path[n - 1].floor === path[n - 2].floor && path[n - 2].floor === path[n - 3].floor) {
      var finalLen = metres(building, path[n - 2], path[n - 1]);
      if (finalLen < FOLD_FINAL_M) {
        foldFinal = true;
        var ft = turnAngle(bearing(path[n - 3], path[n - 2]), bearing(path[n - 2], path[n - 1]));
        arrivalSide = ft > 20 ? 'onRight' : (ft < -20 ? 'onLeft' : 'aheadOfYou');
      }
    }

    /* Which way to face is only worth saying when there is something visible to
       face towards, and only when the first move is along a corridor rather
       than straight into a lift. */
    var facing = '';
    if (path[1].floor === path[0].floor) {
      var mark = landmarkOf(path[1]);
      if (mark) facing = I18N.fill('faceToward', mark);
    }

    steps.push({
      kind: 'start',
      icon: '📍',
      title: I18N.t('startAt'),
      detail: placeName(path[0]) + (path[0].landmark ? ' — ' + path[0].landmark : ''),
      meta: facing,
      floor: path[0].floor,
      seg: 0
    });

    var run = 0;        // metres walked since the last card
    var runFrom = 0;    // path index the current straight stretch began at

    for (var i = 1; i < n; i++) {
      var prev = path[i - 1], cur = path[i];

      if (prev.floor !== cur.floor) {
        if (run > 0.5) {
          steps.push(straightCard(run, prev, runFrom, i - 1));
          run = 0;
        }
        var fa = floorOf(building, prev.floor), fb = floorOf(building, cur.floor);
        var up = (fb.level || 0) > (fa.level || 0);
        var by = verticalKind(prev, cur);
        steps.push({
          kind: 'vertical',
          icon: { lift: '🛗', ramp: '♿' }[by] || '🪜',
          title: I18N.t(by + (up ? 'Up' : 'Down')),
          detail: floorName(building, cur.floor),
          meta: '',
          floor: cur.floor,
          seg: i
        });
        runFrom = i;
        continue;
      }

      if (foldFinal && i === n - 1) break;   // the last hop belongs to the arrival card

      run += metres(building, prev, cur);

      var next = path[i + 1];
      if (!next) break;
      if (next.floor !== cur.floor) continue;      // keep walking to the lift door
      if (foldFinal && i === n - 2) continue;      // don't announce the doorway turn twice

      var t = turnAngle(bearing(prev, cur), bearing(cur, next));
      var cls = classifyTurn(t);
      if (cls.key === 'straight') continue;

      steps.push(straightCard(run, cur, runFrom, i));
      run = 0;
      runFrom = i;
      steps.push({
        kind: 'turn',
        icon: cls.icon,
        title: I18N.t(cls.key),
        detail: landmarkOf(cur) ? I18N.fill('atThe', landmarkOf(cur)) : '',
        meta: '',
        floor: cur.floor,
        seg: i,
        corner: i        // the point they are standing on when they turn
      });
    }

    if (run > 0.5) steps.push(straightCard(run, last, runFrom, n - 1));

    steps.push({
      kind: 'arrive',
      icon: '🏁',
      title: I18N.t('arrived'),
      detail: destLabel ? labelWith(last, destLabel) : placeName(last),
      meta: arrivalSide ? I18N.t(arrivalSide) : '',
      floor: last.floor,
      seg: n - 1
    });

    return steps;

    function straightCard(m, towards, from, to) {
      return {
        kind: 'straight',
        icon: '⬆',
        title: I18N.t('straight'),
        detail: landmarkOf(towards) ? I18N.fill('untilYouReach', landmarkOf(towards)) : '',
        meta: distanceText(m),
        metres: m,
        floor: towards.floor,
        seg: to,
        segFrom: from
      };
    }
  }

  function totals(building, path) {
    var m = 0, levels = 0;
    for (var i = 1; i < path.length; i++) {
      if (path[i].floor === path[i - 1].floor) m += metres(building, path[i - 1], path[i]);
      else levels++;
    }
    return {
      metres: Math.round(m),
      paces: Math.round(m / STEP_LENGTH_M),
      minutes: Math.max(1, Math.round((m / WALK_SPEED_MS + levels * 45) / 60)),
      floorChanges: levels
    };
  }

  /* --- search ------------------------------------------------------------ */

  /* "Lift1" and "Lift 1" are the same request. A board prints "Lift 1", a
     person types whichever is quicker, and on a phone keyboard that is
     usually the one without the space. Squashing the separators out of both
     sides makes the two agree. Hyphens, dots and slashes go the same way, so
     "OPD-1" finds "OPD 1". */
  function squash(s) { return s.replace(/[\s\-_.,/()]+/g, ''); }

  function haystack(n) {
    return [n.room || '', n.name || '', n.name_te || '', n.name_hi || '']
      .concat(n.aliases || []).concat(n.services || []).join(' ').toLowerCase();
  }

  function isDestination(n) {
    if (n.kind === 'junction') return false;
    return !!(n.room || n.name);
  }

  /* Somewhere a patient can say they are standing: anything this map can put
     a name to, plus whatever has been forced into the list with canStart.

     The name is the whole requirement. An empty search shows the list entire,
     so a place with nothing written on it is a row a patient cannot read,
     cannot pick, and has to scroll past to reach the handful of landmarks
     anyone actually chooses. Mid-survey there are hundreds of those: the
     detector leaves blank boxes on every floor, and a lift bank drawn car by
     car leaves a dozen more. This used to ask it of rooms only, and a floor of
     nameless lifts went straight to the top of the list. */
  function isStartPoint(n) {
    if (n.canStart) return true;
    return isDestination(n);
  }

  /* Results are hits, not nodes: { node, service }. One room can be several
     things a patient is sent for, and the one they typed is the one they must
     see. Search "EEG" and the answer is "137 — EEG", not "137 — Neurology"
     with EEG buried underneath; search the room number and there is one row
     showing everything behind that door, so nobody arrives expecting a
     different department. */
  /* The OPD board prints the single-digit ground-floor rooms padded -- 08 for
     room 8 -- so that is what a patient reads off the wall and types in. A
     plain substring search on "08" answers 108, 208 and 408 and misses the
     room they are standing in front of the sign for. Drop the padding. */
  function unpad(q) {
    return /^0\d+$/.test(q) ? q.replace(/^0+/, '') : q;
  }

  function search(building, q, filterFn) {
    var pool = building.nodes.filter(filterFn);
    var query = unpad((q || '').trim().toLowerCase());
    if (!query) {
      /* The list you get before typing anything opens on 300-odd rooms in
         number order, which is the right answer for someone who has a room
         number off the board and the wrong one for someone who has just
         walked in. A pinned place sits above that, in the order the pin
         gives. Typing still scores normally: asking for 401 should not be
         answered with the front door. */
      return pool.sort(function (a, b) {
        if ((a.pin || 0) !== (b.pin || 0)) {
          return (a.pin || 1e9) - (b.pin || 1e9);
        }
        return (a.room || a.name || '').localeCompare(b.room || b.name || '');
      }).slice(0, 200).map(function (n) { return { node: n, service: null }; });
    }
    /* The separators can be on either side: a board that prints "Lift 1"
       against someone typing "Lift1", or the reverse. So the retry squashes
       both, and is worth doing whenever anything is left to match on. */
    var loose = squash(query);
    var LOOSE = 1e6;                     // every loose match sorts after every exact one
    var scored = [];
    pool.forEach(function (n) {
      // A service the patient actually asked for wins over the room's own
      // name, and each matching one earns its own row.
      var hitService = false;
      (n.services || []).forEach(function (svc) {
        var at = svc.toLowerCase().indexOf(query);
        if (at >= 0) {
          hitService = true;
          scored.push({ node: n, service: svc, s: at - (at === 0 ? 120 : 0) });
          return;
        }
        if (!loose) return;
        var la = squash(svc.toLowerCase()).indexOf(loose);
        if (la < 0) return;
        hitService = true;
        scored.push({ node: n, service: svc, s: la + LOOSE });
      });
      if (hitService) return;

      var hay = haystack(n);
      var idx = hay.indexOf(query);
      if (idx < 0) {
        // Nothing matched as typed. Try again ignoring the separators, and
        // rank every such match below every exact one, so a loose spelling
        // never pushes aside the thing someone typed out in full.
        if (!loose) return;
        var li = squash(hay).indexOf(loose);
        if (li < 0) return;
        scored.push({ node: n, service: null, s: li + LOOSE });
        return;
      }
      var score = idx;
      if ((n.room || '').toLowerCase().indexOf(query) === 0) score -= 100;
      if ((n.name || '').toLowerCase().indexOf(query) === 0) score -= 50;
      scored.push({ node: n, service: null, s: score });
    });
    /* Equal matches come out in building order rather than whatever order the
       nodes happen to sit in. It hardly showed while every match was a room
       number on one floor; a lift carries the same number on all five, so
       "Lift 8" is five rows that differ only by floor and they may as well
       climb. */
    var level = {};
    (building.floors || []).forEach(function (f) { level[f.id] = f.level || 0; });
    scored.sort(function (a, b) {
      return (a.s - b.s) ||
             ((level[a.node.floor] || 0) - (level[b.node.floor] || 0)) ||
             (a.node.room || '').localeCompare(b.node.room || '') ||
             (a.node.name || '').localeCompare(b.node.name || '');
    });
    return scored.slice(0, 200);
  }

  return {
    metres: metres,
    bearing: bearing,
    turnAngle: turnAngle,
    adjacency: adjacency,
    route: route,
    directions: directions,
    totals: totals,
    search: search,
    isDestination: isDestination,
    isStartPoint: isStartPoint,
    placeName: placeName,
    /* The bare name in the reader's language, without the room number
       placeName puts in front of it. The picker builds its own rows and needs
       the parts, not the finished string. */
    nameOf: function (n) { return n ? loc(n, 'name') : ''; },
    labelWith: labelWith,
    floorName: floorName,
    floorOf: floorOf
  };
})();
