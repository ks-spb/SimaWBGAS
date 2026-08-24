/**
 * Регрессионные проверки ценовой стратегии WB и текста предупреждения MAX.
 */

/**
 * @returns {Object}
 */
function testOrderPriceTolerancePolicyV2Fixture() {
  const cases = [
    { name: 'above_min', actual: 3285, min: 3214, ok: true, warning: false },
    { name: 'known_order', actual: 3013, min: 3214, ok: true, warning: true },
    { name: 'just_inside', actual: 50.01, min: 100, ok: true, warning: true },
    { name: 'exactly_50_percent', actual: 50, min: 100, ok: false, warning: false },
    { name: 'below_50_percent', actual: 49.99, min: 100, ok: false, warning: false },
    { name: 'missing_min', actual: 100, min: '', ok: true, warning: false },
    { name: 'missing_price', actual: '', min: 100, ok: false, warning: false }
  ];
  const results = cases.map(function(item) {
    const decision = evaluateOrderPriceTolerancePolicyV2_(item.actual, item.min);
    return {
      name: item.name,
      pass: decision.ok === item.ok && decision.warningRequired === item.warning,
      decision: decision
    };
  });
  return { pass: results.every(function(item) { return item.pass; }), results: results };
}

/**
 * @returns {Object}
 */
function testLegacyNegativeOrderPriceSnapshotV2Fixture() {
  const snapshot = {
    v: 1,
    pass: false,
    reason: 'WB_ORDER_PRICE_BELOW_MIN_PRICE',
    wbOrderId: '5395903612',
    nmId: '1112561681',
    simaSid: '5556459',
    orderPrice: 3013,
    minPrice: 3214,
    checkedAt: '2026-07-28T21:42:12.320Z'
  };
  const decision = evaluateStoredOrderPriceSnapshotV2_(snapshot);
  const warning = buildOrderPriceWarningDescriptorV2_(snapshot.wbOrderId, snapshot.nmId, snapshot.simaSid, decision);
  return {
    pass: decision.ok === true && decision.warningRequired === true &&
      Math.abs(decision.deviationPercent - 6.25388923459863) < 0.000001 &&
      warning && warning.required === true,
    decision: decision,
    warning: warning
  };
}

/**
 * @returns {Object}
 */
function testOrderPriceToleranceMaxMessageV2Fixture() {
  const warning = {
    required: true,
    wbOrderId: '5395903612',
    nmId: '1112561681',
    simaSid: '5556459',
    orderPrice: 3013,
    minPrice: 3214,
    shortfallRub: 201,
    deviationPercent: 6.25388923459863
  };
  const message = buildOrderPriceToleranceMaxMessageV2_(warning, 'SIMA-REQUEST-1');
  const checks = {
    orderId: message.indexOf('5395903612') >= 0,
    prices: message.indexOf('3013,00') >= 0 && message.indexOf('3214,00') >= 0,
    threshold: message.indexOf('меньше 50%') >= 0,
    requestId: message.indexOf('SIMA-REQUEST-1') >= 0
  };
  return { pass: Object.keys(checks).every(function(key) { return checks[key]; }), checks: checks, message: message };
}
