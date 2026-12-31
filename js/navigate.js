/* Go mode: the patient-facing flow. Two questions, then one instruction per
   screen with a big arrow. Never more than one thing to read at a time. */
var Picker = (function () {
  var box, input, list, title, close;
  var onPick = null, filter = null;
  /* Both questions share this picker, but they hold different things: the
     destination list is rooms, the start list is only lifts, staircases,
     entrances and landmarks. Advice written for one is wrong in the other, so
     the caller says which wording applies. */
  var emptyKey = 'noMatch', placeholderKey = 'searchPlaceholder';

  function render() {
    var b = Store.get();
    var results = Graph.search(b, input.value, filter);
    list.innerHTML = '';
    if (!results.length) {
      var li = document.createElement('li');
      li.className = 'emptyMsg';
      li.textContent = b.nodes.length ? I18N.t(emptyKey) : I18N.t('nothingYet');
      list.appendChild(li);
      return;
    }
    /* Which labels this search turned up more than once. Lifts carry the same
       number on all five floors; the toilets and the ramps carry the same name
       rather than a number and repeat just as badly. Either way the reader is
       choosing between rows that read alike. */
    function labelOf(n) { return n.room || Graph.nameOf(n) || ''; }
    var shared = {};
    results.forEach(function (h) {
      var k = labelOf(h.node);
      if (k) shared[k] = (shared[k] || 0) + 1;
    });

    results.forEach(function (hit) {
      var n = hit.node;
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';

      var rno = document.createElement('span');
      rno.className = 'rno';
      rno.textContent = n.room || iconFor(n.kind);
      btn.appendChild(rno);

      var nm = document.createElement('span');
      nm.className = 'nm';
      var strong = document.createElement('b');
      var small = document.createElement('small');
      var bits = [Graph.floorName(b, n.floor)];

      if (hit.service) {
        // They asked for this one thing, so it is the heading. What else is
        // behind the same door is worth knowing on arrival, not before.
        strong.textContent = hit.service;
      } else {
        // Reached by room number or name: show everything behind that door, so
        // nobody walks off expecting the only thing they happened to read.
        if (n.services && n.services.length > 1) bits.push(n.services.join(' · '));
        else if (n.aliases && n.aliases.length) bits.push(n.aliases.join(', '));
        var nmLoc = Graph.nameOf(n);
        if (nmLoc) bits.splice(1, 0, nmLoc);
        /* The heading is whatever tells this row apart from the others. A room
           number belongs to one door, so its name is the heading and the floor
           is context underneath. A lift number belongs to five -- one per floor
           -- so there the floor IS the choice being made and it leads, with the
           lobby name, where there is one, dropping underneath. */
        var repeats = shared[labelOf(n)] > 1;
        strong.textContent = repeats ? bits.shift() : (nmLoc || bits.shift());
        if (!repeats && nmLoc) bits.splice(bits.indexOf(nmLoc), 1);
      }
      small.textContent = bits.join(' · ');
      nm.appendChild(strong);
      nm.appendChild(small);
      btn.appendChild(nm);

      btn.addEventListener('click', function () {
        var fn = onPick;
        hide();
        if (fn) fn(n, hit.service || null);
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
  }

  function iconFor(kind) {
    return { lift: '🛗', stair: '🪜', ramp: '♿', entrance: '🚪', toilet: '🚻', counter: '🧾', landmark: '📌' }[kind] || '📍';
  }

  function hide() {
    box.hidden = true;
    onPick = null;
    input.blur();
  }

  return {
    init: function () {
      box = document.getElementById('picker');
      input = document.getElementById('pickerInput');
      list = document.getElementById('pickerList');
      title = document.getElementById('pickerTitle');
      close = document.getElementById('pickerClose');
      close.addEventListener('click', hide);
      input.addEventListener('input', render);

      /* Enter takes the top row. Typing a room number and pressing enter is
         what everyone does -- the number is the most exact thing anyone can
         tell this app about where they mean -- and until now it did nothing at
         all, on a laptop or on a phone's search key, and the number had to be
         tapped as well as typed. It clicks the row rather than calling the
         handler directly, so there is one path in and no second copy of what
         picking a place means. */
      input.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Enter' && ev.keyCode !== 13) return;
        ev.preventDefault();
        var first = list.querySelector('li button');
        if (first) first.click();
      });
      box.addEventListener('click', function (ev) { if (ev.target === box) hide(); });
    },
    open: function (opts) {
      onPick = opts.onPick;
      filter = opts.filter;
      emptyKey = opts.emptyKey || 'noMatch';
      placeholderKey = opts.placeholderKey || 'searchPlaceholder';
      title.textContent = opts.title;
      input.value = '';
      input.placeholder = I18N.t(placeholderKey);
      box.hidden = false;
      render();
      /* Focus straight away, phone included, so the keyboard is up and the
         field is live the moment the question appears.

         This used to hold back on touch, because the sheet rose from the
         bottom and the keyboard buried the list under it -- one extra tap was
         the lesser evil. The sheet opens from the top now, so the keyboard
         takes the tail of the list and nothing else, and holding back just
         costs a tap on a screen someone opened in order to type.

         Synchronously, and not in a timeout: this runs inside the tap that
         opened the picker, and a phone only raises its keyboard for a focus
         it can still trace back to something the user did. */
      input.focus();
    },
    hide: hide
  };
})();

var Nav = (function () {
  var sheet, wayBtn, whoBtn;
  var startId = null, destId = null;
  var destService = null;     // the one of several behind that door they asked for
  var path = null, steps = null, idx = 0;

  /* How the patient will change floors. Each choice is the ways up it will
     accept: the lift, the stairs, or the ramp. Each one names the way it is
     called after -- a null here would mean "no restriction", and since a lift
     costs a tenth of what a staircase does per floor, every route under it
     would come back by lift and the switch would look broken.

     The third one used to be Wheelchair and meant step-free, lift or ramp
     whichever was shorter -- which in practice was always the lift, so it
     never once sent anybody up the ramp. Naming it after the ramp says what
     it does. A wheelchair user still has two step-free ways up, and now picks
     between them rather than being given one.

     Remembered once set, because someone who travels one of these ways
     travels it every visit and should not have to say so twice. A setting
     saved as the old 'chair' is not one of these three, so loadWay drops it
     back to the lift: still step-free, and the shorter of the two. */
  var WAY_KEY = 'wayfinder-way';
  var WAYS = [
    { id: 'lift',  icon: '🛗', allow: { lift: true } },
    { id: 'steps', icon: '🪜', allow: { stair: true } },
    { id: 'ramp',  icon: '♿', allow: { ramp: true } }
  ];
  /* Who is walking. The hospital's lifts are not the public's: the ones by
     the north stair are staff lifts, and a patient sent to one stands in
     front of a door that will not open. Patient is the default and the
     safe answer -- somebody who has set nothing is never routed through a
     staff lift -- and a doctor sets this once and it is remembered.

     It gates the ride between floors only. Nobody is stopped from walking
     past a staff lift or through the lobby it stands in. */
  var WHO_KEY = 'wayfinder-who';
  var isStaff = false;

  var way = 'lift';
  var wayDenied = false;          // asked one way, and there was no route that way

  function wayOf(id) {
    for (var i = 0; i < WAYS.length; i++) if (WAYS[i].id === id) return WAYS[i];
    return WAYS[0];
  }

  function nextWay(id) {
    for (var i = 0; i < WAYS.length; i++) if (WAYS[i].id === id) return WAYS[(i + 1) % WAYS.length];
    return WAYS[0];
  }

  function loadWho() {
    try { isStaff = localStorage.getItem(WHO_KEY) === 'staff'; } catch (e) { isStaff = false; }
  }

  function setWho(staff) {
    if (!!staff === isStaff) return;
    isStaff = !!staff;
    try { localStorage.setItem(WHO_KEY, isStaff ? 'staff' : 'patient'); } catch (e) {}
    syncWhoBtn();
    if (!(steps && steps.length)) return;
    // Same bargain as the way up: re-plan from where they stand, not from
    // the top of the walk.
    var before = pathSig();
    var note = rerouteFromHere();
    if (note === null) computeRoute();
    /* Half the time this changes nothing, and it is not a fault when it
       doesn't: on one floor no lift or stair is involved at all, by ramp
       there are no staff-only ramps to unlock, and across floors the
       patient's way is often already the shortest. Switching and watching
       the screen sit still reads as broken, so say that it is the answer. */
    if (pathSig() === before) App.toast(I18N.t('sameWay'));
    else App.toast(I18N.t(isStaff ? 'who_staff' : 'who_patient'));
  }

  /* Enough of a route to tell whether re-planning actually moved it. */
  function pathSig() {
    return path ? path.map(function (n) { return n.id; }).join('>') : '';
  }

  function syncWhoBtn() {
    if (!whoBtn) return;
    whoBtn.innerHTML = '';
    whoBtn.classList.toggle('staff', isStaff);
    var ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = isStaff ? '🩺' : '🧍';
    var label = document.createElement('b');
    label.textContent = I18N.t(isStaff ? 'who_staff' : 'who_patient');
    whoBtn.appendChild(ico);
    whoBtn.appendChild(label);
    whoBtn.title = I18N.t('whoAmI');
    whoBtn.setAttribute('aria-label', I18N.t('whoAmI') + ': ' + label.textContent);
    whoBtn.setAttribute('aria-pressed', isStaff ? 'true' : 'false');
  }

  function loadWay() {
    var saved = null;
    try { saved = localStorage.getItem(WAY_KEY); } catch (e) {}
    way = (saved && wayOf(saved).id === saved) ? saved : 'lift';
  }

  function setWay(id) {
    if (wayOf(id).id === way) return;
    way = wayOf(id).id;
    try { localStorage.setItem(WAY_KEY, way); } catch (e) {}
    syncWayBtn();
    // A route already on screen was worked out under the old answer, so it is
    // no longer the answer to the question being asked.
    if (!(steps && steps.length)) return;
    var note = rerouteFromHere();
    if (note === null) computeRoute();      // still at the start: plan the whole walk
    else if (note) App.toast(note);
  }

  /* Switching the way up partway along used to start the walk again from its
     first card, which is no use to somebody already standing in a corridor
     halfway down it: they would be told to go back to the room they set off
     from. The app cannot know where they are, so the card they are looking at
     is the best stand-in -- plan the rest of the walk from the point that card
     ends at, keep the part already walked on the front of it, and leave them
     on the card covering where they stand, so the numbering runs on instead of
     dropping back to one.

     Returns the line to flash up, or null to say it did nothing and the whole
     walk should be planned again. */
  function rerouteFromHere() {
    var here = steps[idx] ? steps[idx].seg : 0;
    if (!here) return null;                        // on the first card: nothing walked yet
    var nowBy = I18N.fill('nowBy', I18N.t('way_' + way));
    if (here >= path.length - 1) return nowBy;     // on the arrival card: nothing left to plan

    var allow = wayOf(way).allow;
    var tail = Graph.route(b(), path[here].id, destId, { allow: allow, staff: isStaff });
    var denied = false;
    if (!tail && allow) {
      // Same bargain as at the start: show the one way on there is, and say
      // plainly that it is not the way they just asked for.
      tail = Graph.route(b(), path[here].id, destId, { staff: isStaff });
      denied = !!tail;
    }
    if (!tail) return nowBy;                       // no way on at all; leave the walk alone

    path = path.slice(0, here).concat(tail);
    wayDenied = denied;
    steps = Graph.directions(b(), path, destService);
    /* Which card they are now standing on. A straight run and the turn at the
       end of it carry the same path index -- the run finishes where the turn
       happens -- so "the first card at or past here" lands on the run, and
       they get told to walk a stretch they have just walked. A run ending at
       or before where they stand is behind them; a turn, a lift or an arrival
       AT where they stand is the next thing they do. */
    idx = steps.length - 1;
    for (var i = 0; i < steps.length; i++) {
      var ahead = steps[i].kind === 'straight' ? steps[i].seg > here : steps[i].seg >= here;
      if (ahead) { idx = i; break; }
    }
    showStep();
    return denied ? I18N.t('noSuchWay') : nowBy;
  }

  /* The way up rides on the map rather than in the sheet: it is one tap, it is
     wanted as often mid-route as before starting, and the sheet is already two
     questions and an answer tall on a phone.

     What it shows is what is chosen, never what tapping would choose. A
     control that displays the thing it is about to become is the oldest way
     there is to get someone to pick the opposite of what they wanted. */
  function syncWayBtn() {
    if (!wayBtn) return;
    var w = wayOf(way);
    wayBtn.innerHTML = '';
    var ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = w.icon;
    var label = document.createElement('b');
    label.textContent = I18N.t('way_' + w.id);
    wayBtn.appendChild(ico);
    wayBtn.appendChild(label);
    wayBtn.title = I18N.t('howUp');
    wayBtn.setAttribute('aria-label', I18N.t('howUp') + ': ' + I18N.t('way_' + w.id));
  }

  function b() { return Store.get(); }

  function node(id) { return id ? Store.node(id) : null; }

  function reset() {
    path = null; steps = null; idx = 0;
    MapView.setRoute(null, 0, null);
    render();
  }

  function clearAll() {
    startId = null; destId = null; destService = null;
    reset();
  }

  function setStart(id) { startId = id; path = null; steps = null; render(); focusNode(id); }
  function setDest(id, service) {
    destId = id;
    destService = service || null;
    path = null; steps = null;
    render();
    focusNode(id);
  }

  function focusNode(id) {
    var n = node(id);
    if (n) MapView.setFloor(n.floor);
    MapView.setRoute(path, 0, { start: startId, end: destId });
  }

  function computeRoute() {
    if (!startId || !destId) return;
    if (startId === destId) { App.toast(I18N.t('samePlace')); return; }
    wayDenied = false;
    var allow = wayOf(way).allow;
    path = Graph.route(b(), startId, destId, { allow: allow, staff: isStaff });
    if (!path && allow) {
      /* There is no way there the way they asked. Saying "no path" would be a
         half-truth and leaves them nowhere; show the one route there is and
         say plainly that it is not the way they chose, so it is their call. */
      path = Graph.route(b(), startId, destId, { staff: isStaff });
      wayDenied = !!path;
      if (path) App.toast(I18N.t('noSuchWay'));
    }
    if (!path) { App.toast(I18N.t('noRoute')); return; }
    steps = Graph.directions(b(), path, destService);
    idx = 0;
    showStep(true);
  }

  /* What on the map this card is talking about. A straight run is a stretch
     and says where it began; everything else is the single hop it names. A
     turn is neither -- it happens at one point, so it names that point and
     the map marks it rather than lighting a length of corridor. */
  function legOf(step) {
    if (!step) return 0;
    if (step.kind === 'turn') return { turnAt: step.corner };
    return { from: step.segFrom, to: step.seg };
  }

  function showStep(fresh) {
    stopSpeaking();        // do not read one card over the top of another
    var step = steps[idx];
    // A new route points the map the way the walk starts, so the patient is at
    // the bottom of it looking forward. Stepping through does not keep turning
    // it: a map that spins under you is worse than one that is slightly off.
    if (fresh) MapView.orientToStart(path);
    var moved = step && step.floor ? MapView.setFloor(step.floor, true) : false;
    MapView.setRoute(path, legOf(step), { start: startId, end: destId });
    render();
    App.renderFloorStrip();
    // Frame this floor's leg of the walk once the sheet has taken its height.
    // A view they set themselves is left alone unless this is a new route or
    // the walk has just moved to another floor.
    requestAnimationFrame(function () { MapView.fitRoute(fresh || moved); });
    // With the voice on, every card speaks itself as it arrives -- that is
    // the whole point of the switch.
    if (speakOn) speakCurrent();
  }

  /* ---------- reading a step out loud ----------

     A speaker on the step card, for somebody who cannot read the screen. It
     is a switch, not a trigger: one press turns the voice on and every card
     from then on is read as it comes, until it is pressed again. Pressing it
     for each turn is exactly the thing somebody who cannot see the screen
     cannot easily do -- they would have to find the button again every time.

     The setting is remembered, like the way up. Somebody who needs the voice
     needs it on every visit and should not have to switch it on twice.

     This button was here once and was taken out for being in the way -- it sat
     between Back and Next and took a fifth of the row from the two buttons
     everybody presses. That was the right call for the button it was and the
     wrong call for the people who needed it. It is back beside the
     instruction instead, where it costs Back and Next nothing.

     The other reason it went was that these phones mostly carry an English
     voice and no other, so Telugu and Hindi went unspoken. That part is still
     true and cannot be fixed from here: the phone is asked for a voice in the
     chosen language, and where there is none it reads in whatever voice it
     has rather than staying silent. Where the phone cannot speak at all the
     button is not drawn, so nobody presses a dead control. */

  var SPEAK_KEY = 'wayfinder-speak';
  var speakOn = false;
  var speakBtn = null;

  function loadSpeak() {
    try { speakOn = localStorage.getItem(SPEAK_KEY) === '1'; } catch (e) { speakOn = false; }
  }

  function setSpeak(on) {
    speakOn = !!on;
    try { localStorage.setItem(SPEAK_KEY, speakOn ? '1' : '0'); } catch (e) {}
    syncSpeakBtn();
    // Turning it on reads the card they are on, so the press is answered at
    // once rather than staying silent until the next one.
    if (speakOn) speakCurrent(); else stopSpeaking();
  }

  function syncSpeakBtn() {
    if (!speakBtn) return;
    speakBtn.classList.toggle('on', speakOn);
    var label = I18N.t(speakOn ? 'voiceOff' : 'voiceOn');
    speakBtn.title = label;
    speakBtn.setAttribute('aria-label', label);
    speakBtn.setAttribute('aria-pressed', speakOn ? 'true' : 'false');
  }

  function canSpeak() {
    return typeof window !== 'undefined' &&
           'speechSynthesis' in window &&
           typeof window.SpeechSynthesisUtterance === 'function';
  }

  function voiceFor(lang) {
    var want = String(lang || '').toLowerCase();
    var voices = [];
    try { voices = speechSynthesis.getVoices() || []; } catch (e) { return null; }
    // getVoices is empty until the phone has loaded them, which is fine --
    // with no voice named, it uses its default for the language.
    var exact = null, base = null, head = want.split('-')[0];
    for (var i = 0; i < voices.length; i++) {
      var vl = String(voices[i].lang || '').toLowerCase().replace('_', '-');
      if (vl === want && !exact) exact = voices[i];
      if (vl.indexOf(head) === 0 && !base) base = voices[i];
    }
    return exact || base || null;
  }

  function stopSpeaking() {
    if (!canSpeak()) return;
    try { speechSynthesis.cancel(); } catch (e) { /* nothing to stop */ }
  }

  function speakCurrent() {
    if (!steps || !steps[idx] || !canSpeak()) return;
    var s = steps[idx];
    var text = [s.title, s.meta, s.detail].filter(Boolean).join('. ');
    if (!text) return;
    stopSpeaking();              // never read one card over another
    try {
      var u = new SpeechSynthesisUtterance(text);
      u.lang = I18N.speechLang();
      var v = voiceFor(u.lang);
      if (v) u.voice = v;
      u.rate = 0.92;
      speechSynthesis.speak(u);
    } catch (err) { /* no voices installed; the text is on screen anyway */ }
  }

  /* ---------- rendering ---------- */

  function render() {
    syncWayBtn();
    syncWhoBtn();
    sheet.innerHTML = '';
    if (steps && steps.length) renderStep();
    else renderChooser();
  }

  function bigPick(labelKey, chosen, placeholderKey, icon, handler, label) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bigPick' + (chosen ? ' filled' : '');
    var ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = icon;
    var txt = document.createElement('span');
    txt.className = 'txt';
    var strong = document.createElement('b');
    var small = document.createElement('small');
    if (chosen) {
      strong.textContent = label ? Graph.labelWith(chosen, label) : Graph.placeName(chosen);
      small.textContent = Graph.floorName(b(), chosen.floor);
    } else {
      strong.textContent = I18N.t(labelKey);
      small.textContent = I18N.t(placeholderKey);
    }
    txt.appendChild(strong); txt.appendChild(small);
    btn.appendChild(ico); btn.appendChild(txt);
    btn.addEventListener('click', handler);
    return btn;
  }

  function renderChooser() {
    sheet.appendChild(bigPick('whereAreYou', node(startId), 'tapToChoose', '🧍', function () {
      Picker.open({
        title: I18N.t('whereAreYou'),
        filter: Graph.isStartPoint,
        emptyKey: 'noMatchStart',
        placeholderKey: 'startPlaceholder',
        onPick: function (n) { setStart(n.id); }
      });
    }));

    sheet.appendChild(bigPick('whereTo', node(destId), 'tapToChoose', '🎯', function () {
      Picker.open({
        title: I18N.t('whereTo'),
        filter: Graph.isDestination,
        onPick: function (n, service) { setDest(n.id, service); }
      });
    }, destService));

    var go = document.createElement('button');
    go.type = 'button';
    go.className = 'primary go';
    go.textContent = I18N.t('showWay');
    go.disabled = !(startId && destId);
    go.addEventListener('click', computeRoute);
    sheet.appendChild(go);
  }

  function renderStep() {
    var s = steps[idx];
    var t = Graph.totals(b(), path);

    if (wayDenied) {
      var warn = document.createElement('p');
      warn.className = 'routeWarn';
      warn.textContent = I18N.t('noSuchWay');
      sheet.appendChild(warn);
    }

    var head = document.createElement('div');
    head.className = 'routeHead';
    var small = document.createElement('small');
    small.textContent = I18N.t('step') + ' ' + (idx + 1) + ' ' + I18N.t('of') + ' ' + steps.length +
      ' · ' + I18N.t('totalWalk') + ' ' + t.metres + ' ' + I18N.t('metres');
    var again = document.createElement('button');
    again.type = 'button';
    again.className = 'linkBtn';
    again.textContent = I18N.t('startOver');
    again.addEventListener('click', clearAll);
    head.appendChild(small); head.appendChild(again);
    sheet.appendChild(head);

    var card = document.createElement('div');
    card.className = 'stepCard';
    var arrow = document.createElement('div');
    arrow.className = 'stepArrow';
    arrow.textContent = s.icon;
    var body = document.createElement('div');
    body.className = 'stepBody';
    var h3 = document.createElement('h3');
    h3.textContent = s.title;
    body.appendChild(h3);
    if (s.detail) {
      var p = document.createElement('p');
      p.textContent = s.detail;
      body.appendChild(p);
    }
    if (s.meta) {
      var meta = document.createElement('div');
      meta.className = 'stepMeta';
      meta.textContent = s.meta;
      body.appendChild(meta);
    }
    card.appendChild(arrow); card.appendChild(body);
    speakBtn = null;
    if (canSpeak()) {
      speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'speakBtn';
      speakBtn.textContent = '🔊';
      speakBtn.addEventListener('click', function () { setSpeak(!speakOn); });
      syncSpeakBtn();
      card.appendChild(speakBtn);
    }
    sheet.appendChild(card);

    var bar = document.createElement('div');
    bar.className = 'progress';
    for (var i = 0; i < steps.length; i++) {
      var seg = document.createElement('i');
      if (i <= idx) seg.className = 'done';
      bar.appendChild(seg);
    }
    sheet.appendChild(bar);

    var nav = document.createElement('div');
    nav.className = 'stepNav';

    var back = document.createElement('button');
    back.type = 'button';
    back.className = 'sec';
    back.textContent = '‹ ' + I18N.t('back');
    back.disabled = idx === 0;
    back.addEventListener('click', function () { if (idx > 0) { idx--; showStep(); } });

    var next = document.createElement('button');
    next.type = 'button';
    next.className = 'primary';
    next.textContent = I18N.t('next') + ' ›';
    next.disabled = idx >= steps.length - 1;
    next.addEventListener('click', function () { if (idx < steps.length - 1) { idx++; showStep(); } });

    nav.appendChild(back); nav.appendChild(next);
    sheet.appendChild(nav);
  }

  return {
    init: function () {
      sheet = document.getElementById('sheet');
      wayBtn = document.getElementById('wayBtn');
      loadWay();
      loadWho();
      loadSpeak();
      if (wayBtn) wayBtn.addEventListener('click', function () { setWay(nextWay(way).id); });
      whoBtn = document.getElementById('whoBtn');
      if (whoBtn) whoBtn.addEventListener('click', function () { setWho(!isStaff); });
      syncWhoBtn();
      syncWayBtn();
      Picker.init();
    },
    /* Say the walk again in the language just chosen.

       A card carries its words, not its keys: Graph.directions resolves every
       phrase through I18N once, when the route is worked out, and stores the
       finished sentence on the step. Re-drawing the sheet therefore redraws
       the same old sentences, which is why switching language mid-route left
       the directions in the language they were planned in.

       The path has not changed, so building the cards again off the same path
       gives the same cards with new words, and their place in the walk is
       untouched. */
    relabel: function () {
      if (!path || !steps || !steps.length) return;
      var at = idx;
      steps = Graph.directions(b(), path, destService);
      idx = Math.min(at, steps.length - 1);
      render();
      // With the voice on, the step they are standing on says itself again in
      // the new language, rather than waiting for the next turn to change.
      if (speakOn) speakCurrent();
    },

    render: render,
    reset: reset,
    clearAll: clearAll,
    setStart: setStart,
    setDest: setDest,
    /* Tapping a room on the map in Go mode is a shortcut for choosing it. */
    tapNode: function (n) {
      if (!startId) { setStart(n.id); return; }
      if (Graph.isDestination(n)) setDest(n.id);
    },
    hasRoute: function () { return !!steps; },
    /* Survey mode blanks the map; put the route back when we come out of it. */
    refreshMap: function () {
      MapView.setRoute(path, steps ? legOf(steps[idx]) : 0,
                       (startId || destId) ? { start: startId, end: destId } : null);
    },
    routeFloors: function () {
      if (!path) return {};
      var m = {};
      path.forEach(function (n) { m[n.floor] = true; });
      return m;
    }
  };
})();
