/* ============================================================
   MARY — portfolio voice widget (voice-only, thin)
   ------------------------------------------------------------
   A floating "Talk to Mary" button. Opening it warms the voice server
   (hides the cold start), greets in Mary's voice, and lets a visitor speak
   or type. Mary's REPLY TEXT comes from the scripted persona (mary-persona.js
   — zero real knowledge); her VOICE comes from the Modal server's /tts (the
   cloned Take 5 voice). No valuable logic ships here.

   Config: set window.MARY_CFG before this script loads (see index.html).
     MARY_CFG.base   = voice server base URL (no trailing slash)
     MARY_CFG.token  = bearer token for /tts (a public speed-bump, not a
                       secret — rotate before heavy traffic; CORS + rate limit
                       are the real guard)
   ============================================================ */

(function () {
  'use strict';

  var CFG = window.MARY_CFG || {};
  var BASE = (CFG.base || '').replace(/\/+$/, '');
  var TOKEN = CFG.token || '';
  var persona = window.MARY_PERSONA;

  if (!BASE || !persona) {
    // Misconfigured — fail quietly so the rest of the site is unaffected.
    if (!BASE) console.warn('[Mary] MARY_CFG.base not set; widget disabled.');
    if (!persona) console.warn('[Mary] mary-persona.js not loaded; widget disabled.');
    return;
  }

  var warmed = false;
  var currentAudio = null;
  var speaking = false;

  // ---- Voice output: ask the server to speak `text` in Mary's voice -------
  function speak(text) {
    return fetch(BASE + '/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + TOKEN
      },
      body: JSON.stringify({ text: text })
    }).then(function (res) {
      if (!res.ok) throw new Error('tts ' + res.status);
      return res.blob();
    }).then(function (blob) {
      stopAudio();
      var url = URL.createObjectURL(blob);
      var a = new Audio(url);
      a.onended = function () { URL.revokeObjectURL(url); speaking = false; setTalking(false); };
      currentAudio = a;
      speaking = true;
      setTalking(true);
      return a.play().catch(function () { /* autoplay blocked until a gesture */ });
    }).catch(function (e) {
      speaking = false; setTalking(false);
      console.warn('[Mary] voice error:', e.message);
    });
  }

  function stopAudio() {
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} currentAudio = null; }
    speaking = false; setTalking(false);
  }

  // ---- Warm the server on open so the first real reply isn't a cold start --
  function warm() {
    if (warmed) return;
    warmed = true;
    fetch(BASE + '/warm').catch(function () { warmed = false; });
  }

  // ---- A reply = scripted text + spoken voice + on-screen caption ---------
  function reply(userText) {
    var text = persona.respond(userText);
    addLine('mary', text);
    speak(text);
  }

  // ---- Speech recognition (optional; typed input always works) ------------
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recog = null, listening = false;

  function startListening() {
    if (!SR) { addLine('sys', 'Voice input is not supported in this browser — type to me instead.'); return; }
    if (listening) return;
    recog = new SR();
    recog.lang = 'en-GB';
    recog.interimResults = false;
    recog.maxAlternatives = 1;
    recog.onresult = function (e) {
      var said = e.results[0][0].transcript;
      addLine('you', said);
      reply(said);
    };
    recog.onend = function () { listening = false; setMicActive(false); };
    recog.onerror = function () { listening = false; setMicActive(false); };
    try { recog.start(); listening = true; setMicActive(true); } catch (e) {}
  }
  function stopListening() { if (recog && listening) { try { recog.stop(); } catch (e) {} } }

  // ---- UI ------------------------------------------------------------------
  var root, panel, log, micBtn, launcher;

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
        '<form class="mary-compose">' +
          '<button type="button" class="mary-mic" aria-label="Speak to Mary" title="Speak">\ud83c\udf99\ufe0f</button>' +
          '<input class="mary-input" type="text" placeholder="Ask Mary\u2026 or tap the mic" autocomplete="off" />' +
          '<button type="submit" class="mary-send" aria-label="Send">Send</button>' +
        '</form>' +
        '<p class="mary-foot">A scripted demo of Mary\u2019s voice. Not medical advice.</p>' +
      '</section>';
    document.body.appendChild(root);

    launcher = root.querySelector('.mary-launch');
    panel = root.querySelector('.mary-panel');
    log = root.querySelector('.mary-log');
    micBtn = root.querySelector('.mary-mic');

    launcher.addEventListener('click', open);
    root.querySelector('.mary-close').addEventListener('click', close);
    micBtn.addEventListener('click', function () { listening ? stopListening() : startListening(); });
    root.querySelector('.mary-compose').addEventListener('submit', function (e) {
      e.preventDefault();
      var input = root.querySelector('.mary-input');
      var v = input.value.trim();
      if (!v) return;
      addLine('you', v);
      input.value = '';
      reply(v);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) close();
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
      var g = persona.greeting();
      addLine('mary', g);
      // Speaking requires a user gesture; this click counts, so greet aloud.
      speak(g);
    }
  }
  function close() {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    root.classList.remove('mary-open');
    stopAudio();
    stopListening();
  }

  function addLine(who, text) {
    var el = document.createElement('div');
    el.className = 'mary-line mary-' + who;
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  }

  function setMicActive(on) { if (micBtn) micBtn.classList.toggle('active', on); }
  function setTalking(on) { if (root) root.classList.toggle('mary-talking', on); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})();
