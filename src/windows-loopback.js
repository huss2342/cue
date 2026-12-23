const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const PCM_CHUNK_BYTES = 3200; // 100 ms of mono 16 kHz PCM16
const CAPTURE_COMMAND = `
  $ErrorActionPreference = 'Stop'
  try { Add-Type -TypeDefinition ([Console]::In.ReadToEnd()); [CueWindowsLoopback]::Run() }
  catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }
`;

function startWindowsLoopback({ onPcm, onError }) {
  const source = readFileSync(path.join(__dirname, 'windows-loopback.cs'), 'utf8');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CAPTURE_COMMAND], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stopping = false;
  let failure = '';
  let remainder = Buffer.alloc(0);
  child.stdout.on('data', (data) => {
    if (stopping) return;
    const pcm = remainder.length ? Buffer.concat([remainder, data]) : data;
    let offset = 0;
    for (; offset + PCM_CHUNK_BYTES <= pcm.length; offset += PCM_CHUNK_BYTES) {
      onPcm(pcm.subarray(offset, offset + PCM_CHUNK_BYTES));
    }
    remainder = Buffer.from(pcm.subarray(offset));
  });
  child.stderr.setEncoding('utf8').on('data', (message) => {
    failure = (failure + message).slice(-500);
  });
  child.stdin.on('error', () => {}); // Capture the startup error from the process itself.
  child.on('error', (error) => { failure = error.message; });
  child.on('close', () => {
    if (!stopping) onError(failure.trim() || 'Windows loopback stopped.');
  });
  child.stdin.end(source);

  return () => {
    stopping = true;
    child.kill();
  };
}

module.exports = { startWindowsLoopback };
