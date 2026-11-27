'use strict';

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bgsk_[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

function safeErrorMessage(error, { secrets = [], fallback = 'An unexpected provider error occurred.', maxLength = 800 } = {}) {
  let message = error && error.message ? String(error.message) : String(error || '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) message = message.split(secret).join('[redacted]');
  }
  for (const pattern of SECRET_PATTERNS) message = message.replace(pattern, '[redacted]');
  message = message
    .replace(/((?:authorization|api[-_ ]?key|token)\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!message) message = fallback;
  if (message.length > maxLength) message = message.slice(0, Math.max(0, maxLength - 1)) + '…';
  return message;
}

const PROVIDER_DIAGNOSTICS = Object.freeze({
  quota: Object.freeze({ code: 'provider_quota', message: 'The AI provider request failed because its usage limit was reached.' }),
  authentication: Object.freeze({ code: 'provider_authentication', message: 'The AI provider rejected the configured credentials.' }),
  permission: Object.freeze({ code: 'provider_permission', message: 'The AI provider denied the request.' }),
  unavailable: Object.freeze({ code: 'provider_unavailable', message: 'The requested AI provider resource was unavailable.' }),
  timeout: Object.freeze({ code: 'provider_timeout', message: 'The AI provider request timed out.' }),
  network: Object.freeze({ code: 'provider_network', message: 'The AI provider could not be reached.' }),
  error: Object.freeze({ code: 'provider_error', message: 'The AI provider request failed.' }),
});

/**
 * Return only a fixed diagnostic category and message. Provider-controlled
 * response bodies may contain reflected transcript, resume, or prompt text;
 * those details can be shown locally after redaction, but must never be copied
 * into the AppLink event ring or a diagnostics bundle.
 */
function providerErrorDiagnostic(error) {
  const statusValue = error && (error.status ?? error.statusCode ?? error.response?.status);
  const status = Number(statusValue);
  const providerCode = error && error.code;
  let rawMessage = '';
  try { rawMessage = error && error.message ? String(error.message) : String(error || ''); } catch { /* Generic category below. */ }
  const text = `${Number.isFinite(status) ? status : ''} ${providerCode || ''} ${rawMessage}`.toLowerCase();

  if (status === 429 || /quota|rate[ _-]?limit|too many requests|resource_exhausted/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.quota };
  }
  if (status === 401 || /unauthori[sz]ed|invalid api[ _-]?key|authentication failed/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.authentication };
  }
  if (status === 403 || /\bforbidden\b|permission denied/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.permission };
  }
  if (status === 404 || /\bnot found\b|\bunavailable\b|model_not_found/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.unavailable };
  }
  if (status === 408 || status === 504 || /timed?\s*out|timeout|aborted?/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.timeout };
  }
  if (/\beconn|\benet|\behost|\bdns\b|socket|network|fetch failed|connection (?:error|failed|refused)/.test(text)) {
    return { ...PROVIDER_DIAGNOSTICS.network };
  }
  return { ...PROVIDER_DIAGNOSTICS.error };
}

module.exports = { providerErrorDiagnostic, safeErrorMessage };
