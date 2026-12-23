/* cue renderer — UI state, mic capture, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const cue = window.cue; // exposed by preload
  const $ = (s) => document.querySelector(s);
  const isWindows = cue.platform === 'win32';
  const isMac = cue.platform === 'darwin';

  // ---- paint icons -------------------------------------------------------
  $('#logo-btn').innerHTML = icon('logo', { size: 18 });
  $('.tb-mic-icon').innerHTML = icon('mic', { size: 14 });
  $('.tb-hide .chev').innerHTML = icon('chevron-down', { size: 14 });
  $('#quit-btn').innerHTML = icon('x', { size: 14 });
  document.querySelector('.act[data-mode="assist"] .ic').innerHTML = icon('sparkles', { size: 16 });
  document.querySelector('.act[data-mode="say"] .ic').innerHTML = icon('wand-sparkles', { size: 16 });
  document.querySelector('.act[data-mode="followup"] .ic').innerHTML = icon('message-circle', { size: 16 });
  document.querySelector('.act[data-mode="recap"] .ic').innerHTML = icon('refresh-cw', { size: 16 });
  $('#smart-toggle .ic').innerHTML = icon('zap', { size: 14 });
  $('#more-btn').innerHTML = icon('more-horizontal', { size: 18 });
  $('#send-btn').innerHTML = icon('arrow-up', { size: 17, stroke: 2.4 });
  $('#close-sidebar-btn').innerHTML = icon('x', { size: 14 });
  const prepIcons = { resume: 'file-text', jd: 'briefcase', stories: 'target', salary: 'circle-dollar-sign' };
  document.querySelectorAll('#prep-status .prep-item').forEach((el) => {
    const glyph = el.querySelector('.pi');
    if (glyph) glyph.innerHTML = icon(prepIcons[el.dataset.field] || 'file-text', { size: 12 });
  });
  const clearIC = document.querySelector('#clear-transcript-btn .ic');
  if (clearIC) clearIC.innerHTML = icon('trash-2', { size: 15 });

  // ---- state -------------------------------------------------------------
  let settings = null;
  let whisperOverview = null;
  let busy = false;
  let aiEl = null;       // current streaming <div class="ai-text">
  let caretEl = null;
  let streamingTextNode = null;
  let currentResponseText = '';
  let pendingTokens = '';
  let tokenFrame = 0;
  let activeResponseGroup = null;
  let activeCopyButton = null;
  let captureActive = false;
  let interviewerTurnCount = 0;

  const messages = $('#messages');

  function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // Small, safe Markdown subset. It keeps model structure readable without
  // permitting arbitrary HTML, scriptable links, or embedded content.
  function renderMarkdown(text) {
    const lines = text.split('\n');
    let html = '', inCode = false, listType = null, buf = [];
    const flushP = () => {
      if (!buf.length) return;
      html += '<p>' + buf.map(inline).join('<br>') + '</p>';
      buf = [];
    };
    const closeList = () => {
      if (!listType) return;
      html += `</${listType}>`;
      listType = null;
    };
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_]+)__/g, '<strong>$1</strong>')
      .replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, '$1<em>$2</em>');
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        if (!inCode) { flushP(); closeList(); html += '<pre><code>'; inCode = true; }
        else { html += '</code></pre>'; inCode = false; }
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      const heading = /^(#{1,3})\s+(.+)$/.exec(line.trim());
      if (heading) {
        flushP(); closeList();
        const level = Math.min(heading[1].length + 1, 4);
        html += `<h${level}>${inline(heading[2])}</h${level}>`;
        continue;
      }
      const unordered = /^\s*[-*]\s+(.+)$/.exec(line);
      const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
      if (unordered || ordered) {
        flushP();
        const nextType = unordered ? 'ul' : 'ol';
        if (listType !== nextType) { closeList(); html += `<${nextType}>`; listType = nextType; }
        html += '<li>' + inline((unordered || ordered)[1]) + '</li>';
        continue;
      }
      const quote = /^\s*>\s?(.+)$/.exec(line);
      if (quote) { flushP(); closeList(); html += '<blockquote>' + inline(quote[1]) + '</blockquote>'; continue; }
      if (/^\s*(?:---+|___+)\s*$/.test(line)) { flushP(); closeList(); html += '<hr>'; continue; }
      if (line.trim() === '') { flushP(); closeList(); continue; }
      closeList();
      buf.push(line.trim());
    }
    flushP(); closeList(); if (inCode) html += '</code></pre>';
    return html;
  }

  function setEmptyStateVisible(visible) {
    const empty = document.getElementById('empty-state');
    if (empty) empty.classList.toggle('hidden', !visible);
  }

  function clearMessages() {
    messages.querySelectorAll('.response-group, .user-bubble, .ai-text').forEach((el) => el.remove());
    aiEl = null;
    caretEl = null;
    streamingTextNode = null;
    currentResponseText = '';
    pendingTokens = '';
    activeResponseGroup = null;
    activeCopyButton = null;
    if (tokenFrame) cancelAnimationFrame(tokenFrame);
    tokenFrame = 0;
    setEmptyStateVisible(true);
  }

  function addUserBubble(text) {
    setEmptyStateVisible(false);
    const b = document.createElement('div');
    b.className = 'user-bubble';
    b.textContent = text;
    messages.appendChild(b);
  }

  function startAi(small) {
    setEmptyStateVisible(false);
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    currentResponseText = '';
    pendingTokens = '';
    streamingTextNode = document.createTextNode('');
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(streamingTextNode);
    aiEl.appendChild(caretEl);
    messages.appendChild(aiEl);
  }

  function sizeLatestResponse() {
    const latest = messages.querySelector('.response-group.latest');
    if (!latest) return;
    const style = getComputedStyle(messages);
    const room = messages.clientHeight - parseFloat(style.paddingTop || 0) - parseFloat(style.paddingBottom || 0);
    latest.style.minHeight = Math.max(0, Math.floor(room)) + 'px';
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(sizeLatestResponse).observe(messages);

  function scrollToResponseTop(group) {
    if (!group.isConnected) return;
    const offset = group.getBoundingClientRect().top - messages.getBoundingClientRect().top;
    const style = getComputedStyle(messages);
    messages.scrollTo({ top: messages.scrollTop + offset - parseFloat(style.paddingTop || 0), behavior: 'auto' });
  }

  function isNearBottom(el, threshold = 72) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
  }

  function flushTokenBuffer() {
    tokenFrame = 0;
    if (!pendingTokens) return;
    const shouldFollow = isNearBottom(messages);
    const chunk = pendingTokens;
    pendingTokens = '';
    currentResponseText += chunk;
    if (streamingTextNode) streamingTextNode.appendData(chunk);
    // A new answer stays pinned at its top while it streams (see llm:start); only loose
    // text outside an answer follows the bottom.
    if (shouldFollow && !activeResponseGroup) messages.scrollTop = messages.scrollHeight;
  }

  function appendToken(t) {
    if (!aiEl) startAi(false);
    pendingTokens += t;
    if (busy) armBusyFailsafe();
    if (!tokenFrame) tokenFrame = requestAnimationFrame(flushTokenBuffer);
  }

  function finalizeAi(cancelled) {
    if (!aiEl) return;
    if (tokenFrame) cancelAnimationFrame(tokenFrame);
    tokenFrame = 0;
    flushTokenBuffer();
    const raw = currentResponseText.trim()
      ? currentResponseText
      : (cancelled ? 'Stopped before an answer came back.' : 'No answer came back. Try again, or switch models in Settings.');
    aiEl.innerHTML = renderMarkdown(raw);
    if (activeResponseGroup) activeResponseGroup.dataset.responseText = raw;
    if (activeCopyButton) activeCopyButton.disabled = !raw;
    aiEl = null;
    caretEl = null;
    streamingTextNode = null;
    currentResponseText = '';
    pendingTokens = '';
    activeResponseGroup = null;
    activeCopyButton = null;
  }

  let busyFailsafe = null;
  function armBusyFailsafe() {
    clearTimeout(busyFailsafe);
    busyFailsafe = setTimeout(() => setBusy(false), 40000);
  }

  const sendTitleIdle = 'Send question';
  function setBusy(v) {
    busy = v;
    const send = $('#send-btn');
    send.classList.toggle('busy', v);
    send.setAttribute('aria-busy', String(v));
    // While an answer streams the send button becomes Stop, so a slow or wrong answer never traps the user.
    send.innerHTML = v ? icon('stop-square', { size: 14 }) : icon('arrow-up', { size: 17, stroke: 2.4 });
    send.setAttribute('aria-label', v ? 'Stop answer' : sendTitleIdle);
    messages.setAttribute('aria-busy', String(v));
    messages.setAttribute('aria-live', v ? 'off' : 'polite');
    document.querySelectorAll('.act').forEach((button) => { button.disabled = v; });
    clearTimeout(busyFailsafe);
    // Failsafe: main has a 25s stream watchdog that always sends llm:done/llm:error, but if a
    // terminal event is ever lost the whole UI stays frozen — self-clear after a generous window.
    if (v) armBusyFailsafe();
  }

  // ---- transcript helpers ------------------------------------------------
  // NOTE: The old transcript-list element was renamed to ts-list.
  // These helpers are now deprecated but kept for compatibility.
  // The main sidebar uses appendTranscriptHistoryTurn() instead.
  let transcriptInterimEl = null;

  // FIX #1: Updated to use ts-list instead of non-existent transcript-list

  function clearTranscriptInterim() {
    if (transcriptInterimEl) {
      transcriptInterimEl.remove();
      transcriptInterimEl = null;
    }
  }

  // ---- toast helper ------------------------------------------------------
  // FIX #7: Toast queue system — ensures latest toast wins cleanly without stacking
  let toastTimer = null;
  let toastFadeTimer = null;
  function showToast(message, ms) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.getElementById('app').appendChild(el);
    }
    // Clear any pending timers to prevent overlap
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    // Immediately update content (no stacking)
    el.textContent = message;
    el.classList.add('show');
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, ms);
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const fallback = document.createElement('textarea');
      fallback.value = text;
      fallback.setAttribute('readonly', '');
      fallback.className = 'copy-fallback';
      document.body.appendChild(fallback);
      fallback.select();
      const copied = document.execCommand('copy');
      fallback.remove();
      return copied;
    }
  }

  // ---- actions -----------------------------------------------------------
  function runMode(mode, text) {
    if (busy) return;
    setBusy(true);
    cue.ask({ mode, text: text || '' });
  }

  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  // ========== SMART AUTO-FILL SYSTEM ==========
  // Track whether the current input text came from STT auto-fill (Them channel)
  let inputFromSTT = false;
  let sttFillTimer = null;
  let questionFinalizeTimer = null;
  let softClearTimer = null;
  let userSpeechStart = null;

  // Question history for undo (Ctrl+Z)
  const questionHistory = [];
  const MAX_QUESTION_HISTORY = 10;

  // ---- Question completeness detection ----
  function isLikelyCompleteQuestion(text) {
    const trimmed = (text || '').trim();
    
    // Must be substantial (not just filler words)
    if (trimmed.length < 12) return false;
    
    // High confidence: ends with question mark
    if (/\?$/.test(trimmed)) return true;
    
    // High confidence: behavioral interview patterns (these are complete even without ?)
    const behavioralPatterns = [
      /tell me about a time/i,
      /give me an example/i,
      /describe a (situation|time|project|challenge)/i,
      /walk me through/i,
      /can you (tell|describe|explain|share)/i,
      /what (was|were|is|are) your/i,
      /how (did|do|would) you/i,
      /why (did|do|are|should)/i,
      /what (did|do|would) you/i,
      /tell me about yourself/i,
      /tell me about your/i,
      /what.{1,30}(biggest|greatest|most|hardest|proudest)/i,
      /have you ever/i
    ];
    if (behavioralPatterns.some(p => p.test(trimmed))) return true;
    
    // Medium confidence: question starters with substantial content
    const questionStarters = /^(what|how|why|when|where|who|which|tell|describe|explain|can|could|would|should|have|did|do|is|are|was|were)/i;
    if (questionStarters.test(trimmed) && trimmed.length > 25) return true;
    
    // Medium confidence: ends with common question endings
    if (/(about that|for us|to us|with you|for you|about it|to share|you handle|you approach|your experience|your background)\s*$/i.test(trimmed)) return true;
    
    return false;
  }

  // ---- Get question confidence level ----
  function getQuestionConfidence(text) {
    const trimmed = (text || '').trim();
    if (trimmed.length < 8) return 'low';
    if (/\?$/.test(trimmed)) return 'high';
    if (isLikelyCompleteQuestion(trimmed)) return 'medium';
    if (trimmed.length > 20) return 'accumulating';
    return 'low';
  }

  // ---- Update visual state based on question readiness ----
  // FIX #8: Batch class updates to avoid flicker
  function updateQuestionReadyState() {
    const text = input.value;
    const confidence = getQuestionConfidence(text);
    
    // Batch the class changes to minimize repaints
    const shouldBeReady = confidence === 'high' || confidence === 'medium';
    const shouldBeAccumulating = confidence === 'accumulating';
    
    // Only update if state actually changed
    const isReady = composer.classList.contains('stt-ready');
    const isAccumulating = composer.classList.contains('stt-accumulating');
    
    if (shouldBeReady !== isReady || shouldBeAccumulating !== isAccumulating) {
      composer.classList.remove('stt-ready', 'stt-accumulating');
      if (shouldBeReady) {
        composer.classList.add('stt-ready');
      } else if (shouldBeAccumulating) {
        composer.classList.add('stt-accumulating');
      }
    }
    
    updateSendButtonState(); // FIX #9: Keep send button in sync
  }
  
  // FIX #9: Send button visual "ready" state
  function updateSendButtonState() {
    const sendBtn = document.getElementById('send-btn');
    if (!sendBtn) return;
    
    const hasText = input.value.trim().length > 0;
    const isReady = composer.classList.contains('stt-ready');
    
    sendBtn.classList.toggle('ready', hasText && isReady);
    sendBtn.classList.toggle('has-text', hasText);
  }

  // ---- Save question to history for undo ----
  function saveToQuestionHistory(text) {
    if (!text || text.trim().length < 5) return;
    
    // Don't save duplicates
    const last = questionHistory[questionHistory.length - 1];
    if (last && last.text === text.trim()) return;
    
    questionHistory.push({
      text: text.trim(),
      timestamp: Date.now()
    });
    
    // Keep only recent history
    while (questionHistory.length > MAX_QUESTION_HISTORY) {
      questionHistory.shift();
    }
    
    updateHistoryBadge(); // FIX #14: Update badge when history changes
  }
  
  // FIX #14: History button badge showing count
  function updateHistoryBadge() {
    const historyBtn = document.getElementById('history-btn');
    if (!historyBtn) return;
    
    // Remove existing badge if any
    let badge = historyBtn.querySelector('.history-badge');
    
    const count = questionHistory.length;
    if (count > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'history-badge';
        historyBtn.appendChild(badge);
      }
      badge.textContent = count > 9 ? '9+' : count;
      badge.style.display = '';
    } else if (badge) {
      badge.style.display = 'none';
    }
  }

  // ---- Restore last question from history (Ctrl+Z) ----
  function restoreLastQuestion() {
    const last = questionHistory.pop();
    if (last) {
      input.value = last.text;
      inputFromSTT = true;
      lastSTTValue = last.text; // FIX #8: Track restored value for edit detection
      composer.classList.add('stt-filling');
      updateQuestionReadyState();
      syncPlaceholder();
      updateHistoryBadge(); // Update badge after removing from history
      showToast('Question restored', 1500);
      return true;
    }
    showToast('No question to restore', 1500);
    return false;
  }

  // ---- Hard clear (called when user explicitly clears or types) ----
  // FIX #10: Add option to show toast when clearing
  function hardClearSTTFill(showUndoHint = false) {
    const hadContent = input.value.trim().length > 0;
    saveToQuestionHistory(input.value);
    input.value = '';
    inputFromSTT = false;
    lastSTTValue = ''; // FIX #6: Clear the tracked STT value
    userSpeechStart = null;
    composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    clearTimeout(softClearTimer);
    clearTimeout(questionFinalizeTimer);
    clearTimeout(sttFillTimer);
    clearInputInterim(); // FIX #5: Clear interim when clearing input
    syncPlaceholder();
    updateSendButtonState(); // FIX #9
    updateHistoryBadge(); // FIX #14
    
    // FIX #10: Show undo hint when explicitly cleared
    if (showUndoHint && hadContent) {
      const undoHint = isWindows ? 'Ctrl+Z to undo' : '⌘Z to undo';
      showToast(`Cleared · ${undoHint}`, 2000);
    }
  }

  // ---- Reset soft-clear state (interviewer spoke again) ----
  // FIX #16: Reset userSpeechStart properly when cancelSoftClear is called
  function cancelSoftClear() {
    userSpeechStart = null; // Reset timestamp so next soft-clear starts fresh
    clearTimeout(softClearTimer);
    composer.classList.remove('stt-dimmed');
  }

  function syncPlaceholder() {
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 66) + 'px';
  }
  
  // FIX #6: Track last STT value to detect substantial edits vs minor corrections
  let lastSTTValue = '';
  
  input.addEventListener('input', () => {
    const currentValue = input.value;
    
    // FIX #5: Clear interim text when user starts typing
    clearInputInterim();
    
    // FIX #6: Only detach from STT mode if edit is substantial
    // Minor corrections (typo fixes, small additions) should keep STT mode
    if (inputFromSTT && lastSTTValue) {
      const lengthDiff = Math.abs(currentValue.length - lastSTTValue.length);
      const isCleared = currentValue.trim().length === 0;
      const isSubstantialChange = lengthDiff > lastSTTValue.length * 0.3 || isCleared;
      
      if (isSubstantialChange) {
        // User made a major change — detach from STT mode
        saveToQuestionHistory(lastSTTValue);
        inputFromSTT = false;
        lastSTTValue = '';
        composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
        clearTimeout(softClearTimer);
        clearTimeout(questionFinalizeTimer);
      }
      // Minor edits: keep inputFromSTT = true, just update visual state
    } else if (!inputFromSTT) {
      // User typing from scratch — standard behavior
      composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    }
    
    syncPlaceholder();
    updateSendButtonState(); // FIX #9: Update send button on input change
  });
  input.addEventListener('focus', () => { composer.classList.add('focused'); placeholder.classList.add('hidden'); });
  input.addEventListener('blur', () => { composer.classList.remove('focused'); syncPlaceholder(); });
  $('#input-area').addEventListener('click', () => input.focus());

  function consumeComposerText() {
    const text = input.value.trim();
    const wasFromSTT = inputFromSTT;
    if (text) hardClearSTTFill(false);
    return { text, wasFromSTT };
  }

  function send() {
    if (busy) return;
    const { text, wasFromSTT } = consumeComposerText();
    if (!text) { runMode('assist', ''); return; }
    // If text came from STT (interviewer question), use answerThis mode
    // Otherwise use ask mode (user typed their own question)
    runMode(wasFromSTT ? 'answerThis' : 'ask', text);
  }

  function assistFromComposer() {
    if (busy) return;
    const { text } = consumeComposerText();
    runMode('assist', text);
  }

  function answerWhatShouldISay() {
    if (busy) return;
    const { text, wasFromSTT } = consumeComposerText();
    // Text cue filled in from the interviewer's speech lags the live transcript (a sentence
    // still being spoken is not in it yet), so that case answers from the transcript, which
    // main brings up to date first. Text the user typed or edited is answered as written.
    if (text && !wasFromSTT) {
      runMode('answerThis', text);
      return;
    }
    // While listening, the question may still be on its way to the transcript: main
    // waits for it before answering, so only stop here when nothing is being heard.
    if (!interviewerTurnCount && !captureActive) {
      showToast('cue is starting to listen. Wait for the question, or paste it here', 2800);
      input.focus();
      return;
    }
    runMode('say', '');
  }

  document.querySelectorAll('.act').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.mode === 'say') answerWhatShouldISay();
      else if (btn.dataset.mode === 'assist') assistFromComposer();
      else runMode(btn.dataset.mode, '');
    });
  });

  function stopAnswer() {
    if (!busy) return;
    cue.askCancel();
    showToast('Stopped', 1200);
  }
  $('#send-btn').addEventListener('click', () => { if (busy) stopAnswer(); else send(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !busy) return;
    // Esc closes dialogs first; only stop an answer when nothing modal is open.
    if (!$('#settings-scrim').classList.contains('hidden')) return;
    if (!$('#onboard-scrim').classList.contains('hidden')) return;
    if (!$('#consent-scrim').classList.contains('hidden')) return;
    if (document.activeElement === input && input.value.trim()) return; // Esc clears typed text instead
    e.preventDefault();
    stopAnswer();
  });
  input.addEventListener('keydown', (e) => {
    // Ctrl+Z / Cmd+Z: restore last question if input is empty
    if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !input.value.trim()) {
      e.preventDefault();
      restoreLastQuestion();
      return;
    }
    // Escape: clear the input (with undo hint)
    if (e.key === 'Escape' && input.value.trim()) {
      e.preventDefault();
      hardClearSTTFill(true); // FIX #10: Show undo hint
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); send(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (e.shiftKey) answerWhatShouldISay();
      else assistFromComposer();
    }
  });

  cue.on('shortcut:assist', assistFromComposer);
  cue.on('shortcut:say', answerWhatShouldISay);
  
  // FIX #13: Global keyboard shortcut for force-answer (Ctrl+Shift+A / Cmd+Shift+A)
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+A / Cmd+Shift+A: Force answer current question immediately
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (input.value.trim()) {
        send();
      } else if (inputFromSTT || composer.classList.contains('stt-filling')) {
        // Even if question seems incomplete, force send
        send();
      } else {
        showToast('No question to answer', 1500);
      }
    }
  });
  
  // FIX #4: Add tooltip with keyboard shortcuts to send button
  const sendBtn = document.getElementById('send-btn');
  if (sendBtn) {
    const forceKey = isWindows ? 'Ctrl+Shift+A' : '⌘⇧A';
  }

  // Smart toggle
  const smartBtn = $('#smart-toggle');
  smartBtn.addEventListener('click', async () => {
    const previous = !!settings.smart;
    settings.smart = !previous;
    renderSmartPill();
    try {
      settings = await cue.settingsSet({ smart: settings.smart });
      updateSmartTooltip();
      showToast(modelToast(), 1800);
    } catch (error) {
      settings.smart = previous;
      renderSmartPill();
      showStatus('Could not save Smart mode: ' + (error?.message || String(error)));
    }
  });

  // Hide / collapse
  function toggleHide() {
    const collapsed = $('#panel').classList.toggle('collapsed');
    $('#hide-btn').classList.toggle('collapsed', collapsed);
    $('#live-dot').style.display = collapsed ? 'none' : '';
    document.body.classList.toggle('is-collapsed', collapsed);
    cue.setWindowCollapsed(collapsed);
  }
  $('#hide-btn').addEventListener('click', toggleHide);
  cue.on('hide:toggle', toggleHide);

  let quitRequested = false;
  async function prepareToQuit() {
    if (quitRequested) return;
    quitRequested = true;
    $('#quit-btn').disabled = true;
    if (!scrim.classList.contains('hidden')) {
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = null;
      const saved = await saveSettings();
      if (!saved) {
        // Stop main's unresponsive-renderer fallback while the user decides.
        // Quitting anyway keeps the last valid on-disk file intact.
        cue.quitCancelled();
        const quitWithoutSaving = window.confirm(
          'cue could not save these settings.\n\nChoose OK to quit without saving the latest edits, or Cancel to stay open and try again. Your previously saved data will remain intact.'
        );
        if (quitWithoutSaving) {
          cue.quit();
          return;
        }
        quitRequested = false;
        $('#quit-btn').disabled = false;
        return;
      }
    }
    cue.quit();
    // If shutdown is vetoed by the OS, leave the control usable.
    setTimeout(() => {
      quitRequested = false;
      const quitButton = $('#quit-btn');
      if (quitButton) quitButton.disabled = false;
    }, 2500);
  }
  // cue has no dock/taskbar icon, so an accidental Quit click is hard to recover from.
  // First click arms the button; a second click within a few seconds confirms.
  function armConfirm(button, { label, onConfirm, replace = false, ms = 3000 }) {
    let timer = null;
    let labelEl = null;
    let idleHtml = '';
    const disarm = () => {
      clearTimeout(timer);
      timer = null;
      button.classList.remove('armed');
      if (replace) button.innerHTML = idleHtml;
      else if (labelEl) labelEl.remove();
      labelEl = null;
    };
    button.addEventListener('click', (event) => {
      if (timer) { disarm(); onConfirm(event); return; }
      button.classList.add('armed');
      if (replace) {
        idleHtml = button.innerHTML;
        button.textContent = label;
      } else {
        labelEl = document.createElement('span');
        labelEl.className = 'confirm-label';
        labelEl.textContent = label;
        button.appendChild(labelEl);
      }
      timer = setTimeout(disarm, ms);
    });
    button.addEventListener('blur', () => { if (timer) disarm(); });
    button.addEventListener('keydown', (event) => { if (event.key === 'Escape' && timer) { event.stopPropagation(); disarm(); } });
  }
  armConfirm($('#quit-btn'), {
    label: 'Quit?',
    onConfirm: prepareToQuit
  });

  // ---- always-on listening ----
  // Main runs this with a fresh user gesture for each display-capture request.
  window.cueStartListening = async () => {
    await startSystemAudio();
  };
  async function ensureListening() {
    try {
      captureActive = await cue.captureEnsure();
      if (!captureActive) return false;
      void startMic();
      return true;
    } catch (error) {
      cue.log('could not start listening: ' + error.message);
      return false;
    }
  }

  // ---- microphone picker (top bar) ----
  // Lists every connected mic plus the Windows default. The choice is saved and applied
  // at once; a saved mic that is not connected falls back to the default until it is back.
  const micSelect = $('#mic-select');
  const micPicker = $('#mic-picker');
  let micFallbackNoticeShown = false;
  // "Default - Microphone (1200W Camera) (0c45:6366)" -> "1200W Camera"
  function cleanDeviceLabel(label) {
    const name = String(label || '')
      .replace(/^(Default|Communications) - /, '')
      .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
      .trim();
    const wrapped = /^Microphone \((.+)\)$/i.exec(name);
    return wrapped ? wrapped[1].trim() : name;
  }
  async function listMics() {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    } catch (_) { return []; }
  }
  function savedMic() {
    const saved = settings && settings.micDevice;
    return saved && (saved.id || saved.label) ? saved : null;
  }
  // The saved choice resolved against the mics connected right now: by id, then by name.
  async function resolveMicDeviceId(mics) {
    const saved = savedMic();
    if (!saved) return '';
    const list = mics || await listMics();
    const byId = saved.id && list.find((d) => d.deviceId === saved.id);
    if (byId) return byId.deviceId;
    const byLabel = saved.label && list.find((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && cleanDeviceLabel(d.label) === saved.label);
    return byLabel ? byLabel.deviceId : '';
  }
  async function renderMicPicker() {
    if (!micSelect || micSelect.matches(':focus')) return; // don't rebuild an open list
    const mics = await listMics();
    const defaultMic = mics.find((d) => d.deviceId === 'default');
    const realMics = mics.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
    const selectedId = await resolveMicDeviceId(mics);
    const saved = savedMic();
    const options = [{ value: '', text: defaultMic && defaultMic.label ? `Default (${cleanDeviceLabel(defaultMic.label)})` : 'Default mic' }]
      .concat(realMics.map((d, i) => ({ value: d.deviceId, text: cleanDeviceLabel(d.label) || `Microphone ${i + 1}` })));
    // A saved mic that is unplugged stays visible, so it is clear what cue fell back from.
    if (saved && !selectedId) options.push({ value: '__missing__', text: `${saved.label || 'Saved mic'} (not connected)`, disabled: true });
    micSelect.replaceChildren(...options.map((o) => {
      const el = document.createElement('option');
      el.value = o.value;
      el.textContent = o.text;
      if (o.disabled) el.disabled = true;
      return el;
    }));
    micSelect.value = selectedId;
    const fellBack = !!(saved && !selectedId);
    micPicker.classList.toggle('fallback', fellBack);
    const current = options.find((o) => o.value === micSelect.value);
    micSelect.setAttribute('aria-label', fellBack
      ? `Microphone: ${saved.label || 'your saved mic'} is not connected, using ${current ? current.text : 'the default mic'}`
      : `Microphone: ${current ? current.text : 'default'}`);
    if (fellBack && !micFallbackNoticeShown) {
      micFallbackNoticeShown = true;
      showStatus(`${saved.label || 'Your picked mic'} is not connected, so cue is using ${current ? current.text : 'the default mic'}. It switches back when that mic is plugged in.`);
    }
    if (!fellBack) micFallbackNoticeShown = false;
  }
  micSelect.addEventListener('change', async () => {
    const id = micSelect.value;
    const label = id ? (micSelect.selectedOptions[0]?.textContent || '') : '';
    try {
      settings = await cue.settingsSet({ micDevice: { id, label } });
    } catch (error) {
      showStatus('Could not save the microphone choice: ' + (error?.message || String(error)));
      return;
    }
    cue.log('microphone switched to ' + (label || 'the default mic'));
    showToast('Mic: ' + (label || micSelect.selectedOptions[0]?.textContent || 'default'), 1800);
    micSelect.blur();
    await renderMicPicker();
    // Reconnect straight away on the new device.
    stopMic();
    nextMicTryAt = 0;
    listeningWatchdog();
  });

  // A source can stop without an error: a headset is unplugged, the default device
  // changes, or Windows hands the device to another app. Each source reports when it
  // last delivered audio (it delivers silence too, ~4 times a second); a source that has
  // gone quiet for 5 s, or is missing, is restarted.
  const SOURCE_STALE_MS = 5000;
  const MIC_RETRY_MS = 8000;
  const lastPcmAt = { mic: 0, system: 0 };
  let nextMicTryAt = 0;
  function listeningWatchdog() {
    if (!captureActive) return;
    const now = Date.now();
    if (micStream && now - lastPcmAt.mic > SOURCE_STALE_MS) {
      cue.log('mic delivered no audio for 5 s; restarting it');
      stopMic();
    }
    if (!micStream && !micStartAttempt && now >= nextMicTryAt) {
      nextMicTryAt = now + MIC_RETRY_MS;
      void startMic();
    }
    if ((sysStream || systemCapture?.native) && now - lastPcmAt.system > (systemHasPcm ? SOURCE_STALE_MS : SYSTEM_FIRST_PCM_MS)) {
      stopSystemAudio();
      setSystemAudioIssue('The audio track stopped delivering samples. Check your output device and retry.');
    }
    if (isWindows && !systemCapture && !sysStarting) cue.startListening(); // main throttles retries
  }
  setInterval(listeningWatchdog, 2500);

  // ---- live strip: what cue hears right now, above the input box ----
  // Each source shows whether it delivers audio and pulses while it hears sound; the
  // words appear as they are heard, italic while still being recognised, solid once final.
  const liveStrip = $('#live-strip');
  const liveLines = $('#live-lines');
  const liveTitle = liveStrip.querySelector('.live-title');
  const liveSources = {
    mic: { el: liveStrip.querySelector('.live-src[data-src="mic"]'), name: 'Mic' },
    system: { el: liveStrip.querySelector('.live-src[data-src="system"]'), name: 'PC audio' },
  };
  const systemDetails = $('#pc-audio-details');
  const systemStatus = $('#pc-audio-status');
  const systemOutput = $('#pc-audio-output');
  const systemRetry = $('#pc-audio-retry');
  const soundSettings = $('#pc-audio-settings');
  soundSettings.hidden = !isWindows;
  systemRetry.hidden = !isWindows && !isMac;
  liveSources.system.el.addEventListener('click', () => {
    systemDetails.hidden = !systemDetails.hidden;
    liveSources.system.el.setAttribute('aria-expanded', String(!systemDetails.hidden));
    if (!systemDetails.hidden) {
      paintLiveSources();
      void refreshSystemOutput();
    }
  });
  systemRetry.addEventListener('click', async () => {
    if (!captureActive && !await ensureListening()) {
      setSystemAudioIssue('Listening could not start. Check the transcription provider in Settings → Audio, then retry.');
      return;
    }
    if (sysStarting) return;
    stopSystemAudio();
    cue.startListening(true);
  });
  soundSettings.addEventListener('click', async () => {
    try { await cue.openSoundSettings(); } catch (_) { showStatus('Open Windows Settings → System → Sound.'); }
  });

  async function refreshSystemOutput() {
    if (!isWindows) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const output = devices.find((device) => device.kind === 'audiooutput' && device.deviceId === 'default');
      systemOutput.hidden = !output?.label;
      setText(systemOutput, output?.label ? 'Windows output: ' + cleanDeviceLabel(output.label) : '');
    } catch (_) {
      systemOutput.hidden = true;
    }
  }
  const lastLoudAt = { mic: 0, system: 0 };
  const LIVE_LOUD_RMS = 300; // 16-bit RMS: above room noise, below normal speech
  const LIVE_SOURCE_FRESH_MS = 3000;
  const LIVE_TURN_GAP_MS = 2500; // a pause this long starts a new line for the same speaker
  const LIVE_MAX_LINES = 40;
  const LIVE_EMPTY_HTML = '<div class="live-empty">Words appear here as soon as they are heard.</div>';
  const liveTurn = { you: null, them: null };

  function noteLevel(source, buffer) {
    try {
      const samples = new Int16Array(buffer);
      let sum = 0, count = 0;
      for (let i = 0; i < samples.length; i += 4) { sum += samples[i] * samples[i]; count++; }
      if (count && Math.sqrt(sum / count) > LIVE_LOUD_RMS) lastLoudAt[source] = Date.now();
    } catch (_) { /* odd-sized buffer: skip the level, the audio is still sent */ }
  }

  function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

  function paintLiveSources() {
    const now = Date.now();
    const streams = { mic: micStream, system: sysStream || systemCapture?.native };
    let anyOn = false;
    for (const source of ['mic', 'system']) {
      const { el, name } = liveSources[source];
      const on = captureActive && !!streams[source] && (source !== 'system' || systemHasPcm) &&
        now - lastPcmAt[source] < LIVE_SOURCE_FRESH_MS;
      anyOn = anyOn || on;
      el.classList.toggle('on', on);
      el.classList.toggle('hearing', on && now - lastLoudAt[source] < 350);
      el.classList.toggle('missing', captureActive && !on);
      const connecting = source === 'system' && captureActive && sysStarting && !systemAudioIssue;
      setText(el.querySelector('.src-label'), on ? name : connecting ? name + ' connecting…' : name + ' off');
    }
    liveStrip.classList.toggle('off', !anyOn);
    setText(liveTitle, !captureActive ? 'Not listening' : anyOn ? 'Listening' : 'Connecting…');
    const systemReceiving = captureActive && streams.system && systemHasPcm && now - lastPcmAt.system < LIVE_SOURCE_FRESH_MS;
    const diagnosis = systemReceiving
      ? (lastLoudAt.system
        ? 'PC audio is connected. The green dot pulses when Cue hears sound.'
        : 'PC audio is connected and quiet. Play a sound to test it. The green dot should pulse.')
      : systemAudioIssue || (sysStarting
        ? (isMac ? 'Choose a screen and allow system audio in the system picker.' : 'Connecting to the Windows output device…')
        : !isWindows && !isMac ? 'System audio capture is unavailable on this platform.'
          : captureActive ? 'Waiting for audio samples. Play a sound to test the connection.' : 'Listening is inactive.');
    setText(systemStatus, diagnosis);
    systemRetry.disabled = sysStarting;
  }
  setInterval(paintLiveSources, 150);

  // The line for a speaker's current turn: reused while they keep talking, new after a
  // long pause or once the other speaker has said something since.
  function liveLineFor(channel, create) {
    const line = liveTurn[channel];
    const current = line && line.isConnected && Date.now() - Number(line.dataset.at || 0) < LIVE_TURN_GAP_MS &&
      (line === liveLines.lastElementChild || line.querySelector('.interim').textContent);
    if (current) return line;
    if (!create) return null;
    const empty = liveLines.querySelector('.live-empty');
    if (empty) empty.remove();
    const fresh = document.createElement('div');
    fresh.className = 'live-line ' + channel;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = channel === 'them' ? 'Them' : 'You';
    const body = document.createElement('span');
    body.className = 'body';
    const final = document.createElement('span');
    final.className = 'final';
    const interim = document.createElement('span');
    interim.className = 'interim';
    body.append(final, interim);
    fresh.append(who, body);
    liveLines.appendChild(fresh);
    while (liveLines.children.length > LIVE_MAX_LINES) liveLines.firstElementChild.remove();
    liveTurn[channel] = fresh;
    return fresh;
  }

  // Keeps the newest words in view unless the user scrolled back in the strip.
  function updateLiveLines(change) {
    const atBottom = liveLines.scrollHeight - liveLines.scrollTop - liveLines.clientHeight < 24;
    change();
    if (atBottom) liveLines.scrollTop = liveLines.scrollHeight;
  }

  function showLiveInterim(channel, text) {
    updateLiveLines(() => {
      const line = liveLineFor(channel, !!text);
      if (!line) return;
      const final = line.querySelector('.final').textContent;
      setText(line.querySelector('.interim'), text ? (final ? ' ' : '') + text : '');
      line.dataset.at = String(Date.now());
      if (!text && !final) line.remove();
      if (!liveLines.children.length) liveLines.innerHTML = LIVE_EMPTY_HTML;
    });
  }

  function showLiveFinal(channel, text) {
    updateLiveLines(() => {
      const line = liveLineFor(channel, true);
      const final = line.querySelector('.final');
      final.textContent = final.textContent ? final.textContent + ' ' + text : text;
      line.querySelector('.interim').textContent = '';
      line.dataset.at = String(Date.now());
    });
  }

  function clearLiveLines() {
    liveTurn.you = null;
    liveTurn.them = null;
    liveLines.innerHTML = LIVE_EMPTY_HTML;
  }
  let deviceChangeTimer = null;
  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      clearTimeout(deviceChangeTimer);
      deviceChangeTimer = setTimeout(() => {
        if (!captureActive) return;
        cue.log('audio devices changed; reconnecting mic and PC audio to the current defaults');
        void renderMicPicker();
        stopMic();
        if (isWindows && !sysStarting) {
          stopSystemAudio();
          void refreshSystemOutput();
          cue.startListening(true);
        }
        nextMicTryAt = 0;
        listeningWatchdog();
      }, 1500);
    });
  }

  // Transcript toggle removed — sidebar now auto-opens with listening

  // Clear transcript
  const clearTranscriptBtn = document.getElementById('clear-transcript-btn');
  if (clearTranscriptBtn) {
    const clearTranscriptNow = async () => {
      // Save current input to history before clearing (for undo)
      saveToQuestionHistory(input.value);
      
      try {
        await cue.clearTranscript();
      } catch (error) {
        showStatus('Could not clear conversation history: ' + (error?.message || String(error)));
        return;
      }
      interviewerTurnCount = 0;
      clearMessages();
      clearLiveLines();
      // FIX #1: Use ts-list instead of non-existent transcript-list
      const list = document.getElementById('ts-list');
      if (list) list.innerHTML = '<div class="ts-placeholder">Conversation history will appear here when listening.</div>';
      transcriptInterimEl = null;
      clearTranscriptSidebar(); // clear the history sidebar too
      hardClearSTTFill(); // clear the input box too
      
      const undoHint = isWindows ? 'Ctrl+Z to undo' : '⌘Z to undo';
      showToast(`Transcript cleared · ${undoHint}`, 3500);
    };
    armConfirm(clearTranscriptBtn, {
      label: 'Click again to clear',
      replace: true,
      onConfirm: clearTranscriptNow
    });
  }

  // ---- capture: mic (renderer side) — uses AudioWorklet (modern, off-main-thread) ----
  let audioCtx = null, micStream = null, micWorklet = null;
  let micStartAttempt = null;
  let micRestartRequested = false;

  function closeAudioContext(context) {
    if (!context) return;
    try {
      const closing = context.close();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    } catch (_) { /* already closed */ }
  }

  function disconnectAudioProcessor(processor) {
    if (!processor) return;
    try {
      if (processor._legacy) {
        processor.proc.disconnect(); processor.proc.onaudioprocess = null;
        processor.node.disconnect(); processor.sink.disconnect();
      } else {
        processor.disconnect();
      }
    } catch (_) { /* best-effort cleanup */ }
  }

  function stopMediaStream(stream) {
    if (!stream) return;
    try {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (_) { /* already stopped */ }
      });
    } catch (_) { /* malformed or already disposed stream */ }
  }

  function disposeMicAttempt(attempt) {
    if (!attempt) return;
    disconnectAudioProcessor(attempt.processor);
    attempt.processor = null;
    closeAudioContext(attempt.context);
    attempt.context = null;
    if (attempt.stream) {
      stopMediaStream(attempt.stream);
      attempt.stream = null;
    }
  }

  async function startMic() {
    if (micStream) return;
    if (micStartAttempt) {
      // A stop can cancel a still-pending permission request. If listening was
      // turned back on before that request settles, queue exactly one new try.
      if (micStartAttempt.cancelled && captureActive) micRestartRequested = true;
      return;
    }
    const attempt = { cancelled: false, stream: null, context: null, processor: null };
    micStartAttempt = attempt;
    try {
      const micConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 16000
      };
      const chosenMicId = await resolveMicDeviceId();
      if (attempt.cancelled || !captureActive) return;
      try {
        attempt.stream = await navigator.mediaDevices.getUserMedia({
          audio: chosenMicId ? { ...micConstraints, deviceId: { exact: chosenMicId } } : micConstraints
        });
      } catch (deviceError) {
        // The picked mic vanished or is busy: keep listening on the default instead.
        if (!chosenMicId || attempt.cancelled || !captureActive) throw deviceError;
        cue.log('picked mic failed (' + deviceError.name + '); using the default mic');
        attempt.stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints });
        micPicker.classList.add('fallback');
        showStatus('The picked mic could not be opened (it may be in use by another app), so cue is using the default mic.');
      }
      if (attempt.cancelled || !captureActive) return;
      // getUserMedia can resolve with a stream that has no usable audio track
      // (e.g. a virtual/placeholder device, or a device that was unplugged
      // between permission grant and capture start). Fail loudly here instead
      // of silently wiring up an AudioWorklet to nothing — that produces the
      // "cue never hears me, no error shown" symptom with no diagnostic at all.
      const [track] = attempt.stream.getAudioTracks();
      if (!track) {
        showStatus('No microphone audio track was available. Check Windows Sound settings for a working default input device, then try again.');
        return;
      }
      cue.log('mic stream started: track=' + (track.label || '(no label — permission may be stale)') + ' muted=' + track.muted);
      attempt.context = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for low-latency, off-main-thread processing
      try {
        await attempt.context.audioWorklet.addModule('audio-worklet-processor.js');
        if (attempt.cancelled || !captureActive) return;
        const source = attempt.context.createMediaStreamSource(attempt.stream);
        attempt.processor = new AudioWorkletNode(attempt.context, 'cue-audio-processor');
        attempt.processor.port.onmessage = (e) => {
          lastPcmAt.mic = Date.now();
          noteLevel('mic', e.data);
          cue.micPcm(e.data);
        };
        source.connect(attempt.processor);
        // Don't connect to destination — we just capture, don't play
        cue.log('mic AudioWorklet processor attached');
      } catch (workletErr) {
        if (attempt.cancelled || !captureActive) return;
        // Fallback to ScriptProcessor if AudioWorklet fails (shouldn't happen in Electron 33+)
        cue.log('AudioWorklet failed, falling back to ScriptProcessor: ' + workletErr.message);
        const micNode = attempt.context.createMediaStreamSource(attempt.stream);
        const micProc = attempt.context.createScriptProcessor(2048, 1, 1);
        const sink = attempt.context.createGain(); sink.gain.value = 0;
        micNode.connect(micProc); micProc.connect(sink); sink.connect(attempt.context.destination);
        micProc.onaudioprocess = (e) => {
          lastPcmAt.mic = Date.now();
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          noteLevel('mic', out.buffer);
          cue.micPcm(out.buffer);
        };
        attempt.processor = { _legacy: true, proc: micProc, node: micNode, sink };
      }
      if (attempt.cancelled || !captureActive) return;
      if (attempt.context.state === 'suspended') attempt.context.resume().catch(() => {});
      const liveStream = attempt.stream;
      track.addEventListener('ended', () => {
        if (micStream !== liveStream) return;
        cue.log('mic track ended; the watchdog will reconnect it');
        stopMic();
      }, { once: true });
      lastPcmAt.mic = Date.now();
      void renderMicPicker();
      micStream = attempt.stream;
      audioCtx = attempt.context;
      micWorklet = attempt.processor;
      attempt.stream = null;
      attempt.context = null;
      attempt.processor = null;
    } catch (err) {
      if (attempt.cancelled || !captureActive) return;
      const message = err && err.message ? err.message : String(err);
      const name = err && err.name;
      cue.log('mic error: ' + name + ' — ' + message);
      // getUserMedia's DOMException.name is the reliable signal here — the
      // .message text varies by Chromium version and isn't meant for users.
      // Distinguishing "no device" from "denied" from "in use elsewhere"
      // turns one generic dead end into three different next actions.
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        showStatus('No microphone was found. Plug one in, or pick a default input device in your OS sound settings, then try again.');
      } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        showStatus(isWindows
          ? 'Microphone permission was denied. Settings → Privacy & security → Microphone → allow cue, then try again.'
          : 'Microphone permission was denied. System Settings → Privacy & Security → Microphone → allow cue, then try again.');
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        showStatus('The microphone could not be started — another application may be using it exclusively. Close other apps using the mic and try again.');
      } else {
        showStatus('Microphone capture could not be started. Check your mic permissions and try again.');
      }
    } finally {
      disposeMicAttempt(attempt);
      if (micStartAttempt === attempt) micStartAttempt = null;
      const shouldRestart = micRestartRequested && captureActive && !micStream;
      micRestartRequested = false;
      // If capture was turned off and back on while an earlier permission
      // request was still pending, start the replacement attempt now.
      if (shouldRestart) void startMic();
    }
  }
  function stopMic() {
    micRestartRequested = false;
    if (micStartAttempt) {
      micStartAttempt.cancelled = true;
      disposeMicAttempt(micStartAttempt);
    }
    disconnectAudioProcessor(micWorklet);
    micWorklet = null;
    closeAudioContext(audioCtx);
    audioCtx = null;
    if (micStream) { stopMediaStream(micStream); micStream = null; }
  }

  // ---- capture: system/meeting audio (getDisplayMedia loopback, in cue's process) ----
  let sysStream = null, sysStarting = false, systemHasPcm = false;
  let systemCapture = null;
  let systemAudioIssue = '';
  const SYSTEM_FIRST_PCM_MS = 15000; // the Windows helper compiles before its first sample

  function setSystemAudioIssue(message) {
    if (message !== systemAudioIssue) cue.log('PC audio: ' + message);
    systemAudioIssue = message;
    paintLiveSources();
  }

  function noteSystemPcm() {
    lastPcmAt.system = Date.now();
    if (!systemHasPcm) {
      systemHasPcm = true;
      systemAudioIssue = '';
    }
  }

  function reportSystemAudio(pcm) {
    noteSystemPcm();
    noteLevel('system', pcm);
    cue.systemPcm(pcm);
  }

  function windowsLoopbackFailed(message) {
    stopSystemAudio();
    setSystemAudioIssue(`${message} Check the default output in Sound Settings. If it still fails, select Stereo under More sound settings → Playback → Configure, then retry.`);
  }

  cue.on('audio:loopback', ({ rms, error }) => {
    if (!captureActive || !systemCapture?.native) return;
    if (error) {
      windowsLoopbackFailed(error);
      return;
    }
    noteSystemPcm();
    if (rms > LIVE_LOUD_RMS) lastLoudAt.system = Date.now();
  });

  async function startSystemAudio() {
    if (!captureActive || systemCapture || sysStarting) return;
    if (!isWindows && (!isMac || typeof navigator.mediaDevices?.getDisplayMedia !== 'function')) {
      setSystemAudioIssue('System audio capture is unavailable on this platform.');
      return;
    }
    const attempt = { stream: null, context: null, processor: null };
    systemCapture = attempt;
    sysStarting = true;
    // Windows uses a passive WASAPI loopback helper: it handles 5.1/7.1 outputs, which
    // Chromium's loopback cannot open, and never changes what you hear.
    if (isWindows) {
      attempt.native = true;
      lastPcmAt.system = Date.now();
      try {
        if (!await cue.startWindowsLoopback() && systemCapture === attempt) stopSystemAudio();
      } catch (error) {
        if (systemCapture === attempt) windowsLoopbackFailed(error.message);
      }
      if (systemCapture === attempt) sysStarting = false;
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (systemCapture !== attempt || !captureActive) {
        stopMediaStream(stream);
        return;
      }
      attempt.stream = stream;

      // The macOS native picker may couple system audio to the selected display
      // capture session, so keep its video track alive (but never render it).
      if (!isMac) stream.getVideoTracks().forEach((track) => track.stop());
      const tracks = stream.getAudioTracks().filter((track) => track.readyState === 'live');
      if (!tracks.length) {
        stopSystemAudio();
        setSystemAudioIssue('No live system audio track. On macOS 15 or newer, retry, choose a screen, and allow system audio.');
        return;
      }
      for (const track of tracks) {
        track.addEventListener('ended', () => {
          if (systemCapture !== attempt) return;
          stopSystemAudio();
          setSystemAudioIssue('The PC audio track ended. Check the output device, then retry.');
        }, { once: true });
      }

      const context = new AudioContext({ sampleRate: 16000 });
      attempt.context = context;
      const source = context.createMediaStreamSource(new MediaStream(tracks));
      // Downmix the output before capture so speech on either stereo channel is heard.
      const sink = context.createGain();
      sink.gain.value = 0;
      try {
        await context.audioWorklet.addModule('audio-worklet-processor.js');
        if (systemCapture !== attempt) return;
        const processor = new AudioWorkletNode(context, 'cue-audio-processor', {
          channelCount: 1, channelCountMode: 'explicit'
        });
        attempt.processor = processor;
        processor.port.onmessage = (e) => {
          if (systemCapture === attempt) reportSystemAudio(e.data);
        };
        source.connect(processor).connect(sink).connect(context.destination);
      } catch (workletErr) {
        if (systemCapture !== attempt) return;
        disconnectAudioProcessor(attempt.processor);
        cue.log('system audio AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const proc = context.createScriptProcessor(2048, 1, 1);
        attempt.processor = { _legacy: true, proc, node: source, sink };
        source.connect(proc).connect(sink).connect(context.destination);
        proc.onaudioprocess = (e) => {
          if (systemCapture !== attempt) return;
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          reportSystemAudio(out.buffer);
        };
      }
      if (context.state === 'suspended') await context.resume();
      if (systemCapture !== attempt) return;
      lastPcmAt.system = Date.now();
      sysStream = stream;
    } catch (err) {
      if (systemCapture !== attempt) return;
      stopSystemAudio();
      setSystemAudioIssue(`${err.name}: ${err.message} Retry, choose a screen, and allow system audio. Check macOS Screen & System Audio Recording permissions if the picker fails.`);
    } finally {
      if (systemCapture === attempt) sysStarting = false;
    }
  }
  function stopSystemAudio() {
    const attempt = systemCapture;
    systemCapture = null;
    sysStream = null;
    sysStarting = false;
    systemHasPcm = false;
    lastLoudAt.system = 0;
    if (attempt?.native) cue.stopWindowsLoopback();
    disconnectAudioProcessor(attempt?.processor);
    closeAudioContext(attempt?.context);
    stopMediaStream(attempt?.stream);
  }

  // ---- STT / VAD status helpers ------------------------------------------
  // Live dot states: 'off' | 'idle' | 'speaking' | 'transcribing'
  function setLiveDotState(dotState) {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.classList.remove('off', 'idle', 'speaking', 'transcribing');
    dot.classList.add(dotState);
    const labels = {
      off:          'Not listening',
      idle:         'Listening — silence detected',
      speaking:     'Speech detected',
      transcribing: 'Transcribing…'
    };
  }

  let sttState = 'disconnected';

  function updateSttStatus({ active, streaming } = {}) {
    const label = document.getElementById('stt-status');
    if (!label) return;
    if (active === false) {
      sttState = 'disconnected';
      label.textContent = 'off';
    } else if (active === true) {
      sttState = streaming ? 'connecting' : 'batch';
      label.textContent = sttState;
    }
    label.className = 'stt-status stt-' + sttState;
  }

  // ---- transcript history sidebar (hidden by default, manual toggle) ----
  let tsSidebarInterimEl = null;
  let sidebarOpen = false;
  // Track last committed row per channel — all chunks from same speaker go in one row
  const tsLastRow = { you: null, them: null };
  const tsRowTimer = { you: null, them: null };
  const TS_SENTENCE_GAP_MS = 10000; // 10s silence = new row

  function showSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) sidebar.classList.remove('hidden');
    if (historyBtn) historyBtn.classList.add('active');
    const panelWrap = document.getElementById('panel-wrap');
    if (panelWrap) panelWrap.classList.add('sidebar-open');
    sidebarOpen = true;
  }

  function hideSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) sidebar.classList.add('hidden');
    if (historyBtn) historyBtn.classList.remove('active');
    const panelWrap = document.getElementById('panel-wrap');
    if (panelWrap) panelWrap.classList.remove('sidebar-open');
    sidebarOpen = false;
  }

  function toggleSidebar() {
    if (sidebarOpen) {
      hideSidebar();
    } else {
      showSidebar();
      // FIX #7: Scroll to bottom when opening sidebar
      const list = document.getElementById('ts-list');
      if (list) {
        requestAnimationFrame(() => {
          list.scrollTop = list.scrollHeight;
        });
      }
    }
  }

  // History button toggle
  const historyBtn = document.getElementById('history-btn');
  if (historyBtn) {
    historyBtn.innerHTML = icon('message-square-text', { size: 15 });
    historyBtn.addEventListener('click', toggleSidebar);
  }

  // Close sidebar button
  const closeSidebarBtn = document.getElementById('close-sidebar-btn');
  if (closeSidebarBtn) {
    closeSidebarBtn.addEventListener('click', hideSidebar);
  }

  function appendTranscriptHistoryTurn(channel, text, isInterim) {
    const list = document.getElementById('ts-list');
    if (!list) return;

    // Remove placeholder on first real turn
    const ph = list.querySelector('.ts-placeholder');
    if (ph) ph.remove();

    if (isInterim) {
      // Update the single floating interim row
      if (!tsSidebarInterimEl) {
        tsSidebarInterimEl = document.createElement('div');
        tsSidebarInterimEl.className = 'ts-turn ts-' + channel + ' ts-interim-row';
        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? 'Them' : 'You';
        const txt = document.createElement('span');
        txt.className = 'ts-text ts-interim';
        tsSidebarInterimEl.appendChild(chLabel);
        tsSidebarInterimEl.appendChild(txt);
        list.appendChild(tsSidebarInterimEl);
      }
      tsSidebarInterimEl.querySelector('.ts-text').textContent = text;
    } else {
      // Remove interim row
      if (tsSidebarInterimEl) { tsSidebarInterimEl.remove(); tsSidebarInterimEl = null; }

      const existingRow = tsLastRow[channel];
      const useExisting = existingRow && existingRow.isConnected;

      if (useExisting) {
        // Append to existing row — accumulates sentence fragments
        const txt = existingRow.querySelector('.ts-text');
        if (txt) {
          txt.textContent = txt.textContent ? txt.textContent + ' ' + text : text;
        }
      } else {
        // Start a new row (no buttons — just clean history view)
        const row = document.createElement('div');
        row.className = 'ts-turn ts-' + channel;

        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? 'Them' : 'You';

        const txt = document.createElement('span');
        txt.className = 'ts-text';
        txt.textContent = text;

        row.appendChild(chLabel);
        row.appendChild(txt);
        list.appendChild(row);
        tsLastRow[channel] = row;
      }

      // Reset silence timer
      clearTimeout(tsRowTimer[channel]);
      tsRowTimer[channel] = setTimeout(() => { tsLastRow[channel] = null; }, TS_SENTENCE_GAP_MS);

      // When THIS channel speaks, reset the OTHER channel's row
      const other = channel === 'you' ? 'them' : 'you';
      clearTimeout(tsRowTimer[other]);
      tsLastRow[other] = null;

      list.scrollTop = list.scrollHeight;
    }
  }

  function clearTranscriptSidebar() {
    const list = document.getElementById('ts-list');
    if (list) list.innerHTML = '<div class="ts-placeholder">Conversation history will appear here when listening.</div>';
    tsSidebarInterimEl = null;
    tsLastRow.you = null; tsLastRow.them = null;
    clearTimeout(tsRowTimer.you); clearTimeout(tsRowTimer.them);
  }

  // ---- events from main --------------------------------------------------
  cue.on('capture:state', ({ active, streaming, mode }) => {
    captureActive = !!active;
    setLiveDotState(active ? 'idle' : 'off');
    // FIX #4: Add .listening class to composer when capture is active
    composer.classList.toggle('listening', active);
    // Update history button to show active state when listening
    const historyBtn = document.getElementById('history-btn');
    if (historyBtn) {
      historyBtn.classList.toggle('listening', active);
    }
    if (active) {
      startMic();
      // Don't auto-open sidebar — user can toggle it manually
    } else {
      stopMic();
      stopSystemAudio();
      // Don't auto-close sidebar — let user keep it open if they want
    }
    if (active && mode === 'local') {
      sttState = 'local';
      const label = document.getElementById('stt-status');
      if (label) { label.textContent = 'local'; label.className = 'stt-status stt-local'; }
    } else {
      updateSttStatus({ active, streaming });
    }
  });

  let inputInterimEl = null; // legacy in-box preview; the live strip replaced it
  function clearInputInterim() {
    if (inputInterimEl) {
      inputInterimEl.textContent = '';
      inputInterimEl.style.display = 'none';
    }
  }
  
  cue.on('stt:interim', ({ channel, text }) => {
    showLiveInterim(channel, text || '');
    if (!text) {
      // The words so far became final (or were dropped): clear the sidebar preview.
      if (tsSidebarInterimEl) { tsSidebarInterimEl.remove(); tsSidebarInterimEl = null; }
      return;
    }
    setLiveDotState('transcribing');
    appendTranscriptHistoryTurn(channel, text, true); // update sidebar interim
  });
  cue.on('stt:final', () => {
    setLiveDotState('idle');
    clearTranscriptInterim();
    // the final words reach the strip and the sidebar via the 'transcript' event below
  });
  cue.on('stt:status', ({ channel, status, provider }) => {
    cue.log(`[stt] ${provider || channel || 'unknown'} ${status}`);
    if (provider === 'local') {
      const label = document.getElementById('stt-status');
      const localLabels = {
        loading: 'loading local',
        ready: 'local',
        transcribing: 'local',
        stopping: 'stopping',
        off: 'off',
        error: 'error'
      };
      sttState = status === 'ready' || status === 'transcribing' ? 'local' : status;
      if (label) {
        label.textContent = localLabels[status] || status;
        label.className = 'stt-status stt-' + sttState;
      }
      if (status === 'loading' || status === 'transcribing' || status === 'stopping') setLiveDotState('transcribing');
      if (status === 'ready') setLiveDotState('idle');
      if (status === 'off') setLiveDotState('off');
      return;
    }
    if (status === 'connected') {
      sttState = 'streaming';
      const label = document.getElementById('stt-status');
      if (label) { label.textContent = sttState; label.className = 'stt-status stt-streaming'; }
    } else if (status === 'batch') {
      // Live transcription fell back to sentence-by-sentence: still listening, not an error.
      sttState = 'batch';
      const label = document.getElementById('stt-status');
      if (label) { label.textContent = sttState; label.className = 'stt-status stt-batch'; }
    }
  });
  cue.on('vad:state', ({ channel, speaking }) => {
    setLiveDotState(speaking ? 'speaking' : 'idle');
  });
  cue.on('llm:start', ({ userBubble, small, category, mode }) => {
    setEmptyStateVisible(false);
    const group = document.createElement('div');
    group.className = 'response-group';
    const meta = document.createElement('div');
    meta.className = 'response-meta';
    const responseLabel = document.createElement('span');
    responseLabel.className = 'response-label';
    responseLabel.textContent = ['say', 'answerThis'].includes(mode) ? 'Say this' : 'Cue';
    const time = document.createElement('time');
    time.className = 'response-time';
    time.dateTime = new Date().toISOString();
    time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.append(responseLabel, time);
    group.appendChild(meta);
    if (userBubble) {
      const b = document.createElement('div');
      b.className = 'user-bubble';
      b.textContent = userBubble;
      group.appendChild(b);
    }
    if (category) {
      const pill = document.createElement('div');
      pill.className = 'category-pill';
      pill.textContent = category.charAt(0).toUpperCase() + category.slice(1);
      group.appendChild(pill);
    }
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    currentResponseText = '';
    pendingTokens = '';
    streamingTextNode = document.createTextNode('');
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(streamingTextNode);
    aiEl.appendChild(caretEl);
    group.appendChild(aiEl);
    const responseActions = document.createElement('div');
    responseActions.className = 'response-actions';
    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'response-copy';
    const copyGlyph = document.createElement('span');
    copyGlyph.className = 'copy-glyph';
    copyGlyph.setAttribute('aria-hidden', 'true');
    copyGlyph.innerHTML = icon('copy', { size: 13 });
    const copyLabel = document.createElement('span');
    copyLabel.textContent = 'Copy';
    copyButton.append(copyGlyph, copyLabel);
    copyButton.disabled = true;
    let copyResetTimer = null;
    copyButton.addEventListener('click', async () => {
      const copied = await copyText(group.dataset.responseText || '');
      showToast(copied ? 'Answer copied' : 'Could not copy answer', 1600);
      if (!copied) return;
      copyButton.classList.add('copied');
      copyGlyph.innerHTML = icon('check', { size: 13, stroke: 2.4 });
      copyLabel.textContent = 'Copied';
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        copyButton.classList.remove('copied');
        copyGlyph.innerHTML = icon('copy', { size: 13 });
        copyLabel.textContent = 'Copy';
      }, 1600);
    });
    responseActions.appendChild(copyButton);
    group.appendChild(responseActions);
    messages.appendChild(group);
    activeResponseGroup = group;
    activeCopyButton = copyButton;
    // A new answer always opens at its top. It gets at least the chat's height, so its
    // first line can sit at the top of the chat even while it is still short.
    messages.querySelectorAll('.response-group.latest').forEach((older) => {
      older.classList.remove('latest');
      older.style.minHeight = '';
    });
    group.classList.add('latest');
    sizeLatestResponse();
    requestAnimationFrame(() => scrollToResponseTop(group));
    setBusy(true);
  });
  cue.on('llm:token', ({ text }) => appendToken(text));
  cue.on('llm:done', (info) => { finalizeAi(!!(info && info.cancelled)); setBusy(false); });
  cue.on('llm:error', ({ message }) => {
    if (!aiEl) startAi(true);
    pendingTokens += message;
    finalizeAi();
    setBusy(false);
  });
  cue.on('transcript', ({ channel, text }) => {
    if (!text || text.trim().length < 2 || /^[?!.,;:\-…]+$/.test(text.trim())) return;
    appendTranscriptHistoryTurn(channel, text, false);
    showLiveFinal(channel, text.trim());
    // What is heard shows in the live strip; the input box is only for typing.
    if (channel === 'them') interviewerTurnCount++;
  });
  let statusTimer = null;
  function showStatus(message) {
    let el = document.getElementById('cue-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cue-status';
      // Insert into panel-main before the action row
      const panelMain = document.getElementById('panel-main');
      const actionRow = document.getElementById('action-row');
      if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(el, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(el);
      } else {
        document.getElementById('panel').appendChild(el);
      }
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => el.classList.remove('show'), 11000);
  }
  cue.on('status', ({ message }) => {
    cue.log('[status] ' + message);
    showStatus(message);
    if (sttState !== 'disconnected') {
      const lower = message.toLowerCase();
      if (lower.includes('error') || lower.includes(' off')) {
        sttState = 'error';
        const label = document.getElementById('stt-status');
        if (label) { label.textContent = sttState; label.className = 'stt-status stt-error'; }
      }
    }
  });

  // ---- prep status & smart tooltip helpers -------------------------------


  // ---- AI rules: live char counter + soft cap ---------------------------
  function updateAiRulesCounter() {
    const el = document.getElementById('ai-rules');
    const counter = document.getElementById('ai-rules-count');
    if (!el || !counter) return;
    const n = el.value.length;
    const cap = 2000;
    counter.textContent = String(n);
    counter.classList.toggle('over', n >= cap);
    counter.parentElement.classList.toggle('s-counter-warn', n >= cap - 100);
  }
  const aiRulesEl = document.getElementById('ai-rules');
  if (aiRulesEl) aiRulesEl.addEventListener('input', updateAiRulesCounter);
  function updatePrepStatus() {
    if (!settings) return;
    const fields = {
      resume:  !!(settings.resumeText && settings.resumeText.trim()),
      jd:      !!(settings.jobDescription && settings.jobDescription.trim()),
      stories: !!(settings.starStories && settings.starStories.trim()),
      salary:  !!(settings.salaryTarget && settings.salaryTarget.trim())
    };
    document.querySelectorAll('#prep-status .prep-item').forEach((el) => {
      const loaded = fields[el.dataset.field];
      el.classList.toggle('loaded', loaded);
      el.classList.toggle('missing', !loaded);
    });
  }

  // ---- Fast / Smart model pill -------------------------------------------
  let shortcutInfo = {};
  let chatWheelActive = false;
  const FALLBACK_SHORTCUTS = {
    assist: 'CommandOrControl+Return',
    say: 'CommandOrControl+Shift+Return',
    leetcode: 'CommandOrControl+H',
    smart: 'CommandOrControl+Shift+M',
    scrollUp: 'CommandOrControl+Shift+Up',
    scrollDown: 'CommandOrControl+Shift+Down',
    hide: 'CommandOrControl+Shift+/',
    quit: 'CommandOrControl+Shift+X'
  };
  const { formatAccelerator } = window.CueShortcutFormat;
  const shortcutParts = (name) => formatAccelerator((shortcutInfo[name] || {}).accelerator || FALLBACK_SHORTCUTS[name], isMac);
  const shortcutText = (name) => shortcutParts(name).join(isMac ? '' : '+');

  function activeModelName() {
    const m = (settings && settings.models && settings.models[settings.provider]) || {};
    return (settings && settings.smart ? m.smart : m.fast) || '';
  }
  const shortModelName = (id) => String(id || '').replace(/^models\//, '').replace(/^gemini-/, '');
  function modelToast() {
    const tier = settings && settings.smart ? 'Smart' : 'Fast';
    return tier + (activeModelName() ? ' · ' + activeModelName() : '');
  }

  function renderSmartPill() {
    if (!settings) return;
    const on = !!settings.smart;
    smartBtn.classList.toggle('on', on);
    smartBtn.setAttribute('aria-pressed', String(on));
    smartBtn.querySelector('.smart-label').textContent = on ? 'Smart' : 'Fast';
    smartBtn.querySelector('.smart-model').textContent = shortModelName(activeModelName());
    smartBtn.querySelector('.smart-keys').textContent = shortcutText('smart');
  }

  function updateSmartTooltip() {
    if (!settings) return;
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    const fast = m.fast || 'fast model';
    const smart = m.smart || 'smart model';
    renderSmartPill();
  }

  // The always-visible shortcut legend, plus matching hints on the buttons.
  const LEGEND = [
    { name: 'assist', label: 'Assist' },
    { name: 'say', label: 'What to say' },
    { name: 'leetcode', label: 'Solve screen' },
    { name: 'smart', label: 'Fast / Smart' },
    { name: 'scrollUp', also: 'scrollDown', label: 'Scroll chat' },
    { keys: ['Alt', 'Wheel'], label: 'Scroll anywhere', needs: 'chatWheel' },
    { name: 'hide', label: 'Hide' },
    { name: 'quit', label: 'Quit' }
  ];
  function renderShortcutBar() {
    const bar = $('#shortcut-bar');
    if (!bar) return;
    bar.textContent = '';
    for (const item of LEGEND) {
      const entry = document.createElement('span');
      entry.className = 'sc';
      entry.setAttribute('role', 'listitem');
      if (item.needs === 'chatWheel' && !chatWheelActive) entry.classList.add('off');
      const info = shortcutInfo[item.name];
      const alsoInfo = item.also ? shortcutInfo[item.also] : null;
      if ((info && info.registered === false) || (alsoInfo && alsoInfo.registered === false)) {
        entry.classList.add('off');
      }
      const keys = document.createElement('span');
      keys.className = 'sc-keys';
      for (const part of (item.keys || shortcutParts(item.name))) {
        const cap = document.createElement('kbd');
        cap.textContent = part;
        keys.appendChild(cap);
      }
      if (item.also) {
        // Pair like Up/Down share their modifiers: show "Ctrl Shift ↑ / ↓".
        const slash = document.createElement('span');
        slash.className = 'sc-or';
        slash.textContent = '/';
        const alt = document.createElement('kbd');
        alt.textContent = shortcutParts(item.also).slice(-1)[0] || '';
        keys.append(slash, alt);
      }
      const label = document.createElement('span');
      label.className = 'sc-label';
      label.textContent = item.label;
      entry.append(keys, label);
      bar.appendChild(entry);
    }
    const sayHintEl = document.getElementById('say-shortcut-hint');
    const assistHintEl = document.getElementById('assist-shortcut-hint');
    if (sayHintEl) sayHintEl.textContent = shortcutText('say');
    if (assistHintEl) assistHintEl.textContent = shortcutText('assist');
    const help = $('#model-shortcut-help');
    if (help) help.textContent = 'Switch between Fast and Smart anytime with ' + shortcutText('smart') + ', or the pill under the input box.';
    renderSmartPill();
  }

  // Global scroll hotkeys: scroll the chat even while another app has focus.
  cue.on('chat:scroll', ({ direction, pixels }) => {
    if (!scrim.classList.contains('hidden') || $('#panel').classList.contains('collapsed')) return;
    const delta = Number.isFinite(pixels) ? pixels : direction * Math.max(80, messages.clientHeight * 0.25);
    if (!canScroll(messages, delta)) return;
    messages.scrollBy({ top: delta, behavior: 'instant' });
  });

  cue.on('smart:changed', ({ smart }) => {
    if (!settings) return;
    settings.smart = !!smart;
    updateSmartTooltip();
    showToast(modelToast(), 1800);
  });

  // ---- microphone permission banner --------------------------------------
  function showMicPermissionBanner() {
    let banner = document.getElementById('mic-perm-banner');
    if (banner) { banner.classList.add('show'); return; }
    banner = document.createElement('div');
    banner.id = 'mic-perm-banner';
    banner.className = 'show';
    banner.innerHTML =
      '<div class="mic-perm-text">' +
        '<strong>🎙️ Microphone access required</strong><br>' +
        'cue needs microphone permission to hear you during calls. Grant access in System Settings, then restart cue.' +
      '</div>' +
      '<div class="mic-perm-actions"></div>';
    const actions = banner.querySelector('.mic-perm-actions');
    if (cue.platform === 'darwin') {
      const openBtn = document.createElement('button');
      openBtn.textContent = 'Open Microphone Settings';
      openBtn.addEventListener('click', () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'));
      actions.appendChild(openBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.className = 'dismiss';
    dismissBtn.addEventListener('click', () => banner.classList.remove('show'));
    actions.appendChild(dismissBtn);
    const panel = document.getElementById('panel');
    panel.insertBefore(banner, document.getElementById('action-row'));
  }

  // ---- settings ----------------------------------------------------------
  const scrim = $('#settings-scrim');
  let settingsSaveTimer = null;
  let settingsSaveInFlight = null;
  let secretEditRevision = 0;

  const SECRET_MASK = '••••••••';
  const SECRET_KEY_FIELDS = Object.freeze({
    openai: '#key-openai',
    anthropic: '#key-anthropic',
    gemini: '#key-gemini',
    deepgram: '#key-deepgram',
    custom: '#key-custom',
    groq: '#key-groq',
    minimax: '#key-minimax',
    azure: '#key-azure',
  });

  for (const [provider, selector] of Object.entries(SECRET_KEY_FIELDS)) {
    const field = $(selector);
    field.dataset.secretProvider = provider;
    field.dataset.emptyPlaceholder = field.placeholder;
    field.addEventListener('focus', () => {
      if (field.dataset.secretDirty !== 'true' && field.value === SECRET_MASK) field.select();
    });
    field.addEventListener('input', () => {
      field.dataset.secretDirty = 'true';
      field.dataset.secretRevision = String(++secretEditRevision);
      // A timer created by another setting must never persist a half-typed key.
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = null;
      const status = $('#s-status');
      if (status) status.textContent = 'API key changed — saved when you leave the field.';
    });
  }

  function fillSecretKeyInput(provider) {
    const configured = settings.apiKeyConfigured || {};
    const field = $(SECRET_KEY_FIELDS[provider]);
    if (!field) return;
    const isConfigured = !!configured[provider];
    field.value = isConfigured ? SECRET_MASK : '';
    field.dataset.secretDirty = 'false';
    field.dataset.secretRevision = String(secretEditRevision);
    field.dataset.secretConfigured = String(isConfigured);
    field.placeholder = isConfigured
      ? 'Saved on this device — type to replace'
      : field.dataset.emptyPlaceholder;
  }

  function fillSecretKeyInputs() {
    for (const provider of Object.keys(SECRET_KEY_FIELDS)) fillSecretKeyInput(provider);
  }

  function applyTextSize() {
    document.documentElement.dataset.textSize = (settings && settings.textSize) || 'comfortable';
  }

  function openSettings() {
    if (!scrim.classList.contains('hidden')) return;
    fillSettings();
    scrim.classList.remove('hidden');
    refreshWhisperModels();
  }

  async function closeSettings() {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    if (await saveSettings()) scrim.classList.add('hidden');
  }

  function scheduleSettingsSave() {
    clearTimeout(settingsSaveTimer);
    const status = $('#s-status');
    if (status) status.textContent = 'Saving locally…';
    settingsSaveTimer = setTimeout(async () => {
      settingsSaveTimer = null;
      await saveSettings();
    }, 700);
  }

  $('#more-btn').addEventListener('click', openSettings);
  $('#s-close').addEventListener('click', () => { void closeSettings(); });
  scrim.addEventListener('click', (e) => { if (e.target === scrim) void closeSettings(); });
  const settingsPanel = $('#settings');
  if (settingsPanel) {
    settingsPanel.addEventListener('input', (event) => {
      if (event.target.matches('[data-secret-provider]')) return;
      if (event.target.matches('input, textarea, select')) scheduleSettingsSave();
    });
    settingsPanel.addEventListener('change', (event) => {
      if (event.target.matches('input, textarea, select')) scheduleSettingsSave();
    });
  }

  // Tab switching
  const settingsTabs = [...document.querySelectorAll('.s-tab')];
  const syncTabAria = () => {
    settingsTabs.forEach((t) => {
      const on = t.classList.contains('on');
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
  };
  $('.s-tabs').setAttribute('role', 'tablist');
  settingsTabs.forEach((tab) => {
    tab.setAttribute('role', 'tab');
    const pane = document.querySelector(`.s-tab-pane[data-pane="${tab.dataset.tab}"]`);
    if (pane) {
      pane.setAttribute('role', 'tabpanel');
      tab.id = 's-tab-' + tab.dataset.tab;
      pane.setAttribute('aria-labelledby', tab.id);
    }
    tab.addEventListener('click', async () => {
      if (tab.classList.contains('on')) return;
      if (!(await saveSettings())) return;
      settingsTabs.forEach(t => t.classList.remove('on'));
      document.querySelectorAll('.s-tab-pane').forEach(p => p.classList.add('hidden'));
      tab.classList.add('on');
      const target = document.querySelector(`.s-tab-pane[data-pane="${tab.dataset.tab}"]`);
      if (target) { target.classList.remove('hidden'); target.scrollTop = 0; }
      syncTabAria();
    });
    tab.addEventListener('keydown', (event) => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      const jump = event.key === 'Home' ? 0 : event.key === 'End' ? settingsTabs.length - 1 : null;
      if (!step && jump === null) return;
      event.preventDefault();
      const index = settingsTabs.indexOf(tab);
      const next = settingsTabs[jump !== null ? jump : (index + step + settingsTabs.length) % settingsTabs.length];
      next.focus();
      next.click();
    });
  });
  syncTabAria();

  // Keep the Keys tab short: only the selected provider's key (and its extras) is shown
  // up front; every other key moves into the collapsed "Other keys" section. Rows are
  // moved, not cloned, so ids and the secret-field handling keep working untouched.
  function updateCustomProviderFields() {
    const provider = settings.provider;
    const slot = $('#active-key-slot');
    const others = $('#other-keys-body');
    slot.querySelectorAll('[data-key-row]').forEach((row) => others.appendChild(row));
    const row = others.querySelector('[data-key-row="' + provider + '"]');
    if (row) slot.appendChild(row);
    $('#custom-endpoint-settings').classList.toggle('hidden', provider !== 'custom');
    $('#minimax-extra').classList.toggle('hidden', provider !== 'minimax');
    $('#azure-extra').classList.toggle('hidden', provider !== 'azure');
  }

  function fillSettings() {
    // Keys tab
    document.querySelectorAll('#provider-seg button').forEach((b) => b.classList.toggle('on', b.dataset.provider === settings.provider));
    fillSecretKeyInputs();
    $('#base-url').value = settings.baseUrl || '';
    updateCustomProviderFields();
    $('#key-ollama').value = settings.apiKeys.ollama || '';
    document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.classList.toggle('on', b.dataset.region === (settings.minimaxRegion || 'global_en')));
    $('#azure-endpoint').value = settings.azureEndpoint || '';
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    fillAppLinkCallers();
    $('#s-status').textContent = statusText();
    // Transcription tab
    document.querySelectorAll('#stt-provider-seg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.sttProvider === (settings.sttProvider || 'auto'));
    });
    const localWhisper = settings.localWhisper || { modelId: 'base.en', language: 'auto', threads: 0 };
    $('#whisper-language').value = localWhisper.language || 'auto';
    $('#whisper-threads').value = Number(localWhisper.threads) || 0;
    // Profile tab
    $('#resume-text').value = settings.resumeText || '';
    $('#job-description').value = settings.jobDescription || '';
    $('#project-brief').value = settings.projectBrief || '';
    // Interview Prep tab
    $('#star-stories').value = settings.starStories || '';
    $('#why-company').value = settings.whyCompany || '';
    $('#why-leaving').value = settings.whyLeaving || '';
    $('#work-style').value = settings.workStyle || '';
    // Style tab
    $('#ai-rules').value = settings.aiRules || '';
    updateAiRulesCounter();
    // Q&A tab
    $('#salary-target').value = settings.salaryTarget || '';
    $('#questions-to-ask').value = settings.questionsToAsk || '';
    document.querySelectorAll('#response-detail-seg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.responseDetail === (settings.responseDetail || 'balanced'));
    });
    document.querySelectorAll('#text-size-seg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.textSize === (settings.textSize || 'comfortable'));
    });
  }

  // Whoever cue has been told it may answer questions for. Empty is the normal
  // state — nothing appears here until something has asked and been allowed.
  async function fillAppLinkCallers() {
    const host = $('#applink-callers');
    if (!host || !cue.appLinkState) return;
    let state;
    try { state = await cue.appLinkState(); } catch (_) { return; }
    const callers = Object.entries((state && state.callers) || {});
    if (!callers.length) {
      host.innerHTML = '<div class="s-caller-empty">Nothing has asked yet.</div>';
      return;
    }
    host.innerHTML = '';
    for (const [id, scopes] of callers) {
      const allowed = Object.entries(scopes)
        .filter(([, record]) => record && record.decision === 'granted')
        .map(([scope]) => (scope === 'action' ? 'control' : 'read'));
      const name = (scopes.read && scopes.read.callerName) || (scopes.action && scopes.action.callerName) || id;

      const row = document.createElement('div');
      row.className = 's-caller';
      const label = document.createElement('span');
      label.textContent = name + ' — ' + (allowed.length ? allowed.join(' + ') : 'denied');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Forget';
      button.addEventListener('click', async () => {
        await cue.appLinkRevoke(id);
        fillAppLinkCallers();
      });
      row.append(label, button);
      host.append(row);
    }
  }

  const uploadResumeBtn = document.getElementById('upload-resume-btn');
  if (uploadResumeBtn) uploadResumeBtn.addEventListener('click', async () => {
    const res = await cue.pickProfileDocument();
    if (!res || res.canceled) return;
    if (res.error) { showStatus('Resume import failed: ' + res.error); return; }
    $('#resume-text').value = res.text || '';
    scheduleSettingsSave();
    showStatus('Imported ' + res.fileName + ' — saving locally.');
  });
  const uploadJdBtn = document.getElementById('upload-jd-btn');
  if (uploadJdBtn) uploadJdBtn.addEventListener('click', async () => {
    const res = await cue.pickProfileDocument();
    if (!res || res.canceled) return;
    if (res.error) { showStatus('Job description import failed: ' + res.error); return; }
    $('#job-description').value = res.text || '';
    scheduleSettingsSave();
    showStatus('Imported ' + res.fileName + ' — saving locally.');
  });

  function statusText() {
    const k = settings.apiKeys || {};
    const configured = settings.apiKeyConfigured || {};
    const labels = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', deepgram: 'Deepgram', custom: 'Custom', ollama: 'Ollama', groq: 'Groq', minimax: 'MiniMax', azure: 'Azure AI Foundry' };
    const hasKey = (provider) => {
      if (provider === 'ollama') return !!k.ollama;
      const field = $(SECRET_KEY_FIELDS[provider]);
      const pending = field && field.dataset.secretDirty === 'true' && field.value.trim() && field.value !== SECRET_MASK;
      return !!configured[provider] || !!pending;
    };
    // 'auto' walks the same fallback chain src/stt.js builds; an explicit choice
    // is reported as-is so the status line matches what will actually be used.
    const selectedSttProvider = settings.sttProvider || 'auto';
    const automaticStt = hasKey('deepgram') ? 'Deepgram (streaming)' : (hasKey('openai') ? 'OpenAI Realtime' : (hasKey('gemini') ? 'Gemini Live (streaming)' : (hasKey('groq') ? 'Groq Whisper' : 'none')));
    const stt = selectedSttProvider === 'auto' ? automaticStt : selectedSttProvider;
    const ready = [
      settings.resumeText ? '✓ resume' : null,
      settings.jobDescription ? '✓ JD' : null,
      settings.projectBrief ? '✓ demo project' : null,
      settings.starStories ? '✓ stories' : null,
      settings.salaryTarget ? '✓ salary' : null
    ].filter(Boolean);
    return `${labels[settings.provider] || settings.provider} · STT: ${stt}` + (ready.length ? ' · ' + ready.join(' · ') : '');
  }

  document.querySelectorAll('#provider-seg button').forEach((b) => b.addEventListener('click', async () => {
    if (settings.provider !== b.dataset.provider && !(await saveSettings())) return;
    settings.provider = b.dataset.provider;
    document.querySelectorAll('#provider-seg button').forEach((x) => x.classList.toggle('on', x === b));
    updateCustomProviderFields();
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    $('#s-status').textContent = statusText();
    updateSmartTooltip();
    scheduleSettingsSave();
  }));
  document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.addEventListener('click', () => {
    settings.minimaxRegion = b.dataset.region;
    document.querySelectorAll('#minimax-region-seg button').forEach((x) => x.classList.toggle('on', x === b));
    scheduleSettingsSave();
  }));

  document.querySelectorAll('#stt-provider-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.sttProvider = button.dataset.sttProvider;
    document.querySelectorAll('#stt-provider-seg button').forEach((candidate) => {
      candidate.classList.toggle('on', candidate === button);
    });
    $('#s-status').textContent = statusText();
    scheduleSettingsSave();
  }));

  document.querySelectorAll('#response-detail-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.responseDetail = button.dataset.responseDetail;
    document.querySelectorAll('#response-detail-seg button').forEach((candidate) => candidate.classList.toggle('on', candidate === button));
    scheduleSettingsSave();
  }));

  document.querySelectorAll('#text-size-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.textSize = button.dataset.textSize;
    document.querySelectorAll('#text-size-seg button').forEach((candidate) => candidate.classList.toggle('on', candidate === button));
    applyTextSize();
    scheduleSettingsSave();
  }));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB'];
    const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / (1024 ** unitIndex);
    return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
  }

  function getSelectedWhisperModel() {
    if (!whisperOverview) return null;
    return whisperOverview.models.find((model) => model.id === $('#whisper-model').value) || null;
  }

  function renderWhisperModelState() {
    const model = getSelectedWhisperModel();
    if (!model) return;
    const language = model.englishOnly ? 'English only' : 'Multilingual';
    const recommendation = model.recommended ? ' · recommended default' : '';
    const partial = model.partialBytes > 0 && !model.installed
      ? ` · ${formatBytes(model.partialBytes)} ready to resume`
      : '';
    $('#whisper-model-detail').textContent = `${formatBytes(model.bytes)} · ${language} · ${model.quantization} · ${model.hardwareTier}${recommendation}${partial}`;

    const progressWrap = $('#whisper-progress-wrap');
    const progressPercent = model.bytes > 0 ? Math.floor((model.partialBytes / model.bytes) * 100) : 0;
    progressWrap.classList.toggle('hidden', !model.downloading);
    $('#whisper-progress').value = progressPercent;
    $('#whisper-progress-label').textContent = `${progressPercent}%`;
    $('#whisper-download').disabled = model.installed || model.downloading;
    $('#whisper-download').textContent = model.installed ? 'Installed' : (model.partialBytes ? 'Resume' : 'Download');
    $('#whisper-cancel').classList.toggle('hidden', !model.downloading);
    $('#whisper-import').disabled = model.downloading;
    $('#whisper-delete').disabled = (model.installedBytes === 0 && model.partialBytes === 0) || model.downloading;
  }

  async function refreshWhisperModels() {
    const status = $('#whisper-status');
    try {
      const previousSelection = $('#whisper-model').value || settings.localWhisper?.modelId || 'base.en';
      whisperOverview = await cue.whisperModels();
      const runtimeBadge = $('#whisper-runtime-status');
      runtimeBadge.classList.toggle('ready', whisperOverview.runtime.available);
      runtimeBadge.classList.toggle('error', !whisperOverview.runtime.available);
      runtimeBadge.textContent = whisperOverview.runtime.available
        ? `Ready · v${whisperOverview.runtime.version} · ${whisperOverview.runtime.target}`
        : 'Not prepared';

      const select = $('#whisper-model');
      select.innerHTML = '';
      for (const model of whisperOverview.models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = `${model.label} — ${formatBytes(model.bytes)}${model.recommended ? ' (recommended)' : ''}${model.installed ? ' ✓' : ''}`;
        select.appendChild(option);
      }
      const selectionExists = whisperOverview.models.some((model) => model.id === previousSelection);
      select.value = selectionExists ? previousSelection : 'base.en';
      if (!settings.localWhisper) settings.localWhisper = {};
      settings.localWhisper.modelId = select.value;
      status.textContent = whisperOverview.runtime.available
        ? 'Model files are verified before they can be loaded.'
        : whisperOverview.runtime.message;
      renderWhisperModelState();
    } catch (error) {
      status.textContent = `Could not load local model information: ${error.message}`;
    }
  }

  $('#whisper-model').addEventListener('change', () => {
    if (!settings.localWhisper) settings.localWhisper = {};
    settings.localWhisper.modelId = $('#whisper-model').value;
    renderWhisperModelState();
  });

  $('#whisper-download').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    model.downloading = true;
    renderWhisperModelState();
    $('#whisper-status').textContent = `Downloading ${model.id}. You can cancel and resume later.`;
    try {
      await cue.whisperModelDownload(model.id);
      $('#whisper-status').textContent = `${model.id} downloaded and verified.`;
    } catch (error) {
      $('#whisper-status').textContent = error.message.includes('cancelled')
        ? `${model.id} download paused. Progress was kept.`
        : `Download failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-cancel').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (model) await cue.whisperModelCancel(model.id);
  });

  $('#whisper-import').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    $('#whisper-status').textContent = `Verifying imported ${model.id}…`;
    try {
      const result = await cue.whisperModelImport(model.id);
      $('#whisper-status').textContent = result.cancelled ? 'Import cancelled.' : `${model.id} imported and verified.`;
    } catch (error) {
      $('#whisper-status').textContent = `Import failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-delete').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model || !window.confirm(`Delete the ${model.id} model (${formatBytes(model.bytes)}) from this computer?`)) return;
    try {
      await cue.whisperModelDelete(model.id);
      $('#whisper-status').textContent = `${model.id} deleted.`;
    } catch (error) {
      $('#whisper-status').textContent = `Delete failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  cue.on('whisper:download-progress', (progress) => {
    if (!whisperOverview) return;
    const model = whisperOverview.models.find((candidate) => candidate.id === progress.modelId);
    if (!model) return;
    model.partialBytes = progress.receivedBytes;
    model.downloading = true;
    if ($('#whisper-model').value === progress.modelId) {
      $('#whisper-progress-wrap').classList.remove('hidden');
      $('#whisper-progress').value = progress.percent;
      $('#whisper-progress-label').textContent = `${progress.percent}%`;
      $('#whisper-model-detail').textContent = `${formatBytes(progress.receivedBytes)} of ${formatBytes(progress.totalBytes)}`;
    }
  });
  cue.on('whisper:models-changed', () => refreshWhisperModels());

  async function saveSettings() {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    // More than one UI event can queue behind the same save. Re-check the lock
    // after each await so only one settings write can ever be in flight.
    while (settingsSaveInFlight) await settingsSaveInFlight.catch(() => {});
    // Keys
    const apiKeyPatch = { ollama: $('#key-ollama').value.trim() };
    const changedSecretProviders = [];
    for (const [provider, selector] of Object.entries(SECRET_KEY_FIELDS)) {
      const field = $(selector);
      if (field.dataset.secretDirty !== 'true') continue;
      const value = field.value.trim();
      apiKeyPatch[provider] = value === SECRET_MASK ? '' : value;
      changedSecretProviders.push({ provider, revision: field.dataset.secretRevision });
    }
    const selectedProvider = document.querySelector('#provider-seg button.on')?.dataset.provider || settings.provider;
    const selectedSttProvider = document.querySelector('#stt-provider-seg button.on')?.dataset.sttProvider || settings.sttProvider || 'auto';
    const selectedMinimaxRegion = document.querySelector('#minimax-region-seg button.on')?.dataset.region || settings.minimaxRegion || 'global_en';
    const responseDetailButton = document.querySelector('#response-detail-seg button.on');
    const textSizeButton = document.querySelector('#text-size-seg button.on');
    // Build a sparse patch from the current controls. Never replay a stale full
    // settings snapshot over changes made while an earlier save was in flight.
    const settingsPatch = {
      provider: selectedProvider,
      sttProvider: selectedSttProvider,
      minimaxRegion: selectedMinimaxRegion,
      apiKeys: apiKeyPatch,
      baseUrl: $('#base-url').value.trim(),
      azureEndpoint: $('#azure-endpoint').value.trim(),
      models: {
        [selectedProvider]: {
          fast: $('#model-fast').value.trim(),
          smart: $('#model-smart').value.trim(),
        },
      },
      localWhisper: {
        modelId: $('#whisper-model').value || settings.localWhisper?.modelId || 'base.en',
        language: $('#whisper-language').value || 'auto',
        threads: Math.max(0, Math.min(64, Number.parseInt($('#whisper-threads').value, 10) || 0)),
      },
      resumeText: $('#resume-text').value.trim(),
      jobDescription: $('#job-description').value.trim(),
      projectBrief: $('#project-brief').value.trim(),
      starStories: $('#star-stories').value.trim(),
      whyCompany: $('#why-company').value.trim(),
      whyLeaving: $('#why-leaving').value.trim(),
      workStyle: $('#work-style').value.trim(),
      aiRules: $('#ai-rules').value.trim(),
      salaryTarget: $('#salary-target').value.trim(),
      questionsToAsk: $('#questions-to-ask').value.trim(),
      responseDetail: responseDetailButton?.dataset.responseDetail || settings.responseDetail || 'balanced',
      textSize: textSizeButton?.dataset.textSize || settings.textSize || 'comfortable',
    };
    try {
      settingsSaveInFlight = cue.settingsSet(settingsPatch);
      settings = await settingsSaveInFlight;
      for (const { provider, revision } of changedSecretProviders) {
        const field = $(SECRET_KEY_FIELDS[provider]);
        if (field?.dataset.secretDirty === 'true' && field.dataset.secretRevision === revision) {
          fillSecretKeyInput(provider);
        }
      }
      $('#s-status').textContent = statusText();
      updatePrepStatus();
      updateSmartTooltip();
      return true;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      $('#s-status').textContent = message;
      $('#base-url').focus();
      return false;
    } finally {
      settingsSaveInFlight = null;
    }
  }

  // Register only after the settings save machinery is initialized, so an
  // unusually early OS/global quit cannot hit temporal-dead-zone state.
  cue.on('app:prepare-quit', prepareToQuit);

  // ---- response text zoom ------------------------------------------------
  // Ctrl/Cmd +/-/0 resizes only the answer text, never the rest of the window. A
  // frameless window has no menu, so Chromium's built-in zoom shortcuts never fire.
  const ZOOM_KEY = 'cue-response-zoom';
  let zoomFactor = 1;
  function applyZoom(next, announce) {
    zoomFactor = next;
    document.documentElement.style.setProperty('--ai-zoom', String(zoomFactor));
    try { localStorage.setItem(ZOOM_KEY, String(zoomFactor)); } catch (_) { /* storage unavailable */ }
    if (announce) showToast('Text ' + Math.round(zoomFactor * 100) + '%', 1200);
  }
  try {
    const saved = parseFloat(localStorage.getItem(ZOOM_KEY));
    if (Number.isFinite(saved)) applyZoom(window.CueZoom.clamp(saved), false);
  } catch (_) { /* first run */ }
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const next = window.CueZoom.nextZoom(zoomFactor, e.key);
    if (next === null) return;
    e.preventDefault();
    if (next !== zoomFactor) applyZoom(next, true);
    else showToast('Text ' + Math.round(zoomFactor * 100) + '%', 1000);
  });

  // ---- global keys -------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !scrim.classList.contains('hidden')) closeSettings();
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      if (scrim.classList.contains('hidden')) openSettings();
    }
  });

  // ---- hover scrolling + reliable frameless window controls -------------
  // Wheel the answer from anywhere over cue's controls; no focus/click first.
  function canScroll(element, deltaY) {
    if (!element || element.scrollHeight <= element.clientHeight + 1) return false;
    if (deltaY < 0) return element.scrollTop > 0;
    if (deltaY > 0) return element.scrollTop + element.clientHeight < element.scrollHeight - 1;
    return false;
  }

  // Pixels for one wheel tick, whatever unit the device reports (pixels, lines, pages).
  function wheelPixels(event, element) {
    if (event.deltaMode === 1) return event.deltaY * 40;
    if (event.deltaMode === 2) return event.deltaY * element.clientHeight;
    return event.deltaY;
  }

  // Wherever the pointer is over cue, the wheel scrolls the chat. Only a modal
  // (Settings) or a region that can genuinely scroll itself keeps its own wheel.
  window.addEventListener('wheel', (event) => {
    if (event.ctrlKey || !event.deltaY) return;
    if (event.altKey && chatWheelActive) return; // the global Alt+wheel hook scrolls the chat
    const target = event.target instanceof Element ? event.target : document.body;

    const nativeScroller = target.closest('textarea, pre, #messages, .ts-list, .s-tab-pane');
    if (nativeScroller && canScroll(nativeScroller, event.deltaY)) return;

    const candidates = [];
    if (!scrim.classList.contains('hidden')) {
      candidates.push(document.querySelector('.s-tab-pane:not(.hidden)'));
    } else {
      // A short history list has nothing to scroll, so the chat takes the wheel instead.
      if (target.closest('#transcript-sidebar')) candidates.push(document.getElementById('ts-list'));
      if (!$('#panel').classList.contains('collapsed')) candidates.push(messages);
    }

    const destination = candidates.find((element) => canScroll(element, event.deltaY));
    if (!destination) return;
    // Instant, not the CSS smooth behaviour: chained smooth animations lag behind a fast wheel.
    destination.scrollBy({ top: wheelPixels(event, destination), behavior: 'instant' });
    event.preventDefault();
  }, { passive: false, capture: true });

  // Keyboard scrolling for the chat when no text field has focus.
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return;
    if (!scrim.classList.contains('hidden') || !$('#onboard-scrim').classList.contains('hidden') || !$('#consent-scrim').classList.contains('hidden')) return;
    if ($('#panel').classList.contains('collapsed')) return;
    const target = event.target instanceof Element ? event.target : document.body;
    if (target.closest('input, textarea, select, [contenteditable]')) return;
    const direction = event.key === 'PageUp' || event.key === 'Home' ? -1 : 1;
    if (!canScroll(messages, direction)) return;
    event.preventDefault();
    if (event.key === 'Home') messages.scrollTo({ top: 0, behavior: 'smooth' });
    else if (event.key === 'End') messages.scrollTo({ top: messages.scrollHeight, behavior: 'smooth' });
    else messages.scrollBy({ top: direction * messages.clientHeight * 0.9, behavior: 'smooth' });
  });

  // Frameless transparent windows have inconsistent native drag/resize hit
  // areas. Pointer capture plus a narrow IPC command gives both controls a
  // dependable interaction without exposing arbitrary window bounds.
  function wireWindowGesture(element, action, edge = '') {
    if (!element) return;
    element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      element.setPointerCapture(event.pointerId);
      let pendingPoint = null;
      let gestureFrame = 0;
      const sendPoint = (phase, point) => cue.windowGesture({
        phase,
        action,
        edge,
        screenX: point.screenX,
        screenY: point.screenY,
      });
      const flushMove = () => {
        gestureFrame = 0;
        if (!pendingPoint) return;
        sendPoint('move', pendingPoint);
        pendingPoint = null;
      };
      const onMove = (moveEvent) => {
        pendingPoint = moveEvent;
        if (!gestureFrame) gestureFrame = requestAnimationFrame(flushMove);
      };
      const finish = (finishEvent, phase) => {
        if (gestureFrame) cancelAnimationFrame(gestureFrame);
        gestureFrame = 0;
        if (pendingPoint) sendPoint('move', pendingPoint);
        pendingPoint = null;
        sendPoint(phase, finishEvent);
        element.removeEventListener('pointermove', onMove);
        element.removeEventListener('pointerup', onUp);
        element.removeEventListener('pointercancel', onCancel);
        try { element.releasePointerCapture(event.pointerId); } catch (_) { /* already released */ }
      };
      const onUp = (upEvent) => finish(upEvent, 'end');
      const onCancel = (cancelEvent) => finish(cancelEvent, 'cancel');
      element.addEventListener('pointermove', onMove);
      element.addEventListener('pointerup', onUp, { once: true });
      element.addEventListener('pointercancel', onCancel, { once: true });
      sendPoint('start', event);
    });
  }
  wireWindowGesture($('#move-handle'), 'move');
  wireWindowGesture($('#resize-grip'), 'resize', 'se');

  // ---- assistant access request ------------------------------------------
  // Shown here rather than as a native dialog because cue hides its dock icon:
  // an OS panel from an accessory app never comes forward and cannot be clicked.
  const consentScrim = $('#consent-scrim');
  let pendingConsentId = null;

  function answerConsent(allowed) {
    if (!pendingConsentId) return;
    cue.appLinkConsentRespond(pendingConsentId, allowed);
    pendingConsentId = null;
    consentScrim.classList.add('hidden');
  }

  cue.on('applink:consent-request', (request) => {
    pendingConsentId = request.id;
    $('#cs-title').textContent = request.message;
    $('#cs-body').textContent = request.detail;
    $('#cs-allow').textContent = request.allowLabel;
    consentScrim.classList.remove('hidden');
    $('#cs-deny').focus();
  });

  $('#cs-allow').addEventListener('click', () => answerConsent(true));
  $('#cs-deny').addEventListener('click', () => answerConsent(false));
  // Anything other than a deliberate Allow is a no, including Escape and
  // clicking away.
  consentScrim.addEventListener('click', (e) => { if (e.target === consentScrim) answerConsent(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pendingConsentId) { e.preventDefault(); answerConsent(false); }
  });

  // ---- onboarding / first-run tutorial -----------------------------------
  const obScrim = $('#onboard-scrim');
  const permissionHelp = isWindows
    ? 'cue needs permission to see and hear. Open Windows Privacy & security settings, allow <strong>Microphone</strong> and <strong>Screen recording</strong> for cue, then come back here.'
    : 'cue needs two macOS permissions. Click each button, turn <strong>cue</strong> ON in the window that opens, then come back here.';
  const permissionButtons = isWindows
    ? [
        { label: 'Open Microphone settings', action: () => cue.openPane('ms-settings:privacy-microphone') },
        { label: 'Open Screen recording settings', action: () => cue.openPane('ms-settings:privacy-screenrecorder') }
      ]
    : [
        { label: 'Open Microphone settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone') },
        { label: 'Open Screen Recording settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture') }
      ];
  const assistShortcut = isWindows ? '<span class="kbd">Ctrl</span> <span class="kbd">↵</span>' : '<span class="kbd">⌘</span> <span class="kbd">↵</span>';
  const solveShortcut = isWindows ? '<span class="kbd">Ctrl</span> <span class="kbd">H</span>' : '<span class="kbd">⌘</span> <span class="kbd">H</span>';
  const quitShortcut = isWindows ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">X</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">X</span>';
  const OB_STEPS = [
    {
      icon: '👋',
      title: 'Welcome to cue',
      body: 'cue is a private AI copilot that floats over your screen. It can <strong>see your screen</strong>, <strong>hear your meetings</strong>, and help you answer questions or solve coding problems — while staying hidden from most screen shares.<br><br>This quick guide gets you running in about a minute.'
    },
    {
      icon: '🔐',
      title: 'Allow cue to see & hear',
      body: permissionHelp + '<ul><li><strong>Microphone</strong> — to hear you</li><li><strong>Screen recording</strong> — to see your screen and hear meeting audio</li></ul>',
      buttons: permissionButtons
    },
    {
      icon: '🔑',
      title: 'Connect an AI provider',
      body: 'cue uses <strong>your own</strong> API key — pick <span class="hl">OpenAI</span>, <span class="hl">Anthropic</span>, <span class="hl">Google Gemini</span>, or <span class="hl">Azure AI Foundry</span>. Get a key from your provider, then paste it into cue\'s Settings.<br><br><strong>Tip:</strong> For the <em>best</em> real-time listening, add a <span class="hl">Deepgram</span> key (lowest latency streaming transcription). Otherwise, an OpenAI key enables streaming via the Realtime API, and Gemini/Whisper work as batch fallbacks.',
      buttons: [{ label: 'Open cue Settings', action: () => { finishOnboard(); openSettings(); } }]
    },
    {
      icon: '🫥',
      title: 'Stay hidden in Zoom',
      body: 'cue is hidden from most screen shares automatically (Google Meet, Teams, QuickTime — nothing to do). <strong>Zoom needs one setting:</strong><br><br>Zoom → <span class="hl">Settings</span> → <span class="hl">Share Screen</span> → <span class="hl">Advanced</span> → <strong>Screen capture mode</strong> → choose <strong>“Advanced capture with window filtering.”</strong><br><br>Avoid “<strong>without</strong> window filtering” — that mode reveals cue.'
    },
    {
      icon: '✨',
      title: 'You’re all set',
      body: 'How to use cue:<ul><li>Click <strong>Listen</strong> to transcribe you and the conversation</li><li><strong>What should I say?</strong> drafts your next spoken reply</li><li>' + assistShortcut + ' — <strong>Assist</strong> uses your screen and conversation for broader help</li><li>' + solveShortcut + ' — solve a coding problem on screen</li><li>Type a question and press <span class="kbd">↵</span></li></ul>Reopen this guide anytime by clicking the <strong>cue logo</strong>. Quit with ' + quitShortcut + '.'
    }
  ];
  let obIndex = 0;
  function renderOnboard() {
    const step = OB_STEPS[obIndex];
    $('#ob-icon').textContent = step.icon;
    $('#ob-title').textContent = step.title;
    $('#ob-body').innerHTML = step.body;
    const btns = $('#ob-buttons'); btns.innerHTML = '';
    (step.buttons || []).forEach((b) => { const el = document.createElement('button'); el.textContent = b.label; el.addEventListener('click', b.action); btns.appendChild(el); });
    const dots = $('#ob-dots'); dots.innerHTML = '';
    OB_STEPS.forEach((_, i) => { const d = document.createElement('span'); if (i === obIndex) d.className = 'on'; dots.appendChild(d); });
    $('#ob-back').style.visibility = obIndex === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = obIndex === OB_STEPS.length - 1 ? 'Done' : 'Next';
    $('#ob-skip').style.visibility = obIndex === OB_STEPS.length - 1 ? 'hidden' : 'visible';
  }
  function showOnboard() { obIndex = 0; renderOnboard(); obScrim.classList.remove('hidden'); }
  async function finishOnboard() {
    obScrim.classList.add('hidden');
    if (settings && !settings.onboarded) { settings.onboarded = true; await cue.settingsSet({ onboarded: true }); }
  }
  $('#ob-next').addEventListener('click', () => { if (obIndex === OB_STEPS.length - 1) finishOnboard(); else { obIndex++; renderOnboard(); } });
  $('#ob-back').addEventListener('click', () => { if (obIndex > 0) { obIndex--; renderOnboard(); } });
  $('#ob-skip').addEventListener('click', finishOnboard);
  $('#logo-btn').addEventListener('click', showOnboard);

  // ---- boot --------------------------------------------------------------
  (async function boot() {
    settings = await cue.settingsGet();
    applyTextSize();
    const platformInfo = await cue.platformInfo();

    // R4: shortcut legend + hints, from the accelerators main actually registered
    shortcutInfo = (platformInfo && platformInfo.shortcuts) || {};
    chatWheelActive = !!(platformInfo && platformInfo.chatWheelActive);
    renderShortcutBar();

    // R5: prep status
    updatePrepStatus();
    // R6: smart tooltip
    updateSmartTooltip();
    // Fix 3: Adjust permission buttons based on actual Windows version.
    // ms-settings:privacy-screenrecorder only exists on Windows 11.
    // On Windows 10, screen capture needs no permission — so replace the button
    // with a more helpful note instead of an invalid settings link.
    if (isWindows && platformInfo.winBuild > 0 && platformInfo.winBuild < 22000) {
      // Windows 10: update the onboarding screen recording button to be more helpful
      const ob = OB_STEPS[1];
      ob.buttons = ob.buttons.filter((b) => !b.label.toLowerCase().includes('screen'));
      ob.body = 'cue needs microphone permission to hear you. Click the button below to open Windows microphone settings and allow cue.<br><br><strong>Screen capture works automatically on Windows 10</strong> — no additional permission needed.<ul><li><strong>Microphone</strong> — to hear you</li><li><strong>Screen recording</strong> — works automatically on Windows 10</li></ul>';
    }

    renderSmartPill();
    setEmptyStateVisible(true);
    syncPlaceholder();
    updateHistoryBadge(); // FIX #3: Initialize badge on boot
    updateSendButtonState(); // Initialize send button state

    // Fix placeholder shortcut hint to match platform
    if (isWindows) {
      placeholder.innerHTML = 'Ask about your screen or conversation, or <span class="keycap">Ctrl</span><span class="keycap">⏎</span> for Assist';
    }

    const st = await cue.captureState();
    captureActive = !!st.active;
    $('#live-dot').classList.toggle('off', !st.active);
    // Always-on listening: main starts mic + PC audio as a user gesture.
    if (await ensureListening()) cue.startListening();
    if (!settings.onboarded) showOnboard();
  })();
})();
