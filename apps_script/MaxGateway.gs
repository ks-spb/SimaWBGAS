/**
 * MAX transport through the existing Russian gateway.
 *
 * The transport is enabled by the verified server release. Script Properties
 * contain only an emergency kill switch; the MAX bot token stays on the server.
 */

var MAX_FULFILLMENT_GATEWAY_POLICY_V1 = Object.freeze({
  enabledByCode: true,
  emergencyDisableProperty: 'MAX_GATEWAY_EMERGENCY_DISABLED',
  masterSecretProperty: 'SIMA_GATEWAY_HMAC_SECRET',
  baseUrl: 'https://4c1c42ab059f.vps.myjino.ru',
  endpointPath: '/max/v1/fulfillment',
  purpose: 'MAX_FULFILLMENT_V1',
  contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
});

var MAX_HEALTH_REPORT_GATEWAY_POLICY_V1 = Object.freeze({
  enabledByCode: true,
  emergencyDisableProperty: 'MAX_GATEWAY_EMERGENCY_DISABLED',
  masterSecretProperty: 'SIMA_GATEWAY_HMAC_SECRET',
  baseUrl: 'https://4c1c42ab059f.vps.myjino.ru',
  endpointPath: '/max/v1/health-report',
  purpose: 'MAX_HEALTH_REPORT_V1',
  contentType: 'application/json'
});

/**
 * Resolves the optional MAX gateway configuration without logging secrets.
 * @returns {{ enabled: boolean, ready: boolean, reason: string, endpoint: string, masterSecret: string }}
 */
function getMaxFulfillmentGatewayConfig_() {
  var policy = MAX_FULFILLMENT_GATEWAY_POLICY_V1;
  var props = PropertiesService.getScriptProperties();
  var emergencyDisabled = String(props.getProperty(policy.emergencyDisableProperty) || '').toLowerCase() === 'true';
  var enabled = policy.enabledByCode === true && !emergencyDisabled;
  var masterSecret = String(props.getProperty(policy.masterSecretProperty) || '').trim();
  var endpoint = policy.baseUrl.replace(/\/+$/, '') + policy.endpointPath;
  if (!enabled) return { enabled: false, ready: false, reason: emergencyDisabled ? 'MAX_GATEWAY_EMERGENCY_DISABLED' : 'MAX_GATEWAY_RELEASE_DISABLED', endpoint: endpoint, masterSecret: '' };
  if (masterSecret.length < 32) return { enabled: true, ready: false, reason: 'MAX_GATEWAY_HMAC_SECRET_MISSING', endpoint: endpoint, masterSecret: '' };
  return { enabled: true, ready: true, reason: '', endpoint: endpoint, masterSecret: masterSecret };
}

/**
 * Resolves the gateway used for health reports. The MAX chat ID and bot token
 * are intentionally stored only on the server.
 * @returns {{ enabled: boolean, ready: boolean, reason: string, endpoint: string, masterSecret: string }}
 */
function getMaxHealthReportGatewayConfig_() {
  var policy = MAX_HEALTH_REPORT_GATEWAY_POLICY_V1;
  var props = PropertiesService.getScriptProperties();
  var emergencyDisabled = String(props.getProperty(policy.emergencyDisableProperty) || '').toLowerCase() === 'true';
  var enabled = policy.enabledByCode === true && !emergencyDisabled;
  var masterSecret = String(props.getProperty(policy.masterSecretProperty) || '').trim();
  var endpoint = policy.baseUrl.replace(/\/+$/, '') + policy.endpointPath;
  if (!enabled) return { enabled: false, ready: false, reason: 'MAX_GATEWAY_EMERGENCY_DISABLED', endpoint: endpoint, masterSecret: '' };
  if (masterSecret.length < 32) return { enabled: true, ready: false, reason: 'MAX_GATEWAY_HMAC_SECRET_MISSING', endpoint: endpoint, masterSecret: '' };
  return { enabled: true, ready: true, reason: '', endpoint: endpoint, masterSecret: masterSecret };
}

/**
 * Sends a deduplicated text health report through the server gateway.
 * @param {Object} gatewayConfig
 * @param {string} text
 * @param {string} dedupKey
 * @returns {{ transport: string, ok: boolean, messageHttpCode: number, messageResponseTextSafe: string }}
 */
function sendHealthReportViaGateway_(gatewayConfig, text, dedupKey) {
  var request = buildMaxHealthReportGatewayRequest_(gatewayConfig, text, dedupKey);
  var response = countedUrlFetchPatch210_(request.url, {
    method: 'post',
    payload: request.body,
    contentType: MAX_HEALTH_REPORT_GATEWAY_POLICY_V1.contentType,
    headers: request.headers,
    muteHttpExceptions: true,
    timeoutSeconds: 45
  });
  var raw = response.getContentText() || '';
  var parsed = parseMaxGatewayResponse_(raw);
  return {
    transport: 'RUSSIAN_GATEWAY_MAX_HEALTH_V1',
    ok: response.getResponseCode() >= 200 && response.getResponseCode() < 300 && parsed.ok === true && parsed.sent === true,
    messageHttpCode: Number(parsed.message_http_status || 0),
    messageResponseTextSafe: truncateStringSafe_(maskMaxSecretsInString_(raw), 1000)
  };
}

/**
 * Builds a signed JSON request without a MAX token or chat identifier.
 * @param {Object} gatewayConfig
 * @param {string} text
 * @param {string} dedupKey
 * @returns {{ url: string, body: string, headers: Object }}
 */
function buildMaxHealthReportGatewayRequest_(gatewayConfig, text, dedupKey) {
  var message = String(text || '').trim();
  var key = String(dedupKey || '').trim();
  if (!message || message.length > 12288) throw new Error('MAX_HEALTH_REPORT_TEXT_INVALID');
  if (!isMaxGatewayIdempotencyKeySafe_(key)) throw new Error('MAX_GATEWAY_IDEMPOTENCY_KEY_INVALID');
  var body = JSON.stringify({ text: message });
  var timestamp = String(Math.floor(Date.now() / 1000));
  var nonce = Utilities.getUuid();
  var bodyHash = digestToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body, Utilities.Charset.UTF_8));
  var canonical = buildMaxHealthReportGatewayCanonical_(timestamp, nonce, bodyHash);
  var secret = deriveMaxGatewayPurposeSecret_(gatewayConfig.masterSecret, MAX_HEALTH_REPORT_GATEWAY_POLICY_V1.purpose);
  var signature = digestToHex_(Utilities.computeHmacSha256Signature(canonical, secret, Utilities.Charset.UTF_8));
  return {
    url: gatewayConfig.endpoint,
    body: body,
    headers: {
      'X-Gateway-Timestamp': timestamp,
      'X-Gateway-Nonce': nonce,
      'X-Gateway-Body-SHA256': bodyHash,
      'X-Gateway-Signature': signature,
      'X-Gateway-Request-ID': Utilities.getUuid(),
      'X-Gateway-Source': 'WB_GAS_MAX_HEALTH_REPORT',
      'X-Max-Idempotency-Key': key
    }
  };
}

/** @returns {string} */
function buildMaxHealthReportGatewayCanonical_(timestamp, nonce, bodyHash) {
  var policy = MAX_HEALTH_REPORT_GATEWAY_POLICY_V1;
  return [policy.purpose, 'POST', policy.endpointPath, timestamp, nonce, bodyHash].join('\n');
}

/**
 * Sends an XLSX to MAX through the gateway and normalizes the result for the
 * existing fulfillment state machine.
 * @param {Object} gatewayConfig
 * @param {Blob} blob
 * @param {string} dedupKey
 * @returns {{ transport: string, ok: boolean, uploadHttpCode: number, messageHttpCode: number, maxMessageAttempts: number, messageResponseTextSafe: string }}
 */
function sendFulfillmentTzViaGateway_(gatewayConfig, blob, dedupKey) {
  var request = buildMaxFulfillmentGatewayRequest_(gatewayConfig, blob, dedupKey);
  var response = countedUrlFetchPatch210_(request.url, {
    method: 'post',
    payload: request.bytes,
    contentType: MAX_FULFILLMENT_GATEWAY_POLICY_V1.contentType,
    headers: request.headers,
    muteHttpExceptions: true,
    timeoutSeconds: 60
  });
  var raw = response.getContentText() || '';
  var parsed = parseMaxGatewayResponse_(raw);
  return {
    transport: 'RUSSIAN_GATEWAY_MAX_V1',
    ok: response.getResponseCode() >= 200 && response.getResponseCode() < 300 && parsed.ok === true && parsed.sent === true,
    uploadHttpCode: Number(parsed.upload_http_status || 0),
    messageHttpCode: Number(parsed.message_http_status || 0),
    maxMessageAttempts: Number(parsed.message_attempts || 0),
    messageResponseTextSafe: truncateStringSafe_(maskMaxSecretsInString_(raw), 1000)
  };
}

/**
 * Selects exactly one delivery transport. Gateway mode never falls back to a
 * direct MAX request because an ambiguous failure must not create a duplicate.
 * @param {Object} cfg
 * @param {Object} gatewayConfig
 * @param {Blob} blob
 * @param {string} dedupKey
 * @returns {Object}
 */
function dispatchFulfillmentTzToMax_(cfg, gatewayConfig, blob, dedupKey) {
  if (gatewayConfig && gatewayConfig.enabled) {
    if (!gatewayConfig.ready) throw new Error(gatewayConfig.reason || 'MAX_GATEWAY_NOT_READY');
    return sendFulfillmentTzViaGateway_(gatewayConfig, blob, dedupKey);
  }
  return sendFulfillmentTzDirectToMax_(cfg, blob);
}

/**
 * Legacy direct MAX delivery retained only while the gateway is explicitly
 * disabled. It preserves the historical attachment-readiness retry behavior.
 * @param {Object} cfg
 * @param {Blob} blob
 * @returns {Object}
 */
function sendFulfillmentTzDirectToMax_(cfg, blob) {
  var uploadsCreate = getMaxUploadUrlForFile_(cfg);
  var uploadUrl = extractMaxUploadTargetUrl_(uploadsCreate.parsed);
  if (!uploadUrl) throw new Error('MAX_UPLOAD_URL_MISSING');
  var upload = uploadFileBlobToMax_(cfg, uploadUrl, blob);
  var payload = upload.parsed !== null && typeof upload.parsed === 'object' ? upload.parsed : { _rawTruncated: upload.responseTextTruncated };
  var message = sendMaxFulfillmentAttachmentWithRetry_(cfg, payload);
  return {
    transport: 'DIRECT_MAX_API_V2',
    ok: message.ok === true && upload.httpCode >= 200 && upload.httpCode < 300,
    uploadHttpCode: upload.httpCode,
    messageHttpCode: message.httpCode,
    maxMessageAttempts: message.attempts,
    messageResponseTextSafe: maxMessageResponseTextSafe_(message.responseBodyRaw || ''),
    uploadDiag: extractMaxUploadResponseSafeDiagnostics_(upload.parsed)
  };
}

/**
 * @param {Object} cfg
 * @param {Object} uploadedPayload
 * @returns {{ ok: boolean, httpCode: number, attempts: number, responseBodyRaw: string }}
 */
function sendMaxFulfillmentAttachmentWithRetry_(cfg, uploadedPayload) {
  var message = null;
  var attempts = 0;
  var text = buildFinalFulfillmentTzMaxMessageText_({});
  for (var attempt = 1; attempt <= 6; attempt++) {
    attempts = attempt;
    message = sendMaxUploadedFileMessage_(cfg, cfg.maxChatId, text, uploadedPayload);
    var bodySafe = maxMessageResponseTextSafe_(message.responseBodyRaw || '');
    if (!(message.httpCode === 400 && bodySafe.indexOf('attachment.not.ready') >= 0) || message.ok === true) break;
    Utilities.sleep(5000);
  }
  return { ok: message && message.ok === true, httpCode: Number(message && message.httpCode || 0), attempts: attempts, responseBodyRaw: String(message && message.responseBodyRaw || '') };
}

/**
 * Builds a signed raw-XLSX request. The filename and package key are part of
 * the signature, so they cannot be changed between Apps Script and gateway.
 * @param {Object} gatewayConfig
 * @param {Blob} blob
 * @param {string} dedupKey
 * @returns {{ url: string, bytes: number[], headers: Object }}
 */
function buildMaxFulfillmentGatewayRequest_(gatewayConfig, blob, dedupKey) {
  var bytes = blob.getBytes();
  var filename = String(blob.getName() || '').trim();
  var key = String(dedupKey || '').trim();
  if (!isMaxGatewayFilenameSafe_(filename)) throw new Error('MAX_GATEWAY_FILENAME_INVALID');
  if (!isMaxGatewayIdempotencyKeySafe_(key)) throw new Error('MAX_GATEWAY_IDEMPOTENCY_KEY_INVALID');
  var timestamp = String(Math.floor(Date.now() / 1000));
  var nonce = Utilities.getUuid();
  var bodyHash = digestToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes));
  var canonical = buildMaxFulfillmentGatewayCanonical_(timestamp, nonce, bodyHash, key, filename);
  var derivedSecret = deriveMaxFulfillmentGatewaySecret_(gatewayConfig.masterSecret);
  var signature = digestToHex_(Utilities.computeHmacSha256Signature(canonical, derivedSecret, Utilities.Charset.UTF_8));
  return {
    url: gatewayConfig.endpoint,
    bytes: bytes,
    headers: {
      'X-Gateway-Timestamp': timestamp,
      'X-Gateway-Nonce': nonce,
      'X-Gateway-Body-SHA256': bodyHash,
      'X-Gateway-Signature': signature,
      'X-Gateway-Request-ID': Utilities.getUuid(),
      'X-Gateway-Source': 'WB_GAS_MAX_FULFILLMENT',
      'X-Max-Idempotency-Key': key,
      'X-Max-Filename': filename
    }
  };
}

/**
 * @param {string} timestamp
 * @param {string} nonce
 * @param {string} bodyHash
 * @param {string} dedupKey
 * @param {string} filename
 * @returns {string}
 */
function buildMaxFulfillmentGatewayCanonical_(timestamp, nonce, bodyHash, dedupKey, filename) {
  var policy = MAX_FULFILLMENT_GATEWAY_POLICY_V1;
  return [policy.purpose, 'POST', policy.endpointPath, timestamp, nonce, bodyHash, dedupKey, filename].join('\n');
}

/**
 * Creates a purpose-bound signing key from the existing gateway master secret.
 * @param {string} masterSecret
 * @returns {string}
 */
function deriveMaxFulfillmentGatewaySecret_(masterSecret) {
  return deriveMaxGatewayPurposeSecret_(masterSecret, MAX_FULFILLMENT_GATEWAY_POLICY_V1.purpose);
}

/**
 * Derives a separate signing key for each gateway purpose from one master key.
 * @param {string} masterSecret
 * @param {string} purpose
 * @returns {string}
 */
function deriveMaxGatewayPurposeSecret_(masterSecret, purpose) {
  var bytes = Utilities.computeHmacSha256Signature(String(purpose || ''), String(masterSecret || ''), Utilities.Charset.UTF_8);
  return digestToHex_(bytes);
}

/**
 * @param {string} raw
 * @returns {Object}
 */
function parseMaxGatewayResponse_(raw) {
  try {
    var parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isMaxGatewayFilenameSafe_(value) {
  return /^[A-Za-z0-9._-]{6,120}\.xlsx$/i.test(String(value || ''));
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isMaxGatewayIdempotencyKeySafe_(value) {
  return /^[A-Za-z0-9._:-]{16,128}$/.test(String(value || ''));
}

/**
 * Pure regression fixture for the server-compatible request canonicalization.
 * @returns {{ dryRun: boolean, pass: boolean, canonical: string, derivedSecretLength: number }}
 */
function testMaxFulfillmentGatewayCanonicalFixture() {
  var canonical = buildMaxFulfillmentGatewayCanonical_('1700000000', 'nonce-1234567890', 'a'.repeat(64), 'package-key-123456', 'fulfillment.xlsx');
  var checks = {
    method: canonical.indexOf('\nPOST\n/max/v1/fulfillment\n') >= 0,
    packageKey: canonical.indexOf('\npackage-key-123456\nfulfillment.xlsx') >= 0,
    filename: isMaxGatewayFilenameSafe_('fulfillment.xlsx'),
    idempotency: isMaxGatewayIdempotencyKeySafe_('package-key-123456')
  };
  return {
    dryRun: true,
    pass: Object.keys(checks).every(function(key) { return checks[key] === true; }),
    canonical: canonical,
    derivedSecretLength: 64
  };
}

/**
 * Pure regression fixture for the health-report signing format.
 * @returns {{ dryRun: boolean, pass: boolean, canonical: string, keyValid: boolean }}
 */
function testMaxHealthReportGatewayCanonicalFixture() {
  var canonical = buildMaxHealthReportGatewayCanonical_('1700000000', 'nonce-1234567890', 'a'.repeat(64));
  var checks = {
    method: canonical.indexOf('\nPOST\n/max/v1/health-report\n') >= 0,
    purpose: canonical.indexOf('MAX_HEALTH_REPORT_V1\n') === 0,
    key: isMaxGatewayIdempotencyKeySafe_('health-daily-2026-07-28')
  };
  return {
    dryRun: true,
    pass: Object.keys(checks).every(function(key) { return checks[key] === true; }),
    canonical: canonical,
    keyValid: checks.key
  };
}
