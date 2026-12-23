/* ============================================================
   MARY — portfolio voice widget (brain + voice)
   ------------------------------------------------------------
   MARY converses for real: her REPLY TEXT comes from the server brain
   (POST /ask, a small instruct LLM in her persona — handles typos, improvises,
   refuses medical advice), and her VOICE comes from POST /say (the cloned
   voice). No valuable logic ships to the browser; the brain + knowledge live
   server-side.

   Cold-start handling: Modal scales to zero, so a cold call can be slow or get
   redirected. We (a) WARM on view (fired from index.html when the MARY section
   appears), (b) show a "waking up" state, and (c) RETRY once after a short wait
   if the first call fails cold.

   Config: window.MARY_CFG = { base, token } (set in index.html).
   ============================================================ */

(function () {
  'use strict';

  var CFG = window.MARY_CFG || {};
  var BASE = (CFG.base || '').replace(/\/+$/, '');
  var TOKEN = CFG.token || '';

  if (!BASE) { console.warn('[Mary] MARY_CFG.base not set; widget disabled.'); return; }

  var voiceWarmed = false, voiceWarming = false;   // cheap T4 voice worker
  var bothWarmed = false, bothWarming = false;     // voice + A100 brain
  var currentAudio = null;
  var audioUnlocked = false;

  // ---- Warming strategy ---------------------------------------------------
  // On VIEW we warm ONLY the cheap voice (warmVoice): the greeting + every broad
  // question are server-side ANCHORS with no brain call, so the voice is all
  // that's needed to answer instantly — and warming the expensive A100 brain on
  // every page view would cost real money for visitors who never open the panel.
  // On OPEN (intent to converse) we warm BOTH, so the A100 is ready just-in-time
  // for a possible off-anchor follow-up.
  function warmVoice() {
    if (voiceWarmed || voiceWarming || bothWarmed) return;
    voiceWarming = true;
    fetch(BASE + '/warm?voice=1', { method: 'GET' })
      .then(function () { voiceWarmed = true; voiceWarming = false; })
      .catch(function () { voiceWarming = false; });
  }
  function warmAll() {
    if (bothWarmed || bothWarming) return;
    bothWarming = true;
    fetch(BASE + '/warm', { method: 'GET' })
      .then(function () { bothWarmed = true; voiceWarmed = true; bothWarming = false; })
      .catch(function () { bothWarming = false; });
  }
  window.MARY_WARM = warmVoice;   // index.html calls this when MARY scrolls into view

  // ---- Job pattern: POST to spawn, then poll /result ----------------------
  // Every call is a SIMPLE request (text/plain + token in body) so there's no
  // CORS preflight, and each HTTP hop is fast — so we never hit Modal's 150s
  // window that was triggering the 303 that killed the voice. A cold GPU just
  // means we poll a few more times (with a 'waking up' state), not a failure.
  function post(path, body) {
    var withToken = Object.assign({ token: TOKEN }, body);
    return fetch(BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(withToken)
    }).then(function (res) {
      if (!res.ok) throw new Error(path + ' ' + res.status);
      return res.json();
    });
  }

  // Submit a job and resolve with the finished result object. Polls /result
  // every POLL_MS up to POLL_MAX tries (covers a cold A100/14B start).
  // The server's /result LONG-POLLS (holds the connection ~25s and returns the
  // instant the job finishes), so a successful poll comes back as soon as MARY is
  // ready — not on a fixed tick. POLL_MS is just the gap before RE-polling after a
  // 'pending' return, so keep it short. POLL_MAX * ~25s long-poll comfortably
  // covers even a cold A100+14B first call.
  var POLL_MS = 300, POLL_MAX = 12;

  // Poll /result for a spawned job until it's done. Resolves with the result
  // object. Shared by voice (/say) and the brain (/ask) paths.
  function pollResult(id, kind) {
    return new Promise(function (resolve, reject) {
      var n = 0;
      (function poll() {
        n++;
        fetch(BASE + '/result/' + encodeURIComponent(id) + '?kind=' + kind)
          .then(function (r) { return r.json(); })
          .then(function (out) {
            if (out && out.status === 'done') return resolve(out);
            if (n >= POLL_MAX) return reject(new Error('timeout'));
            setTimeout(poll, POLL_MS);
          })
          .catch(function () {
            if (n >= POLL_MAX) return reject(new Error('poll failed'));
            setTimeout(poll, POLL_MS);
          });
      })();
    });
  }

  // Submit a job and resolve with the finished result (or an inline `done`).
  function submitJob(path, body, kind) {
    return post(path, body).then(function (data) {
      if (data && data.done) return data;            // inline answer, no poll
      if (!data || !data.job_id) throw new Error('no job_id');
      return pollResult(data.job_id, kind);
    });
  }

  function b64ToBlob(b64, mime) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'audio/wav' });
  }

  // ---- Voice: spawn /say, poll, then play ---------------------------------
  function speak(text) {
    return submitJob('/say', { text: text }, 'say')
      .then(function (data) {
        if (!data || !data.audio_b64) throw new Error('no audio');
        var blob = b64ToBlob(data.audio_b64, data.mime);
        stopAudio();
        var url = URL.createObjectURL(blob);
        var a = new Audio(url);
        a.onended = function () { URL.revokeObjectURL(url); setTalking(false); };
        currentAudio = a;
        setTalking(true);
        return a.play().catch(function (e) {
          setTalking(false);
          setStatus('Tap anywhere to let Mary speak.');
          armAudioUnlock();
          console.warn('[Mary] autoplay blocked:', e && e.message);
        });
      })
      .catch(function (e) {
        setTalking(false);
        console.warn('[Mary] voice error:', e && e.message);
      });
  }

  // Browsers need a gesture before audio can play. Arm a one-time unlock so the
  // next tap anywhere lets her voice through.
  function armAudioUnlock() {
    if (audioUnlocked) return;
    var unlock = function () {
      audioUnlocked = true;
      document.removeEventListener('pointerdown', unlock);
      setStatus('');
    };
    document.addEventListener('pointerdown', unlock, { once: true });
  }

  function stopAudio() {
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} currentAudio = null; }
    setTalking(false);
  }

  // ---- Brain: spawn /ask, poll, then speak the reply ----------------------
  // How long we wait for the live brain reply before speaking the server's
  // in-character FALLBACK line, so a cold brain never leaves the user hanging.
  // The real reply still plays when it lands (even after the fallback).
  var BRAIN_DEADLINE_MS = 7000;

  var HISTORY_MAX = 6;  // keep the last few turns (server also caps/sanitizes)

  // Record a finished exchange: push the turns, cap, and refresh the chips to
  // follow-ups relevant to what was just asked. The holding/fallback line is NOT
  // recorded as a real answer — only the genuine reply is.
  function recordExchange(question, reply) {
    history.push({ role: 'user', content: question });
    history.push({ role: 'assistant', content: reply });
    if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);
    askedChips[(question || '').toLowerCase()] = true;
    updateChips(question);
  }

  function ask(question) {
    setThinking(true);
    post('/ask', { question: question, history: history })
      .then(function (data) {
        // Inline answer (anchor match or medical/emergency deflection) — speak it.
        if (data && data.done) {
          setThinking(false);
          var r = data.reply || "Say that again?";
          addLine('mary', r);
          speak(r);
          recordExchange(question, r);
          return;
        }
        if (!data || !data.job_id) throw new Error('no job_id');

        // Generative path. Arm a fallback: if the live reply misses the deadline,
        // speak the server's holding line so there's no dead air on a cold brain.
        var answered = false;
        var fallbackSpoken = false;
        var fallback = data.fallback;
        var fbTimer = fallback ? setTimeout(function () {
          if (answered) return;
          fallbackSpoken = true;
          setThinking(false);
          addLine('mary', fallback);
          speak(fallback);
        }, BRAIN_DEADLINE_MS) : null;

        // Poll for the real reply; speak it whenever it arrives.
        pollResult(data.job_id, 'ask')
          .then(function (out) {
            answered = true;
            if (fbTimer) clearTimeout(fbTimer);
            setThinking(false);
            var reply = (out && out.reply) || "Say that again?";
            addLine('mary', reply);
            // If the fallback is still playing, stop it so the real answer leads.
            if (fallbackSpoken) stopAudio();
            speak(reply);
            recordExchange(question, reply);
          })
          .catch(function (e) {
            answered = true;
            if (fbTimer) clearTimeout(fbTimer);
            setThinking(false);
            if (!fallbackSpoken) {
              var line = fallback || "Still warming up on my end. Give me a few seconds and ask again.";
              addLine('mary', line);
              speak(line);
            }
            console.warn('[Mary] brain error:', e && e.message);
          });
      })
      .catch(function (e) {
        setThinking(false);
        addLine('mary', "Still warming up on my end. Give me a few seconds and ask again.");
        console.warn('[Mary] ask error:', e && e.message);
      });
  }

  // ---- Speech recognition (optional; typing always works) -----------------
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recog = null, listening = false;
  function startListening() {
    if (!SR) { addLine('sys', 'Voice input is not supported here — type to me instead.'); return; }
    if (listening) return;
    recog = new SR(); recog.lang = 'en-GB'; recog.interimResults = false; recog.maxAlternatives = 1;
    recog.onresult = function (e) { var said = e.results[0][0].transcript; addLine('you', said); ask(said); };
    recog.onend = function () { listening = false; setMicActive(false); };
    recog.onerror = function () { listening = false; setMicActive(false); };
    try { recog.start(); listening = true; setMicActive(true); } catch (e) {}
  }
  function stopListening() { if (recog && listening) { try { recog.stop(); } catch (e) {} } }

  // ---- UI ------------------------------------------------------------------
  var root, panel, log, micBtn, launcher, statusEl, chipsEl;

  // Opening chips (Luke spec 5): identity, creators, direction, and one that
  // routes to the LIVE brain ("What makes you different?" has no anchor), so the
  // visitor sees real generation, not just scripted answers.
  var SUGGESTIONS = ['What are you?', 'Who made you?', "What's next?", 'What makes you different?'];

  // Context-sensitive follow-ups (Luke spec 6). After a question on a given
  // topic, offer a small, relevant set of next questions instead of a static
  // menu. Keyed by a coarse topic we infer from the question just asked. Already-
  // asked questions are filtered out before rendering.
  var CONTEXT_CHIPS = {
    identity: ['How do you see?', 'Why work offline?', 'What makes this difficult?'],
    creators: ['Why did Luke build you?', 'What did Luke contribute?', "What's next?"],
    future:   ['Are you ready?', 'Why should I trust you?', "What's your mission?"],
    personal: ['Are you conscious?', 'Why are you named Mary?', 'Why were you built?'],
  };

  // Map a just-asked question to a coarse topic, so we can offer related chips.
  function topicOf(q) {
    var s = (q || '').toLowerCase();
    if (/conscious|named|name mean|why.*(built|exist)|mission/.test(s)) return 'personal';
    if (/made|built you|who.*(behind|created)|luke|bongartz|miga/.test(s)) return 'creators';
    if (/next|future|ready|trust|mission|field/.test(s)) return 'future';
    if (/what are you|different|see|offline|difficult|concept|real|do you do/.test(s)) return 'identity';
    return null;
  }

  // Conversation history sent to the brain for continuity (spec 8). Capped; the
  // server also sanitizes + clips, so this is a convenience, not a trust boundary.
  var history = [];
  var askedChips = {};   // questions already asked, so we don't re-suggest them

  function build() {
    root = document.createElement('div');
    root.className = 'mary-widget';
    root.innerHTML =
      '<button class="mary-launch" aria-label="Talk to Mary" aria-expanded="false">' +
        '<span class="mary-orb"></span><span class="mary-launch-label">Talk to Mary</span>' +
      '</button>' +
      '<section class="mary-panel" role="dialog" aria-label="Mary voice assistant" hidden>' +
        '<header class="mary-head">' +
          '<span class="mary-orb mary-orb-sm"></span>' +
          '<div class="mary-title"><strong>Mary</strong><em>voice demo</em></div>' +
          '<button class="mary-close" aria-label="Close">\u00d7</button>' +
        '</header>' +
        '<div class="mary-log" aria-live="polite"></div>' +
        '<div class="mary-chips"></div>' +
        '<p class="mary-status" aria-live="polite"></p>' +
        '<form class="mary-compose">' +
          '<button type="button" class="mary-mic" aria-label="Speak to Mary" title="Speak">\ud83c\udf99\ufe0f</button>' +
          '<input class="mary-input" type="text" placeholder="Ask Mary anything\u2026" autocomplete="off" />' +
          '<button type="submit" class="mary-send">Send</button>' +
        '</form>' +
        '<p class="mary-foot">A live demo of Mary\u2019s voice. Not medical advice.</p>' +
      '</section>';
    document.body.appendChild(root);

    launcher = root.querySelector('.mary-launch');
    panel = root.querySelector('.mary-panel');
    log = root.querySelector('.mary-log');
    micBtn = root.querySelector('.mary-mic');
    statusEl = root.querySelector('.mary-status');
    chipsEl = root.querySelector('.mary-chips');

    launcher.addEventListener('click', open);
    root.querySelector('.mary-close').addEventListener('click', close);
    micBtn.addEventListener('click', function () { listening ? stopListening() : startListening(); });
    root.querySelector('.mary-compose').addEventListener('submit', function (e) {
      e.preventDefault();
      var input = root.querySelector('.mary-input');
      var v = input.value.trim();
      if (!v) return;
      addLine('you', v); input.value = ''; ask(v);
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) close(); });

    // Let ANY launcher on the page (e.g. a button in the MARY section) open it.
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-mary-open]');
      if (t) { e.preventDefault(); open(); }
    });
    // Warm when the MARY section scrolls into view (strategy A).
    observeMarySection();
  }

  function observeMarySection() {
    var target = document.querySelector('[data-mary-section], #proj-mary-title, .mary-logo');
    if (!target || !('IntersectionObserver' in window)) return;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { warmVoice(); io.disconnect(); } });
    }, { threshold: 0.2 });
    io.observe(target);
  }

  function renderChips(list) {
    var items = (list || SUGGESTIONS)
      .filter(function (q) { return !askedChips[q.toLowerCase()]; })
      .slice(0, 4);
    chipsEl.innerHTML = '';
    items.forEach(function (q) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'mary-chip'; b.textContent = q;
      b.addEventListener('click', function () {
        addLine('you', q);
        ask(q);   // recordExchange() marks it asked + refreshes chips after the reply
      });
      chipsEl.appendChild(b);
    });
  }

  // After an exchange, swap the chips to follow-ups relevant to the topic just
  // discussed (spec 6). Falls back to any remaining opening suggestions.
  function updateChips(forQuestion) {
    var topic = topicOf(forQuestion);
    var list = (topic && CONTEXT_CHIPS[topic]) ? CONTEXT_CHIPS[topic] : SUGGESTIONS;
    renderChips(list);
  }

  var opened = false;
  function open() {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    root.classList.add('mary-open');
    warmAll();
    if (!opened) {
      opened = true;
      renderChips();
      audioUnlocked = true;   // this click is the gesture that lets audio play
      // Greeting comes from the server's approved anchor (?greeting=1) — instant,
      // no brain/cold-start. Fall back to a local line if the call fails.
      post('/ask?greeting=1', {})
        .then(function (d) {
          var g = (d && d.reply) || "Hello. I'm Mary. I imagine you have a few questions.";
          addLine('mary', g);
          speak(g);
        })
        .catch(function () {
          var g = "Hello. I'm Mary. I imagine you have a few questions.";
          addLine('mary', g);
          speak(g);
        });
    }
  }
  function close() {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    root.classList.remove('mary-open');
    stopAudio(); stopListening();
  }

  function addLine(who, text) {
    var el = document.createElement('div');
    el.className = 'mary-line mary-' + who;
    el.textContent = text;
    log.appendChild(el); log.scrollTop = log.scrollHeight;
  }
  function setStatus(t) { if (statusEl) statusEl.textContent = t || ''; }
  function setThinking(on) { setStatus(on ? 'Mary is thinking\u2026' : ''); }
  function setMicActive(on) { if (micBtn) micBtn.classList.toggle('active', on); }
  function setTalking(on) { if (root) root.classList.toggle('mary-talking', on); }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
