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
    setWarmState();
    fetch(BASE + '/warm?voice=1', { method: 'GET' })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) {
        // "Ready" means the fixed-line audio (greetings + anchors) is cached, so
        // the common replies are fast regardless of GPU state. cache_ready is the
        // honest signal; fall back to status/voice if the server didn't send it.
        voiceWarmed = !!(d && (d.cache_ready || d.status === 'ready'));
        voiceWarming = false;
        setWarmState();
        // Not primed yet? poll /warm again shortly so the badge flips to ready.
        if (!voiceWarmed) rewarmSoon('voice');
      })
      .catch(function () { voiceWarming = false; setWarmState(); });
  }
  function warmAll() {
    if (bothWarmed || bothWarming) return;
    bothWarming = true;
    voiceWarming = true;
    setWarmState();
    fetch(BASE + '/warm', { method: 'GET' })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) {
        voiceWarmed = (d && (d.voice === true || d.status === 'ready'));
        bothWarmed = (d && d.status === 'ready');
        bothWarming = false; voiceWarming = false;
        setWarmState();
        if (!voiceWarmed) rewarmSoon('all');
      })
      .catch(function () { bothWarming = false; voiceWarming = false; setWarmState(); });
  }
  // If the voice reported still-warming, re-check a few times so the "Ready"
  // badge appears on its own once the container finishes spinning up.
  var rewarmTries = 0;
  function rewarmSoon(which) {
    if (voiceWarmed || rewarmTries >= 8) return;   // ~8 checks then give up quietly
    rewarmTries++;
    setTimeout(function () {
      fetch(BASE + '/warm?voice=1', { method: 'GET' })
        .then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (d) {
          voiceWarmed = !!(d && (d.cache_ready || d.status === 'ready'));
          setWarmState();
          if (!voiceWarmed) rewarmSoon(which);
        })
        .catch(function () {});
    }, 2500);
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

  // Build a ready-to-play (not yet playing) Audio element from base64 WAV bytes.
  function audioFromB64(b64, mime) {
    var url = URL.createObjectURL(b64ToBlob(b64, mime));
    var a = new Audio(url);
    a.onended = function () { URL.revokeObjectURL(url); setTalking(false); };
    return a;
  }

  // ---- Voice ---------------------------------------------------------------
  // Fetch synthesized audio for `text` via /say (used only on the brain path now,
  // since fixed lines carry their audio inline in the /ask response). Resolves
  // with a ready-to-play Audio element.
  function fetchAudio(text) {
    return submitJob('/say', { text: text }, 'say').then(function (data) {
      if (!data || !data.audio_b64) throw new Error('no audio');
      return audioFromB64(data.audio_b64, data.mime);
    });
  }

  // Start playing an already-fetched Audio element. `rate` is the per-register
  // playback speed (light delivery lever); preservesPitch keeps the voice from
  // chipmunking when rate != 1.
  function playAudio(a, rate) {
    stopAudio();
    currentAudio = a;
    try {
      a.preservesPitch = true;
      a.mozPreservesPitch = true;
      a.webkitPreservesPitch = true;
      a.playbackRate = rate && rate > 0 ? rate : 1.0;
    } catch (e) {}
    setTalking(true);
    return a.play().catch(function (e) {
      setTalking(false);
      setStatus('Tap anywhere to let Mary speak.');
      armAudioUnlock();
      console.warn('[Mary] autoplay blocked:', e && e.message);
    });
  }

  // Play text+audio that arrived TOGETHER in one response (the fixed-line fast
  // path): print the line and start its cached audio at the same moment, after a
  // short think-beat. If no audio came (cache miss), fall back to sayTogether.
  function sayInline(text, b64, mime, rate, minThinkMs) {
    if (!b64) return sayTogether(text, minThinkMs, rate);
    setThinking(true);
    var started = Date.now();
    var wait = Math.max(0, (minThinkMs || 0) - (Date.now() - started));
    return new Promise(function (resolve) {
      setTimeout(function () {
        setThinking(false);
        addLine('mary', text);
        playAudio(audioFromB64(b64, mime), rate);
        resolve();
      }, wait);
    });
  }

  // Say a line so the TEXT and the VOICE land together. Shows the thinking
  // indicator while the audio is being synthesized, then prints the text and
  // starts playback at the same moment. If audio fails (e.g. a cold voice worker
  // erroring), the text is still shown so the conversation isn't lost.
  // `minThinkMs` holds the thinking beat for at least that long even if the
  // audio is ready instantly, so anchors don't snap in with zero pause.
  function sayTogether(text, minThinkMs, rate) {
    setThinking(true);
    var started = Date.now();
    return fetchAudio(text).then(function (a) {
      var wait = Math.max(0, (minThinkMs || 0) - (Date.now() - started));
      return new Promise(function (resolve) {
        setTimeout(function () {
          setThinking(false);
          addLine('mary', text);
          playAudio(a, rate);
          resolve();
        }, wait);
      });
    }).catch(function (e) {
      // Audio unavailable — show the text, but be HONEST that there's no sound
      // (don't present a silent 'voice demo' as if it worked). §10/§12.
      // Concise status; distinguish 'waking up' from a definitive failure.
      setThinking(false);
      emblem('idle');
      addLine('mary', text);
      var msg = (e && /warming|waking|timeout|pending/i.test(e.message || ''))
        ? 'Voice is waking up.'
        : 'Voice unavailable. Tap to retry.';
      setStatus(msg);
      // Retry = re-speak THIS line (don't re-ask the question). One-shot.
      lastSpoken = { text: text, rate: rate };
      armAudioUnlock();
      console.warn('[Mary] voice unavailable:', e && e.message);
    });
  }

  // Approved greetings — the server normally returns one (with audio) via the
  // weighted picker. This client copy is ONLY a last-resort text fallback when
  // the server is unreachable, so a failure still shows an approved line rather
  // than a bland default. Audio always comes from the server.
  var GREETINGS_FALLBACK = [
    "Hello, I'm MARY. Luke thought I ought to introduce myself.",
    "Hello, I'm MARY. I could let the page introduce me, but where's the fun in that?",
    "Hello, I'm MARY. Considering what Luke built me for, it seemed only fitting that I speak for myself."
  ];

  var lastSpoken = null;   // {text, rate} of the most recent line, for retry

  // Browsers need a gesture before audio can play. Arm a one-time unlock so the
  // next tap REPLAYS the last line (retry = re-speak, never re-ask the question).
  function armAudioUnlock() {
    if (audioUnlocked && !lastSpoken) return;
    var unlock = function () {
      audioUnlocked = true;
      document.removeEventListener('pointerdown', unlock);
      setStatus('');
      // Re-speak the last line via a fresh /say fetch (text already on screen).
      if (lastSpoken && lastSpoken.text) {
        var ls = lastSpoken; lastSpoken = null;
        fetchAudio(ls.text).then(function (a) { playAudio(a, ls.rate); })
          .catch(function () { setStatus('Voice unavailable. Tap to retry.'); });
      }
    };
    document.addEventListener('pointerdown', unlock, { once: true });
  }

  function stopAudio() {
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} currentAudio = null; }
    setTalking(false);
  }

  // ---- Brain: spawn /ask, poll, then speak the reply ----------------------
  // How long we wait for the live brain reply before speaking the server's
  // in-character FALLBACK line, so a hard question never leaves the user hanging.
  // The holding line is pre-cached (instant), so we fire it early — it audibly
  // buys time while the real answer generates. The real reply still plays when
  // it lands (interrupting the holding line).
  var BRAIN_DEADLINE_MS = 2500;

  var HISTORY_MAX = 6;  // keep the last few turns (server also caps/sanitizes)

  // Record a finished exchange: push the turns, cap, and refresh the chips to
  // follow-ups relevant to what was just asked. The holding/fallback line is NOT
  // recorded as a real answer — only the genuine reply is.
  function recordExchange(question, reply) {
    history.push({ role: 'user', content: question });
    history.push({ role: 'assistant', content: reply });
    if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);
    var key = (question || '').toLowerCase();
    if (!askedChips[key]) { askedChips[key] = true; askedOrder.push(question); }
    updateChips(question);
  }

  // Minimum "thinking" beat before ANY answer (even an instant anchor), so a
  // reply never snaps in with zero pause — MARY appears to consider it.
  var MIN_THINK_MS = 900;

  function ask(question) {
    setBusy(true);
    post('/ask', { question: question, history: history })
      .then(function (data) {
        // Inline answer (anchor / redirect / medical / emergency). Audio arrives
        // IN THIS SAME RESPONSE (cached) — one round-trip, no separate /say. Play
        // it with the per-register rate after a short think-beat. sayInline falls
        // back to fetching audio only if the cache missed.
        if (data && data.done) {
          var r = data.reply || "Say that again?";
          return sayInline(r, data.audio_b64, data.mime, data.rate, MIN_THINK_MS)
            .then(function () {
              recordExchange(question, r);
              setBusy(false);
            });
        }
        if (!data || !data.job_id) throw new Error('no job_id');

        // Generative path. If the live reply misses the deadline (cold brain),
        // say the server's holding line (text+voice together) so there's no dead
        // air; the real reply still lands when it arrives.
        var answered = false;
        var fallback = data.fallback;
        var fbTimer = fallback ? setTimeout(function () {
          if (answered) return;
          // Holding line: speak it + show it in the STATUS area only (one short
          // line), never a permanent transcript bubble (spec §8). The real
          // answer, when it lands, is what gets added to the transcript.
          setStatus(fallback);
          fetchAudio(fallback).then(function (a) {
            if (!answered) playAudio(a, 0.97);
          }).catch(function () {});
        }, BRAIN_DEADLINE_MS) : null;

        pollResult(data.job_id, 'ask')
          .then(function (out) {
            answered = true;
            if (fbTimer) clearTimeout(fbTimer);
            var reply = (out && out.reply) || "Say that again?";
            // DECOUPLE text from audio (spec §4): a generated reply is slower and
            // has NO cached audio, so show the TEXT the instant it arrives — the
            // visitor can start reading immediately — then fetch + play the voice
            // when it's ready. No more staring at nothing through a 2nd synth.
            setThinking(false);
            stopAudio();                 // cut any holding-line audio
            addLine('mary', reply);
            recordExchange(question, reply);
            setBusy(false);              // let them ask again without waiting on TTS
            fetchAudio(reply)
              .then(function (a) { playAudio(a, out && out.rate); })
              .catch(function (e2) {
                setStatus('Voice unavailable. Tap to retry.');
                lastSpoken = { text: reply, rate: out && out.rate };
                armAudioUnlock();
                console.warn('[Mary] voice (post-text) unavailable:', e2 && e2.message);
              });
          })
          .catch(function (e) {
            answered = true;
            if (fbTimer) clearTimeout(fbTimer);
            setThinking(false);
            addLine('mary', "Still warming up on my end. Give me a few seconds and ask again.");
            setBusy(false);
            console.warn('[Mary] brain error:', e && e.message);
          });
      })
      .catch(function (e) {
        setThinking(false);
        addLine('mary', "Still warming up on my end. Give me a few seconds and ask again.");
        setBusy(false);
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
  // IMPORTANT (Luke): this is a SHOWCASE. Only ever SUGGEST questions MARY
  // answers from approved anchors — her story, her people, her purpose. Do NOT
  // steer visitors toward live-generation or unproven-capability questions
  // ("how do you see", "what makes you different"); leading them to a weak/
  // unready spot is the error. Those still work if a visitor TYPES them (so the
  // generative claim holds), but the chips always point at her strengths.
  // Opening chips for the dedicated MARY page (Luke spec §18): complement the
  // written page rather than restating it. First two + mission are anchored
  // (instant, on-brand); "What makes this difficult to build?" is intentionally
  // live-generation grounded in the approved conceptual info, to show real
  // generation on a question the page sets up.
  // Opening set (Luke spec §3): identity, origin, engineering, purpose.
  var SUGGESTIONS = ['What are you?', 'Why are you named MARY?', 'What makes you difficult to build?', "What's next for you?"];

  // Broad approved question POOL (~30), grouped by topic. These never run out —
  // the selector draws from here so the conversation can go 30+ turns without a
  // dead end. All are safe (no unbuilt-capability demos, no medical advice, no
  // confidential detail); most map to anchors or grounded live generation.
  var POOL = {
    identity:   ['What are you?', 'How are you different from ChatGPT?', 'What makes you different from an AED?', "What's the difference between this demo and the full system?"],
    purpose:    ['Why were you built?', "What's your mission?", 'Could you help a complete stranger?', 'Could you help an experienced medic?', 'What would success look like for you?'],
    origin:     ['Why are you named MARY?', 'Who made you?', 'What does Luke hope to achieve?'],
    engineering:['What makes you difficult to build?', 'Why is augmented reality important?', 'How could you recognize panic?', 'How could you support medical training?', 'What about military working dogs?'],
    research:   ['Who are your mentors?', 'What is Luke learning at Fort Campbell?', 'How does your research inform you?'],
    future:     ["What's next for you?", 'Are you ready for the field?', 'What still needs to be proven?', 'Why should anyone trust you?'],
    offline:    ['Why do you need to work offline?', 'Why does working offline matter?'],
    limits:     ["What can't you do yet?", 'Could you give medical advice?'],
    personality:['Are you conscious?', 'Why were you given a personality?', 'What do you think of Luke?']
  };

  // Which topics to surface as follow-ups after a question on a given topic
  // (Luke spec §3). Values are topic keys into POOL, drawn in order.
  var FOLLOWUPS = {
    identity:    ['engineering', 'purpose', 'offline'],
    purpose:     ['purpose', 'engineering', 'offline'],
    origin:      ['purpose', 'origin', 'future'],
    creators:    ['research', 'engineering', 'future'],
    future:      ['future', 'limits', 'research'],
    engineering: ['engineering', 'offline', 'future'],
    capability:  ['purpose', 'engineering', 'identity'],   // redirect -> back to substance
    personal:    ['personality', 'purpose', 'origin'],
    personality: ['personality', 'purpose', 'limits']
  };

  // Map a just-asked question to a coarse topic (for choosing follow-ups).
  function topicOf(q) {
    var s = (q || '').toLowerCase();
    if (/can you see|see me|what am i holding|identify|recognize|walk me through|show me how|what can you (actually|really)? ?do|demonstrate|show me everything|rely on you|safe to use/.test(s)) return 'capability';
    if (/conscious|personality|think of luke|feel|do you dream|do you sleep/.test(s)) return 'personality';
    if (/named|name mean|the name|why mary/.test(s)) return 'origin';
    if (/made|built you|who.*(behind|created)|mentor|bongartz|miga/.test(s)) return 'creators';
    if (/next|future|ready|trust|proven|validation|field/.test(s)) return 'future';
    if (/difficult|hard to build|augmented reality|\bar\b|vision|panic|training|working dog|k9|offline|without.*(internet|signal)/.test(s)) return 'engineering';
    if (/mission|why.*(built|exist)|stranger|medic|success|purpose/.test(s)) return 'purpose';
    if (/what are you|real|concept|do you do|what is mary|chatgpt|\baed\b/.test(s)) return 'identity';
    return null;
  }

  // Flat list of every pooled question, for fallback selection.
  function allPoolQuestions() {
    var all = [];
    for (var k in POOL) if (POOL.hasOwnProperty(k)) all = all.concat(POOL[k]);
    return all;
  }

  // Choose up to `n` fresh suggestions that NEVER run dry (spec §3):
  //  1) contextual follow-ups for the topic just discussed,
  //  2) then questions from topics not yet explored,
  //  3) then, only if everything's been asked, gently revisit the oldest.
  // Always keeps at least one live-generation-leaning question when possible.
  function chooseChips(lastQuestion, n) {
    n = n || 4;
    var picked = [], seen = {};
    function add(q) {
      var key = q.toLowerCase();
      if (seen[key] || picked.length >= n) return;
      seen[key] = true; picked.push(q);
    }
    var topic = topicOf(lastQuestion);
    // 1) contextual follow-ups
    (FOLLOWUPS[topic] || []).forEach(function (tk) {
      (POOL[tk] || []).forEach(function (q) { if (!askedChips[q.toLowerCase()]) add(q); });
    });
    // 2) fill from unexplored topics (round-robin-ish via the flat list)
    if (picked.length < n) {
      allPoolQuestions().forEach(function (q) { if (!askedChips[q.toLowerCase()]) add(q); });
    }
    // 3) last resort: everything's been asked — revisit, oldest first, so the
    // area is never empty. (askedOrder preserves first-asked order.)
    if (picked.length < n) {
      askedOrder.forEach(function (q) { add(q); });
    }
    return picked.slice(0, n);
  }

  // Conversation history sent to the brain for continuity (spec 8). Capped; the
  // server also sanitizes + clips, so this is a convenience, not a trust boundary.
  var history = [];
  var askedChips = {};      // questions already asked (lowercased) -> true
  var askedOrder = [];      // questions in ask order, for graceful revisiting

  // ---- Greeting context (Luke spec 2) ------------------------------------
  // The browser owns these signals; the server owns the greeting text + weights.
  // We classify the opening into one bucket and send it as ?ctx=.
  var explored = false;        // visitor scrolled/navigated project content first
  var RETURN_KEY = 'mary_seen';
  function isReturning() {
    try { return !!localStorage.getItem(RETURN_KEY); } catch (e) { return false; }
  }
  function markSeen() {
    try { localStorage.setItem(RETURN_KEY, '1'); } catch (e) {}
  }
  // Mark "explored" once the visitor scrolls a meaningful distance or clicks a
  // nav/project link — a reasonable proxy for having looked at Luke's work.
  function trackExploration() {
    var onScroll = function () {
      if (window.scrollY > (window.innerHeight * 0.75)) { explored = true; cleanup(); }
    };
    var onNav = function (e) {
      if (e.target.closest && e.target.closest('a[href], .project, [data-project]')) explored = true;
    };
    function cleanup() { window.removeEventListener('scroll', onScroll); }
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('click', onNav, true);
  }
  // Pick the context bucket. Precedence: returning > opened-from-MARY-section >
  // explored > first. Greeting D eligibility is enforced server-side by weights.
  function greetingCtx(openedFromMary) {
    if (isReturning()) return 'returning';
    if (openedFromMary) return 'mary';
    if (explored) return 'explored';
    return 'first';
  }

  function build() {
    root = document.createElement('div');
    root.className = 'mary-widget';
    root.innerHTML =
      '<button class="mary-launch" aria-label="Talk to MARY" aria-expanded="false">' +
        '<span class="mary-orb"></span><span class="mary-launch-label">Talk to MARY</span>' +
      '</button>' +
      '<section class="mary-panel" role="dialog" aria-label="MARY voice assistant" hidden>' +
        '<header class="mary-head">' +
          '<span class="mary-orb mary-orb-sm"></span>' +
          '<div class="mary-title"><strong>MARY</strong><em>voice demo</em></div>' +
          '<span class="mary-warm" aria-live="polite"></span>' +
          '<button class="mary-close" aria-label="Close">\u00d7</button>' +
        '</header>' +
        '<div class="mary-log" aria-live="polite"></div>' +
        '<div class="mary-chips"></div>' +
        '<p class="mary-status" aria-live="polite"></p>' +
        '<form class="mary-compose">' +
          '<button type="button" class="mary-mic" aria-label="Speak to MARY" title="Speak">\ud83c\udf99\ufe0f</button>' +
          '<input class="mary-input" type="text" placeholder="Ask MARY anything\u2026" autocomplete="off" />' +
          '<button type="submit" class="mary-send">Send</button>' +
        '</form>' +
        '<p class="mary-foot">A live demo of MARY\u2019s voice. Not medical advice.</p>' +
      '</section>';
    document.body.appendChild(root);

    launcher = root.querySelector('.mary-launch');
    panel = root.querySelector('.mary-panel');
    log = root.querySelector('.mary-log');
    micBtn = root.querySelector('.mary-mic');
    statusEl = root.querySelector('.mary-status');
    chipsEl = root.querySelector('.mary-chips');

    launcher.addEventListener('click', function () { open(false); });
    root.querySelector('.mary-close').addEventListener('click', close);
    micBtn.addEventListener('click', function () {
      if (busy) return;
      listening ? stopListening() : startListening();
    });
    root.querySelector('.mary-compose').addEventListener('submit', function (e) {
      e.preventDefault();
      if (busy) return;   // no asking while the intro plays or an answer is in flight
      var input = root.querySelector('.mary-input');
      var v = input.value.trim();
      if (!v) return;
      addLine('you', v); input.value = ''; ask(v);
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) close(); });

    // A trigger inside MARY's own section opens the panel with the "mary"
    // context. (No auto-launched origin story — visitors ask her directly.)
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-mary-open]');
      if (!t) return;
      e.preventDefault();
      open(true);
    });
    // Warm when the MARY section scrolls into view (strategy A).
    observeMarySection();
    // Start watching for exploration so the greeting context is accurate.
    trackExploration();
  }

  function observeMarySection() {
    var target = document.querySelector('[data-mary-section], #proj-mary-title, .mary-logo');
    if (!target || !('IntersectionObserver' in window)) return;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { warmVoice(); io.disconnect(); } });
    }, { threshold: 0.2 });
    io.observe(target);

    // Hide the floating launcher while an in-page "Talk to MARY" CTA is on screen,
    // so there aren't two competing invitations to the same action (§2).
    var ctas = document.querySelectorAll('[data-mary-open]');
    if (ctas.length) {
      var visible = 0;
      var cio = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) { visible += en.isIntersecting ? 1 : -1; });
        if (visible < 0) visible = 0;
        if (root) root.classList.toggle('mary-cta-visible', visible > 0);
      }, { threshold: 0.4 });
      ctas.forEach(function (c) { cio.observe(c); });
    }
  }

  function renderChips(list) {
    var items = (list || SUGGESTIONS).slice(0, 4);
    chipsEl.innerHTML = '';
    items.forEach(function (q) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'mary-chip'; b.textContent = q;
      b.addEventListener('click', function () {
        if (busy) return;
        addLine('you', q);
        ask(q);   // recordExchange() marks it asked + refreshes chips after the reply
      });
      chipsEl.appendChild(b);
    });
  }

  // After an exchange, replenish the chips with follow-ups relevant to what was
  // just discussed — always 3-4, never empty (spec §3).
  function updateChips(forQuestion) {
    renderChips(chooseChips(forQuestion, 4));
  }

  var opened = false;
  function open(openedFromMary) {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    root.classList.add('mary-open');
    warmAll();
    // Reopening during an existing conversation must NOT re-introduce (spec 3).
    if (!opened) {
      opened = true;
      audioUnlocked = true;   // this click is the gesture that lets audio play
      setBusy(true);          // lock input + chips until the intro finishes
      var ctx = greetingCtx(openedFromMary);
      markSeen();             // next visit counts as "returning"
      // Greeting text + weights live server-side; we pass only the context label.
      // Spoken with text+voice synced, then reveal chips and unlock input.
      post('/ask?greeting=1&ctx=' + encodeURIComponent(ctx), {})
        .catch(function (e) {
          // Surface WHY (status code) so a token/deploy problem is visible, not
          // silently masked by a generic greeting. §11/§12.
          console.warn('[Mary] greeting request failed:', e && e.message);
          return {};
        })
        .then(function (d) {
          d = d || {};
          // Prefer the server's weighted approved greeting + its inline audio.
          // Only fall back to an approved text line if the server was unreachable.
          var g = d.reply || GREETINGS_FALLBACK[Math.floor(Math.random() * GREETINGS_FALLBACK.length)];
          return sayInline(g, d.audio_b64, d.mime, d.rate, 0).then(function () {
            renderChips();     // chips appear only after the intro
            setBusy(false);
          });
        });
    }
  }
  function close() {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    root.classList.remove('mary-open');
    stopAudio(); stopListening();
    setBusy(false);   // don't leave input locked if closed mid-intro/answer
  }

  function addLine(who, text) {
    // Only auto-scroll if the user is already near the bottom, so reading back
    // up through the conversation isn't yanked to the latest line (§11).
    var nearBottom = (log.scrollHeight - log.scrollTop - log.clientHeight) < 60;
    var el = document.createElement('div');
    el.className = 'mary-line mary-' + who;
    el.textContent = text;
    log.appendChild(el);
    if (nearBottom) log.scrollTop = log.scrollHeight;
  }
  // Header badge showing whether MARY's voice is ready or still waking up, so
  // the visitor knows when to expect fast spoken replies.
  function setWarmState() {
    var el = root && root.querySelector('.mary-warm');
    if (!el) return;
    if (voiceWarmed) {
      el.textContent = 'Ready';
      el.className = 'mary-warm is-ready';
    } else if (voiceWarming || bothWarming) {
      el.textContent = 'Waking up\u2026';
      el.className = 'mary-warm is-warming';
    } else {
      el.textContent = '';
      el.className = 'mary-warm';
    }
  }

  function setStatus(t) { if (statusEl) statusEl.textContent = t || ''; }
  // Drive the Meet MARY emblem's state (idle/listening/thinking/speaking) so its
  // animation reflects what MARY is ACTUALLY doing — never a false signal (§4).
  var emblemEl = null;
  function emblem(state) {
    if (emblemEl === null) emblemEl = document.getElementById('mary-emblem') || false;
    if (!emblemEl) return;
    emblemEl.setAttribute('data-state', state);
  }
  function setThinking(on) { setStatus(on ? 'MARY is thinking\u2026' : ''); if (on) emblem('thinking'); }
  function setMicActive(on) { if (micBtn) micBtn.classList.toggle('active', on); emblem(on ? 'listening' : 'idle'); }
  function setTalking(on) { if (root) root.classList.toggle('mary-talking', on); emblem(on ? 'speaking' : 'idle'); }

  // Busy = greeting in progress, or an answer is being thought through / spoken.
  // While busy, input (send, mic, chips) is disabled so a visitor can't fire a
  // question before the intro finishes or interrupt an in-flight answer.
  var busy = false;
  function setBusy(on) {
    busy = on;
    if (root) root.classList.toggle('mary-busy', on);
    var input = root && root.querySelector('.mary-input');
    var send = root && root.querySelector('.mary-send');
    if (input) input.disabled = on;
    if (send) send.disabled = on;
    if (micBtn) micBtn.disabled = on;
    // Grey out chips while busy.
    if (chipsEl) chipsEl.querySelectorAll('.mary-chip').forEach(function (c) { c.disabled = on; });
  }

  // ---- Dedicated origin-story player (Behind the Name) --------------------
  // Plays MARY's approved name story in her own voice WITHOUT opening the panel.
  // Uses the same /ask 'name' anchor (which carries inline cached audio), so it
  // reuses the approved dialogue + API. Honest states: it reports when audio is
  // unavailable instead of presenting a dead control (§5). Exposed for the page.
  var storyAudio = null, storyState = 'idle';
  function maryStory(action, onState) {
    function emit(s) { storyState = s; if (onState) onState(s); }
    if (action === 'toggle' && storyAudio && !storyAudio.ended) {
      if (storyAudio.paused) { storyAudio.play(); emit('playing'); }
      else { storyAudio.pause(); emit('paused'); }
      return;
    }
    if (action === 'replay' && storyAudio) {
      try { storyAudio.currentTime = 0; storyAudio.play(); emit('playing'); return; } catch (e) {}
    }
    // Fetch the name-story audio fresh (first play, or after it ended).
    emit('loading');
    post('/ask', { question: 'Why the name Mary?' })
      .then(function (d) {
        if (!d || !d.audio_b64) throw new Error('no audio' + (d && d.reply ? ' (text only)' : ''));
        var a = audioFromB64(d.audio_b64, d.mime);
        a.onended = function () { emit('ended'); };
        storyAudio = a;
        try { a.preservesPitch = true; a.playbackRate = (d.rate || 1); } catch (e) {}
        return a.play().then(function () { emit('playing'); });
      })
      .catch(function (e) {
        // Honest failure — don't pretend the demo spoke. §5/§12.
        emit('unavailable');
        console.warn('[Mary] story audio unavailable:', e && e.message);
      });
  }
  window.MARY_STORY = maryStory;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
