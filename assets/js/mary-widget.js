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

  var warmed = false, warming = false;
  var currentAudio = null;
  var audioUnlocked = false;

  // ---- Warm the GPU (called on view + on open) ----------------------------
  function warm() {
    if (warmed || warming) return;
    warming = true;
    fetch(BASE + '/warm', { method: 'GET' })
      .then(function () { warmed = true; warming = false; })
      .catch(function () { warming = false; });
  }
  window.MARY_WARM = warm;   // index.html calls this when MARY scrolls into view

  // ---- fetch with one cold-start retry ------------------------------------
  // SIMPLE REQUEST on purpose: Content-Type text/plain + token in the body (not
  // an Authorization header). Custom headers / application/json would trigger a
  // CORS preflight (OPTIONS), which Modal's edge was 303-redirecting before the
  // server could answer — that's why the voice never played. A simple request
  // has no preflight, so the POST goes straight through.
  function postWithRetry(path, body, tries) {
    tries = tries == null ? 1 : tries;
    var withToken = Object.assign({ token: TOKEN }, body);
    return fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(withToken)
    }).then(function (res) {
      if (!res.ok) throw new Error(path + ' ' + res.status);
      return res;
    }).catch(function (err) {
      if (tries > 0) {
        // Likely a cold container (redirect/failed fetch). Warm, wait, retry.
        warm();
        return new Promise(function (resolve) { setTimeout(resolve, 2500); })
          .then(function () { return postWithRetry(path, body, tries - 1); });
      }
      throw err;
    });
  }

  // base64 -> Blob. /say returns audio as base64 inside JSON, which (unlike the
  // binary /tts) survives Modal's proxy to the browser without a 303.
  function b64ToBlob(b64, mime) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'audio/wav' });
  }

  // ---- Voice: speak `text` via /say (JSON + base64) -----------------------
  function speak(text) {
    return postWithRetry('/say', { text: text }, 1)
      .then(function (res) { return res.json(); })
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
          // Autoplay blocked (no gesture). Surface it instead of failing silent.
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

  // ---- Brain: ask /ask, then speak the reply ------------------------------
  function ask(question) {
    setThinking(true);
    postWithRetry('/ask', { question: question }, 1)
      .then(function (res) { return res.json(); })
      .then(function (data) {
        setThinking(false);
        var reply = (data && data.reply) || "Say that again?";
        addLine('mary', reply);
        speak(reply);
      })
      .catch(function (e) {
        setThinking(false);
        addLine('mary', "I'm waking up — give me a moment and ask again.");
        console.warn('[Mary] brain error:', e && e.message);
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

  var SUGGESTIONS = ['What are you?', 'Why were you built?', 'Who made you?', "What's next?"];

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
      entries.forEach(function (en) { if (en.isIntersecting) { warm(); io.disconnect(); } });
    }, { threshold: 0.2 });
    io.observe(target);
  }

  function renderChips() {
    chipsEl.innerHTML = '';
    SUGGESTIONS.forEach(function (q) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'mary-chip'; b.textContent = q;
      b.addEventListener('click', function () { addLine('you', q); ask(q); });
      chipsEl.appendChild(b);
    });
  }

  var opened = false;
  function open() {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    root.classList.add('mary-open');
    warm();
    if (!opened) {
      opened = true;
      renderChips();
      var greeting = "I'm Mary. The voice, at least. Ask me what I'm for \u2014 or who built me.";
      addLine('mary', greeting);
      audioUnlocked = true;   // this click is the gesture
      speak(greeting);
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
