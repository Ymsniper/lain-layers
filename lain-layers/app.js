(function(){
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const DIGIT_WORDS = ['zero','one','two','three','four','five','six','seven','eight','nine'];
  function digitWords(n){
    return String(n).padStart(2,'0').split('').map(d => DIGIT_WORDS[+d]).join(' ');
  }
  function fmtLayer(n){ return 'Layer:' + String(n).padStart(2,'0'); }

  const state = { entries: [], activeId: null, mode: 'loading' };

  const listEl     = document.getElementById('entryList');
  const viewerEl   = document.getElementById('viewer');
  const toastEl    = document.getElementById('toast');
  const titlecard  = document.getElementById('titlecard');
  const wordEl     = document.getElementById('tc-word');
  const captionEl  = document.getElementById('tc-caption');
  const echoEl     = document.getElementById('tc-echo');

  function showToast(msg, ms=4500){
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(()=> toastEl.classList.remove('show'), ms);
  }

  function escapeHtml(s){ const d=document.createElement('div'); d.textContent=s; return d.innerHTML; }
  function wordCount(text){ const w = text.trim().split(/\s+/).filter(Boolean); return `${w.length} words`; }

  // ---------- API ----------
  async function apiList(){ const r = await fetch('/api/entries'); if(!r.ok) throw new Error('list failed'); return r.json(); }
  async function apiCreate(title, body){
    const r = await fetch('/api/entries', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({title, body}) });
    if(!r.ok) throw new Error('create failed');
    return r.json();
  }
  async function apiUpdate(id, title, body){
    const r = await fetch('/api/entries/' + id, { method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify({title, body}) });
    if(!r.ok) throw new Error('update failed');
    return r.json();
  }
  async function apiDelete(id){
    const r = await fetch('/api/entries/' + id, { method:'DELETE' });
    if(!r.ok) throw new Error('delete failed');
    return r.json();
  }

  // ---------- voice settings ----------
  const VOICE_KEY = 'lain-layers-voice-settings';
  function loadVoiceSettings(){
    try{ return JSON.parse(localStorage.getItem(VOICE_KEY)) || {}; } catch(e){ return {}; }
  }
  function saveVoiceSettings(s){
    try{ localStorage.setItem(VOICE_KEY, JSON.stringify(s)); } catch(e){}
  }
  // `rate` is the espeak-ng base speaking rate.
  // `speed` is a separate live multiplier (Audio.playbackRate) that animation always syncs to.
  const voiceSettings = Object.assign(
    { variant: 'whisper', rate: 130, pitch: 40, reverb: 1.0, echo: 0.45, echoDelay: 323, speed: 1.0 },
    loadVoiceSettings()
  );

  const settingsToggle   = document.getElementById('settingsToggle');
  const settingsBody     = document.getElementById('settingsBody');
  const voiceSelect      = document.getElementById('voiceSelect');
  const rateRange        = document.getElementById('rateRange');
  const pitchRange       = document.getElementById('pitchRange');
  const rateVal          = document.getElementById('rateVal');
  const pitchVal         = document.getElementById('pitchVal');
  const reverbRange      = document.getElementById('reverbRange');
  const reverbVal        = document.getElementById('reverbVal');
  const echoRange        = document.getElementById('echoRange');
  const echoVal          = document.getElementById('echoVal');
  const echoDelayRange   = document.getElementById('echoDelayRange');
  const echoDelayVal     = document.getElementById('echoDelayVal');
  const speedRange       = document.getElementById('speedRange');
  const speedVal         = document.getElementById('speedVal');
  const testVoiceBtn     = document.getElementById('testVoiceBtn');

  settingsToggle.addEventListener('click', () => settingsBody.classList.toggle('open'));
  rateRange.value = voiceSettings.rate;          rateVal.textContent = voiceSettings.rate;
  pitchRange.value = voiceSettings.pitch;        pitchVal.textContent = voiceSettings.pitch;
  reverbRange.value = Math.round(voiceSettings.reverb * 100);  reverbVal.textContent = reverbRange.value + '%';
  echoRange.value = Math.round(voiceSettings.echo * 100);      echoVal.textContent = echoRange.value + '%';
  echoDelayRange.value = voiceSettings.echoDelay;              echoDelayVal.textContent = voiceSettings.echoDelay + 'ms';
  speedRange.value = voiceSettings.speed;        speedVal.textContent = (+voiceSettings.speed).toFixed(2) + 'x';

  rateRange.addEventListener('input',      () => { voiceSettings.rate = +rateRange.value;             rateVal.textContent = rateRange.value;                                saveVoiceSettings(voiceSettings); });
  pitchRange.addEventListener('input',     () => { voiceSettings.pitch = +pitchRange.value;           pitchVal.textContent = pitchRange.value;                              saveVoiceSettings(voiceSettings); });
  reverbRange.addEventListener('input',    () => { voiceSettings.reverb = +reverbRange.value/100;     reverbVal.textContent = reverbRange.value + '%';                      saveVoiceSettings(voiceSettings); });
  echoRange.addEventListener('input',      () => { voiceSettings.echo = +echoRange.value/100;         echoVal.textContent = echoRange.value + '%';                          saveVoiceSettings(voiceSettings); });
  echoDelayRange.addEventListener('input', () => { voiceSettings.echoDelay = +echoDelayRange.value;   echoDelayVal.textContent = echoDelayRange.value + 'ms';               saveVoiceSettings(voiceSettings); });
  speedRange.addEventListener('input',     () => { voiceSettings.speed = +speedRange.value;           speedVal.textContent = (+speedRange.value).toFixed(2) + 'x';          saveVoiceSettings(voiceSettings); });
  voiceSelect.addEventListener('change',   () => { voiceSettings.variant = voiceSelect.value;                                                                               saveVoiceSettings(voiceSettings); });
  testVoiceBtn.addEventListener('click',   () => playAnnouncement({ title: 'Weird', number: 1 }));

  fetch('/api/voices').then(r => r.json()).then(data => {
    const variants = (data.variants && data.variants.length) ? data.variants : ['whisper'];
    voiceSelect.innerHTML = variants.map(v => `<option value="${v}">${v}</option>`).join('');
    voiceSelect.value = variants.includes(voiceSettings.variant) ? voiceSettings.variant : variants[0];
  }).catch(()=>{
    voiceSelect.innerHTML = '<option value="whisper">whisper</option>';
  });

  // ---------- speech synthesis ----------
  // Two-phase narration per layer:
  //   1. Buildup clip — title word alone, distorted/murky the entire clip
  //      (wet_hi deliberately not 0 — the buildup never approaches the
  //      clarity of the clear clip, even at its own end)
  //   2. Clear clip — "Layer <digit-words>." flat/clean at higher pitch
  // Both clips are fetched in parallel before any animation starts so
  // there is no network stall mid-sequence.
  function synthesize(text, overrides){
    const p = Object.assign({
      text, variant: voiceSettings.variant, rate: voiceSettings.rate,
      pitch: voiceSettings.pitch, reverb: voiceSettings.reverb,
      echo: voiceSettings.echo, echo_delay: voiceSettings.echoDelay,
    }, overrides);
    const params = new URLSearchParams(p);
    return fetch('/api/speak?' + params.toString()).then(r => {
      if(!r.ok) return r.json().then(j => { throw new Error(j.error || 'speak failed'); });
      const duration = parseFloat(r.headers.get('X-Audio-Duration')) || 0;
      return r.blob().then(blob => ({ url: URL.createObjectURL(blob), duration }));
    });
  }

  function speakError(err){
    showToast('No sound — ' + (err.message.includes('espeak-ng not found') ? 'install espeak-ng (see README for your distro)' : err.message));
  }

  // Audio-only replay (no animation): buildup then clear, chained on 'ended'.
  function playAnnouncement(entry){
    const speed = voiceSettings.speed || 1.0;
    Promise.all([
      synthesize(entry.title, {
        pitch: Math.max(0, voiceSettings.pitch - 24),
        dry_lo: 0.45, dry_hi: 0.85, wet_lo: 1.8, wet_hi: 0.55, tail: 0.2,
      }),
      synthesize(`Layer ${digitWords(entry.number)}.`, {
        pitch: Math.min(99, voiceSettings.pitch + 20),
        dry_lo: 1.3, dry_hi: 1.3, wet_lo: 0, wet_hi: 0, reverb: 0, echo: 0,
      }),
    ]).then(([buildup, clear]) => {
      const a1 = new Audio(buildup.url); a1.playbackRate = speed;
      a1.addEventListener('ended', () => {
        const a2 = new Audio(clear.url); a2.playbackRate = speed; a2.play().catch(()=>{});
      });
      a1.play().catch(()=>{});
    }).catch(speakError);
  }

  function playTitleCard(entry){
    return new Promise(resolve => {
      const speed = voiceSettings.speed || 1.0;

      Promise.all([
        synthesize(entry.title, {
          pitch: Math.max(0, voiceSettings.pitch - 24),
          dry_lo: 0.45, dry_hi: 0.85, wet_lo: 1.8, wet_hi: 0.55, tail: 0.2,
        }),
        synthesize(`Layer ${digitWords(entry.number)}.`, {
          pitch: Math.min(99, voiceSettings.pitch + 20),
          dry_lo: 1.3, dry_hi: 1.3, wet_lo: 0, wet_hi: 0, reverb: 0, echo: 0,
        }),
      ]).then(([buildup, clear]) => {
        titlecard.classList.add('show');
        // Alternate which corner the word and caption occupy per layer number:
        // odd layers: word top-left, caption bottom-right.
        // even layers: caption top-left, word bottom-right.
        titlecard.classList.toggle('tc-alt', (entry.number % 2) === 0);
        wordEl.innerHTML = '';
        captionEl.textContent = '';
        captionEl.classList.remove('show');
        echoEl.textContent = '';
        echoEl.classList.remove('show');

        const letters = (entry.title || '').toUpperCase().split('');

        // rawBuildupMs: clip duration at the configured playback speed.
        // buildupMs: actual animation target (floored at 900ms).
        // If the floor kicks in, adjustedRate slows the audio just enough
        // so the 'ended' event fires when the last letter settles.
        // When the floor does not apply, adjustedRate === speed.
        const rawBuildupMs = (buildup.duration / speed) * 1000;
        const buildupMs    = reduceMotion ? 1 : Math.max(900, rawBuildupMs);
        const adjustedRate = (reduceMotion || buildup.duration <= 0)
          ? speed
          : (buildup.duration * 1000) / buildupMs;
        console.log(
          `[TC sync] clip=${buildup.duration.toFixed(3)}s | speed=${speed}` +
          ` | rawMs=${rawBuildupMs.toFixed(1)} | buildupMs=${buildupMs.toFixed(1)}` +
          ` | playbackRate=${adjustedRate.toFixed(4)}` +
          (rawBuildupMs < buildupMs ? ` | floor active: ${speed.toFixed(2)}→${adjustedRate.toFixed(4)}` : '')
        );

        const n = Math.max(1, letters.length);
        // settleMs: duration of each letter's own settle animation.
        // staggerMs: per-letter delay offset so the last letter's
        //   (delay + duration) equals buildupMs exactly — word locks
        //   into place precisely when the buildup audio ends.
        const settleMs  = buildupMs * 0.55;
        const staggerMs = n > 1 ? (buildupMs - settleMs) / (n - 1) : 0;

        letters.forEach((ch, i) => {
          const charDisplay = ch === ' ' ? '\u00A0' : ch;
          const delayMs = i * staggerMs;

          const wrap = document.createElement('span');
          wrap.className = 'tc-letter-wrap';

          // 3 ghost afterimages per letter: tight strobing copies that snap
          // on/off at offset positions throughout the animation, then vanish
          // as the real letter arrives at its settled position.
          for(let g=0; g<3; g++){
            const ghost = document.createElement('span');
            ghost.className = 'tc-ghost';
            ghost.textContent = charDisplay;
            ghost.style.setProperty('--gdx', ((Math.random()*2-1)*0.5).toFixed(2)+'em');
            ghost.style.setProperty('--gdy', ((Math.random()*2-1)*0.35).toFixed(2)+'em');
            ghost.style.setProperty('--gsc', (1.05 + Math.random()*0.2).toFixed(2));
            ghost.style.animationDuration = reduceMotion ? '0ms' : (settleMs*0.9 + Math.random()*settleMs*0.3).toFixed(0)+'ms';
            ghost.style.animationDelay    = reduceMotion ? '0ms' : Math.max(0, delayMs - settleMs*0.15 + g*40).toFixed(0)+'ms';
            wrap.appendChild(ghost);
          }

          const span = document.createElement('span');
          span.className = 'tc-letter';
          span.textContent = charDisplay;

          // near-unity scale; viewport-unit scatter so letters spread across
          // the full screen. p0 = wide scatter (±72vw / ±42vh), p1 = medium,
          // p2 = near-final. The letterPos keyframe zig-zags through these
          // with sign flips on each waypoint so direction changes each step.
          span.style.setProperty('--scA', (0.88 + Math.random()*0.28).toFixed(2));
          span.style.setProperty('--scB', (0.88 + Math.random()*0.28).toFixed(2));
          span.style.setProperty('--p0x', ((Math.random()*2-1)*72).toFixed(1)+'vw');
          span.style.setProperty('--p0y', ((Math.random()*2-1)*42).toFixed(1)+'vh');
          span.style.setProperty('--p1x', ((Math.random()*2-1)*46).toFixed(1)+'vw');
          span.style.setProperty('--p1y', ((Math.random()*2-1)*28).toFixed(1)+'vh');
          span.style.setProperty('--p2x', ((Math.random()*2-1)*9).toFixed(1)+'vw');
          span.style.setProperty('--p2y', ((Math.random()*2-1)*5).toFixed(1)+'vh');
          span.style.animationDuration = reduceMotion ? '0ms' : settleMs.toFixed(0) + 'ms';
          span.style.animationDelay    = reduceMotion ? '0ms' : delayMs.toFixed(0) + 'ms';
          wrap.appendChild(span);

          wordEl.appendChild(wrap);
        });

        const a1 = new Audio(buildup.url);
        a1.playbackRate = adjustedRate;

        let settled = false;
        function onBuildupEnd(){
          if(settled) return;
          settled = true;
          // Caption + diagonal echo fade in together; clear audio starts simultaneously.
          captionEl.textContent = fmtLayer(entry.number);
          captionEl.classList.add('show');
          echoEl.textContent = (entry.title || '').toUpperCase();
          echoEl.classList.add('show');
          const a2 = new Audio(clear.url);
          a2.playbackRate = speed;
          a2.addEventListener('ended', () => {
            setTimeout(()=>{ titlecard.classList.remove('show'); resolve(); }, 500);
          });
          a2.addEventListener('error', () => setTimeout(()=>{ titlecard.classList.remove('show'); resolve(); }, 1200));
          a2.play().catch(()=>{ setTimeout(()=>{ titlecard.classList.remove('show'); resolve(); }, 1200); });
        }
        a1.addEventListener('ended', onBuildupEnd);
        a1.addEventListener('error', onBuildupEnd);
        // Fallback in case audio events don't fire.
        setTimeout(onBuildupEnd, buildupMs + 400);
        a1.play().catch(()=>{ /* timed fallback drives the sequence */ });
      }).catch(err => { speakError(err); setTimeout(()=>{ titlecard.classList.remove('show'); resolve(); }, 600); });
    });
  }

  async function openEntry(entry){
    await playTitleCard(entry);
    state.activeId = entry.id;
    state.mode = 'view';
    render();
  }

  // ---------- rendering ----------
  function renderList(){
    listEl.innerHTML = '';
    if(state.mode === 'loading'){ listEl.innerHTML = '<div class="log-loading">loading log...</div>'; return; }
    if(state.entries.length === 0){ listEl.innerHTML = '<div class="log-empty">no layers yet.<br>start one to begin your record.</div>'; return; }
    const sorted = [...state.entries].sort((a,b)=> a.number - b.number);
    sorted.forEach(entry => {
      const li  = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'entry-item' + (entry.id === state.activeId ? ' active' : '');
      btn.innerHTML = `<div class="entry-number">${fmtLayer(entry.number)}</div><div class="entry-title">${escapeHtml(entry.title) || '(untitled)'}</div>`;
      btn.addEventListener('click', () => openEntry(entry));
      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }

  function renderViewer(){
    viewerEl.innerHTML = '';

    if(state.mode === 'loading'){ viewerEl.innerHTML = '<div class="empty-state">connecting...</div>'; return; }

    if(state.mode === 'error'){
      viewerEl.innerHTML = `<div class="empty-state">log unavailable.<br>is the server running?<br><button class="btn primary" id="retryBtn" style="margin-top:12px;">retry</button></div>`;
      viewerEl.querySelector('#retryBtn').addEventListener('click', init);
      return;
    }

    if(state.mode === 'empty'){
      viewerEl.innerHTML = `<div class="empty-state">nothing selected.<br>press "+ new layer" to write your first one.</div>`;
      return;
    }

    if(state.mode === 'new' || state.mode === 'edit'){
      const entry = state.mode === 'edit' ? state.entries.find(e => e.id === state.activeId) : null;

      const titleLabel = document.createElement('label');
      titleLabel.className = 'field-label'; titleLabel.textContent = 'Title';
      viewerEl.appendChild(titleLabel);

      const titleInput = document.createElement('input');
      titleInput.className = 'title-input';
      titleInput.placeholder = 'WEIRD';
      titleInput.value = entry ? entry.title : '';
      viewerEl.appendChild(titleInput);

      const bodyLabel = document.createElement('label');
      bodyLabel.className = 'field-label'; bodyLabel.textContent = 'Content';
      viewerEl.appendChild(bodyLabel);

      const ta = document.createElement('textarea');
      ta.placeholder = 'Begin typing...';
      ta.value = entry ? entry.body : '';
      viewerEl.appendChild(ta);

      const foot    = document.createElement('div'); foot.className = 'viewer-foot';
      const wc      = document.createElement('span'); wc.className = 'wordcount'; wc.style.fontSize='11px'; wc.style.color='var(--ink-dim)';
      wc.textContent = wordCount(ta.value);
      ta.addEventListener('input', () => { wc.textContent = wordCount(ta.value); });

      const actions    = document.createElement('div'); actions.className = 'actions';
      const cancelBtn  = document.createElement('button'); cancelBtn.className = 'btn'; cancelBtn.textContent = 'discard';
      cancelBtn.addEventListener('click', () => {
        state.mode = state.entries.length ? 'view' : 'empty';
        if(state.entries.length && !state.entries.find(e=>e.id===state.activeId)) state.activeId = state.entries[0].id;
        render();
      });

      const saveBtn = document.createElement('button'); saveBtn.className = 'btn primary'; saveBtn.textContent = 'save layer';
      saveBtn.addEventListener('click', async () => {
        const title = titleInput.value.trim() || 'Untitled';
        const body  = ta.value;
        try{
          let saved;
          if(state.mode === 'edit' && entry){ saved = await apiUpdate(entry.id, title, body); Object.assign(entry, saved); }
          else { saved = await apiCreate(title, body); state.entries.push(saved); }
          await openEntry(saved);
        } catch(e){ showToast('Could not save: ' + e.message); }
      });

      actions.appendChild(cancelBtn); actions.appendChild(saveBtn);
      foot.appendChild(wc); foot.appendChild(actions);
      viewerEl.appendChild(foot);
      titleInput.focus();
      return;
    }

    if(state.mode === 'view'){
      const entry = state.entries.find(e => e.id === state.activeId);
      if(!entry){ state.mode = state.entries.length ? 'view' : 'empty'; if(state.entries.length) state.activeId = state.entries[0].id; render(); return; }

      const head       = document.createElement('div'); head.className = 'viewer-head';
      const layerLabel = document.createElement('div'); layerLabel.className = 'viewer-layer';
      layerLabel.textContent = `${fmtLayer(entry.number)} — ${entry.title}`;
      const replayBtn  = document.createElement('button'); replayBtn.className = 'replay-btn'; replayBtn.textContent = '🔊 replay';
      replayBtn.addEventListener('click', () => playAnnouncement(entry));
      head.appendChild(layerLabel); head.appendChild(replayBtn);
      viewerEl.appendChild(head);

      const body = document.createElement('div'); body.className = 'read-body'; body.textContent = entry.body || '(empty)';
      viewerEl.appendChild(body);

      const foot    = document.createElement('div'); foot.className = 'viewer-foot';
      const wc      = document.createElement('span'); wc.style.fontSize='11px'; wc.style.color='var(--ink-dim)';
      wc.textContent = wordCount(entry.body || '');
      const actions = document.createElement('div'); actions.className = 'actions';
      const editBtn = document.createElement('button'); editBtn.className = 'btn'; editBtn.textContent = 'edit';
      editBtn.addEventListener('click', () => { state.mode = 'edit'; render(); });
      const delBtn  = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.textContent = 'delete';
      delBtn.addEventListener('click', async () => {
        if(!confirm('Delete this layer permanently?')) return;
        try{
          await apiDelete(entry.id);
          state.entries  = state.entries.filter(e => e.id !== entry.id);
          state.activeId = state.entries.length ? state.entries[0].id : null;
          state.mode     = state.entries.length ? 'view' : 'empty';
          render();
        } catch(e){ showToast('Could not delete: ' + e.message); }
      });
      actions.appendChild(editBtn); actions.appendChild(delBtn);
      foot.appendChild(wc); foot.appendChild(actions);
      viewerEl.appendChild(foot);
      return;
    }
  }

  function render(){ renderList(); renderViewer(); }

  document.getElementById('newBtn').addEventListener('click', () => { state.mode = 'new'; render(); });

  async function init(){
    state.mode = 'loading'; render();
    try{
      state.entries = await apiList();
      state.mode = state.entries.length ? 'empty' : 'empty';
    } catch(e){
      state.mode = 'error';
    }
    render();
  }

  init();
})();
