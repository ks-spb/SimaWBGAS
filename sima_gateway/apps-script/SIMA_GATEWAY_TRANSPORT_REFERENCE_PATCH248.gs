/**
 * PATCH248 — эталон транспорта российского Sima gateway.
 *
 * ВАЖНО: этот файл нельзя вставлять отдельно в production. Полные WB/Ozon-файлы
 * уже содержат интеграцию в существующие HTTP-обёртки, обработку бинарного
 * order-file, запрет повторов Sima POST/PUT и защиту ручного ТЗ закупки 493010.
 */
function prepareSimaGatewayFetchPatch248_(originalUrl, params, source) {
  var original = String(originalUrl || '');
  var match = original.match(/^https:\/\/(?:www\.)?sima-land\.ru(\/[^#]*)$/i);
  if (!match) return { url: originalUrl, params: params || {}, proxied: false };

  var props = PropertiesService.getScriptProperties();
  var base = String(props.getProperty('SIMA_GATEWAY_BASE_URL') || '').trim().replace(/\/+$/, '');
  var secret = String(props.getProperty('SIMA_GATEWAY_HMAC_SECRET') || '');
  if (!base || !secret) throw new Error('SIMA_GATEWAY_NOT_CONFIGURED_PATCH248');
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) throw new Error('SIMA_GATEWAY_BASE_URL_INVALID_PATCH248');
  if (secret.length < 32) throw new Error('SIMA_GATEWAY_HMAC_SECRET_TOO_SHORT_PATCH248');

  var pathAndQuery = match[1];
  var out = Object.assign({}, params || {});
  delete out.url;
  var headers = Object.assign({}, out.headers || {});
  Object.keys(headers).forEach(function(k) {
    if (String(k).toLowerCase() === 'x-api-key') delete headers[k];
  });

  var method = String(out.method || 'get').toUpperCase();
  var payload = out.payload;
  var bodyBytes = Utilities.newBlob('', 'application/octet-stream').getBytes();
  if (payload !== undefined && payload !== null) {
    if (Array.isArray(payload)) bodyBytes = payload.slice();
    else if (payload && typeof payload.getBytes === 'function') bodyBytes = payload.getBytes();
    else bodyBytes = Utilities.newBlob(String(payload), 'application/octet-stream').getBytes();
  }
  var bodyHashBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bodyBytes);
  var bodyHash = bodyHashBytes.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
  var timestamp = String(Math.floor(Date.now() / 1000));
  var nonce = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  var canonical = method + '\n' + pathAndQuery + '\n' + timestamp + '\n' + nonce + '\n' + bodyHash;
  var sigBytes = Utilities.computeHmacSha256Signature(canonical, secret, Utilities.Charset.UTF_8);
  var signature = sigBytes.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');

  headers['X-Gateway-Timestamp'] = timestamp;
  headers['X-Gateway-Nonce'] = nonce;
  headers['X-Gateway-Body-SHA256'] = bodyHash;
  headers['X-Gateway-Signature'] = signature;
  headers['X-Gateway-Request-ID'] = Utilities.getUuid();
  headers['X-Gateway-Source'] = String(source || 'WB_APPS_SCRIPT');
  out.headers = headers;

  return {
    url: base + pathAndQuery,
    params: out,
    proxied: true,
    originalUrl: original
  };
}
