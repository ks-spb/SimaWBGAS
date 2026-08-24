/**
 * Ценовая стратегия WB-заказов и предупреждения в MAX.
 *
 * Чистые функции принимают числовые значения и не читают Sheets/API.
 * Отправка уведомления вынесена в отдельный application-service helper.
 */

const ORDER_PRICE_TOLERANCE_POLICY_V2 = Object.freeze({
  version: 2,
  maxDeviationRatioExclusive: 0.5,
  warningCode: 'WB_ORDER_PRICE_BELOW_MIN_ALLOWED_WITH_WARNING',
  blockedCode: 'WB_ORDER_PRICE_BELOW_MIN_PRICE',
  missingCode: 'WB_ORDER_PRICE_MISSING'
});

/**
 * @param {*} value
 * @returns {number|null}
 */
function orderPriceFinitePositiveV2_(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * Strategy: разрешает цену ниже минимума, если отклонение строго меньше 50%.
 * @param {*} orderPriceRaw
 * @param {*} minPriceRaw
 * @returns {Object}
 */
function evaluateOrderPriceTolerancePolicyV2_(orderPriceRaw, minPriceRaw) {
  const orderPrice = orderPriceFinitePositiveV2_(orderPriceRaw);
  const minPrice = orderPriceFinitePositiveV2_(minPriceRaw);
  if (orderPrice === null) {
    return orderPricePolicyDecisionV2_(false, false, ORDER_PRICE_TOLERANCE_POLICY_V2.missingCode, orderPriceRaw, minPriceRaw);
  }
  if (minPrice === null || orderPrice >= minPrice) {
    return orderPricePolicyDecisionV2_(true, false, '', orderPrice, minPrice);
  }
  const deviationRatio = (minPrice - orderPrice) / minPrice;
  const allowed = deviationRatio < ORDER_PRICE_TOLERANCE_POLICY_V2.maxDeviationRatioExclusive;
  return orderPricePolicyDecisionV2_(
    allowed,
    allowed,
    allowed ? ORDER_PRICE_TOLERANCE_POLICY_V2.warningCode : ORDER_PRICE_TOLERANCE_POLICY_V2.blockedCode,
    orderPrice,
    minPrice
  );
}

/**
 * @param {boolean} ok
 * @param {boolean} warningRequired
 * @param {string} decisionCode
 * @param {*} orderPriceRaw
 * @param {*} minPriceRaw
 * @returns {Object}
 */
function orderPricePolicyDecisionV2_(ok, warningRequired, decisionCode, orderPriceRaw, minPriceRaw) {
  const orderPrice = orderPriceFinitePositiveV2_(orderPriceRaw);
  const minPrice = orderPriceFinitePositiveV2_(minPriceRaw);
  const shortfallRub = orderPrice !== null && minPrice !== null ? Math.max(0, minPrice - orderPrice) : '';
  const deviationRatio = shortfallRub !== '' && minPrice > 0 ? shortfallRub / minPrice : '';
  return {
    ok: ok === true,
    reason: ok === true ? '' : String(decisionCode || ORDER_PRICE_TOLERANCE_POLICY_V2.blockedCode),
    decisionCode: String(decisionCode || ''),
    warningRequired: warningRequired === true,
    orderPrice: orderPrice === null ? '' : orderPrice,
    minPrice: minPrice === null ? '' : minPrice,
    diff: shortfallRub === '' ? '' : orderPrice - minPrice,
    shortfallRub: shortfallRub,
    deviationRatio: deviationRatio,
    deviationPercent: deviationRatio === '' ? '' : deviationRatio * 100,
    policyVersion: ORDER_PRICE_TOLERANCE_POLICY_V2.version
  };
}

/**
 * @param {string} snapshotRaw
 * @param {string} wbOrderId
 * @param {string} nmId
 * @param {string} simaSid
 * @returns {Object|null}
 */
function resolveStoredOrderPriceDecisionV2_(snapshotRaw, wbOrderId, nmId, simaSid) {
  const raw = String(snapshotRaw || '').trim();
  if (raw.indexOf(WB_ORDER_PRICE_GATE_SNAPSHOT_PREFIX_PATCH267R) !== 0) return null;
  try {
    const snapshot = JSON.parse(raw.slice(WB_ORDER_PRICE_GATE_SNAPSHOT_PREFIX_PATCH267R.length));
    const matches = Number(snapshot && snapshot.v || 0) === 1 &&
      typeof snapshot.pass === 'boolean' &&
      (!snapshot.wbOrderId || !wbOrderId || String(snapshot.wbOrderId) === String(wbOrderId)) &&
      (!snapshot.nmId || !nmId || String(snapshot.nmId) === String(nmId)) &&
      (!snapshot.simaSid || !simaSid || String(snapshot.simaSid) === String(simaSid));
    return matches ? evaluateStoredOrderPriceSnapshotV2_(snapshot) : null;
  } catch (error) {
    return null;
  }
}

/**
 * Переоценивает в том числе старый отрицательный WB_PRICE_GATE_V1.
 * @param {Object} snapshot
 * @returns {Object}
 */
function evaluateStoredOrderPriceSnapshotV2_(snapshot) {
  snapshot = snapshot || {};
  const decision = evaluateOrderPriceTolerancePolicyV2_(snapshot.orderPrice, snapshot.minPrice);
  if (decision.orderPrice === '' && typeof snapshot.pass === 'boolean') {
    decision.ok = snapshot.pass === true;
    decision.reason = decision.ok ? '' : String(snapshot.reason || ORDER_PRICE_TOLERANCE_POLICY_V2.missingCode);
  }
  decision.sourcePatch267R = 'ORDER_FIRST_SEEN_PRICE_SNAPSHOT_REEVALUATED_V2';
  decision.checkedAtPatch267R = String(snapshot.checkedAt || '');
  return decision;
}

/**
 * @param {string} wbOrderId
 * @param {string} nmId
 * @param {string} simaSid
 * @param {Object} decision
 * @returns {Object|null}
 */
function buildOrderPriceWarningDescriptorV2_(wbOrderId, nmId, simaSid, decision) {
  if (!decision || decision.warningRequired !== true) return null;
  return {
    required: true,
    code: ORDER_PRICE_TOLERANCE_POLICY_V2.warningCode,
    wbOrderId: String(wbOrderId || '').trim(),
    nmId: String(nmId || '').trim(),
    simaSid: String(simaSid || '').trim(),
    orderPrice: Number(decision.orderPrice),
    minPrice: Number(decision.minPrice),
    shortfallRub: Number(decision.shortfallRub),
    deviationPercent: Number(decision.deviationPercent),
    policyVersion: ORDER_PRICE_TOLERANCE_POLICY_V2.version
  };
}

/**
 * @param {number} value
 * @returns {string}
 */
function formatOrderPriceWarningNumberV2_(value) {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

/**
 * @param {Object} warning
 * @param {string} simaRequestId
 * @returns {string}
 */
function buildOrderPriceToleranceMaxMessageV2_(warning, simaRequestId) {
  return [
    '⚠️ WB_GAS — заказ принят ниже минимальной цены',
    'Заказ WB: ' + String(warning.wbOrderId || ''),
    'Артикул Сима: ' + String(warning.simaSid || ''),
    'nmID: ' + String(warning.nmId || ''),
    'Цена заказа: ' + formatOrderPriceWarningNumberV2_(warning.orderPrice) + ' ₽',
    'Минимальная цена: ' + formatOrderPriceWarningNumberV2_(warning.minPrice) + ' ₽',
    'Отклонение: ' + formatOrderPriceWarningNumberV2_(warning.shortfallRub) + ' ₽ (' +
      formatOrderPriceWarningNumberV2_(warning.deviationPercent) + '%)',
    'Решение: продавать; отклонение меньше 50%, отмена экономически невыгодна.',
    'Заявка Сима: ' + String(simaRequestId || 'создана')
  ].join('\n');
}

/**
 * Отправляет предупреждение в тот же серверный MAX-чат, что ежедневный мониторинг.
 * @param {Object} candidate
 * @param {string} simaRequestId
 * @returns {Object}
 */
function notifyOrderPriceToleranceAcceptedV2_(candidate, simaRequestId) {
  const warning = candidate && candidate.priceWarningV2;
  if (!warning || warning.required !== true) {
    return { pass: true, sent: false, skipped: true, reason: 'ORDER_PRICE_WARNING_NOT_REQUIRED' };
  }
  const report = { status: 'YELLOW', message: buildOrderPriceToleranceMaxMessageV2_(warning, simaRequestId) };
  const key = 'ORDER_PRICE_WARNING|' + String(warning.wbOrderId || '');
  try {
    const result = healthSendReportToMax_(report, 'ORDER_PRICE_WARNING', key);
    logInfo_('ORDER_PRICE_TOLERANCE_MAX_WARNING_RESULT_V2', orderPriceWarningLogPayloadV2_(warning, result));
    return result;
  } catch (error) {
    logError_('ORDER_PRICE_TOLERANCE_MAX_WARNING_FAILED_V2', error, orderPriceWarningLogPayloadV2_(warning, {}));
    return { pass: false, sent: false, reason: 'ORDER_PRICE_WARNING_SEND_FAILED', error: String(error && error.message || error) };
  }
}

/**
 * @param {Object} warning
 * @param {Object} result
 * @returns {Object}
 */
function orderPriceWarningLogPayloadV2_(warning, result) {
  return {
    wbOrderId: String(warning && warning.wbOrderId || ''),
    simaSid: String(warning && warning.simaSid || ''),
    deviationPercent: Number(warning && warning.deviationPercent || 0),
    sent: result && result.sent === true,
    pass: result && result.pass === true,
    reason: String(result && result.reason || '')
  };
}
