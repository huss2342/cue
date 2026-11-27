/* cue macOS permission gate. Kept external so the page can use a strict CSP. */
(function () {
  'use strict';

  const cue = window.cue;
  const statusMic = document.getElementById('status-mic');
  const statusScreen = document.getElementById('status-screen');
  const rowMic = document.getElementById('row-mic');
  const rowScreen = document.getElementById('row-screen');
  const badgeMic = document.getElementById('badge-mic');
  const badgeScreen = document.getElementById('badge-screen');
  const btnMic = document.getElementById('btn-mic');
  const btnScreen = document.getElementById('btn-screen');
  const checkBtn = document.getElementById('check-btn');
  const continueBtn = document.getElementById('continue-btn');
  const quitBtn = document.getElementById('quit-btn');

  function updateUI(status) {
    const micOk = status.mic === 'granted';
    const screenOk = status.screen === 'granted';

    rowMic.className = 'perm-row no-drag ' + (micOk ? 'granted' : 'denied');
    statusMic.textContent = micOk
      ? 'Granted'
      : (status.mic === 'not-determined' ? 'Not yet requested' : 'Not granted — open Settings to allow');
    statusMic.className = 'perm-status ' + (micOk ? 'ok' : 'bad');
    badgeMic.textContent = micOk ? '✓' : '✗';
    badgeMic.className = 'perm-badge ' + (micOk ? 'ok' : 'bad');
    btnMic.classList.toggle('hidden', micOk);

    rowScreen.className = 'perm-row no-drag ' + (screenOk ? 'granted' : 'denied');
    statusScreen.textContent = screenOk
      ? 'Granted'
      : (status.screen === 'not-determined' ? 'Not yet requested' : 'Not granted — open Settings to allow');
    statusScreen.className = 'perm-status ' + (screenOk ? 'ok' : 'bad');
    badgeScreen.textContent = screenOk ? '✓' : '✗';
    badgeScreen.className = 'perm-badge ' + (screenOk ? 'ok' : 'bad');
    btnScreen.classList.toggle('hidden', screenOk);
    continueBtn.disabled = !(micOk && screenOk);
  }

  async function checkPermissions() {
    checkBtn.classList.add('checking');
    checkBtn.textContent = 'Checking…';
    try {
      updateUI(await cue.permissionsCheck());
    } catch (error) {
      cue.log('permissions check failed');
    } finally {
      checkBtn.classList.remove('checking');
      checkBtn.textContent = 'Check Again';
    }
  }

  btnMic.addEventListener('click', () => {
    cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
  });
  btnScreen.addEventListener('click', () => {
    cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  });
  checkBtn.addEventListener('click', checkPermissions);
  continueBtn.addEventListener('click', () => cue.permissionsContinue());
  quitBtn.addEventListener('click', () => cue.quit());

  void checkPermissions();
})();
