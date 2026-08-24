/**
 * Изолированные fixture-тесты утреннего ТЗ. Внешние API и листы не меняются.
 */

/**
 * @returns {Object}
 */
function testMorningFulfillmentPolicyV1Fixture() {
  var policy = getMorningFulfillmentPolicyV1_();
  var checks = {
    cycleStartsAt0730: policy.requestIntakeCloseTime === '07:30',
    closeWindowSafe: policy.finalizeWindow === '07:30–07:45',
    mainSendAt1015: policy.fulfillmentStartTime === '10:15',
    internalDeadline1055: policy.fulfillmentHardDeadline === '10:55',
    contractDeadline1100: policy.fulfillmentContractDeadline === '11:00'
  };
  return { pass: Object.keys(checks).every(function(k) { return checks[k]; }), checks: checks };
}

/**
 * @returns {Object}
 */
function testMorningFulfillmentRowReadinessV1Fixture() {
  var base = {
    wbOrderId: 'WB-1', simaRequestId: 'REQ-1', wbSupplyId: 'SUP-1',
    commonOrderId: 'ORDER-1', article: '100', title: 'Товар', qty: 1
  };
  var checks = {
    structuralRowReady: isMorningFulfillmentRowReadyV1_(base) === true,
    missingCommonBlocked: isMorningFulfillmentRowReadyV1_(Object.assign({}, base, { commonOrderId: '' })) === false,
    missingSupplyBlocked: isMorningFulfillmentRowReadyV1_(Object.assign({}, base, { wbSupplyId: '' })) === false,
    opisNotRequired: isMorningFulfillmentRowReadyV1_(Object.assign({}, base, { orderFileStable: false })) === true
  };
  return { pass: Object.keys(checks).every(function(k) { return checks[k]; }), checks: checks };
}

/**
 * @returns {Object}
 */
function testMorningFulfillmentManifestV1Fixture() {
  var rows = [
    { commonOrderId: 'ORDER-1', wbSupplyId: 'SUP-1', wbOrderId: 'WB-2', article: '200', qty: 1 },
    { commonOrderId: 'ORDER-1', wbSupplyId: 'SUP-1', wbOrderId: 'WB-1', article: '100', qty: 2 },
    { commonOrderId: 'ORDER-2', wbSupplyId: 'SUP-2', wbOrderId: 'WB-3', article: '300', qty: 1 }
  ];
  var first = buildMorningFulfillmentManifestV1_({ rows: rows, orderDateText: '28.07.2026' }, 'ORDER-1');
  var reordered = buildMorningFulfillmentManifestV1_({ rows: rows.slice().reverse(), orderDateText: '28.07.2026' }, 'ORDER-1');
  var checks = {
    onlyTargetOrderIncluded: first.items.length === 2 && first.items.every(function(x) { return x.commonOrderId === 'ORDER-1'; }),
    quantitiesPreserved: expectedMorningQtyBySidV1_(first)['100'] === 2 && expectedMorningQtyBySidV1_(first)['200'] === 1,
    hashDoesNotDependOnRowOrder: first.manifestHash === reordered.manifestHash
  };
  return { pass: Object.keys(checks).every(function(k) { return checks[k]; }), checks: checks };
}

/**
 * @returns {Object}
 */
function testMorningFulfillmentReconciliationV1Fixture() {
  var expected = { '100': 2, '200': 1 };
  var same = compareMorningAndActualQtyV1_(expected, { '100': 2, '200': 1 });
  var changed = compareMorningAndActualQtyV1_(expected, { '100': 1, '300': 1 });
  var completedPayload = {
    morningFulfillmentManifestV1: { manifestHash: 'PLAN-1' },
    morningFulfillmentReconciliationV1: { status: 'MATCHED', orderFileHash: 'FILE-1' }
  };
  var checks = {
    exactMatchHasNoDifferences: same.length === 0,
    missingItemDetected: changed.some(function(x) { return x.sid === '200' && x.delta === -1; }),
    partialQtyDetected: changed.some(function(x) { return x.sid === '100' && x.delta === -1; }),
    extraItemDetected: changed.some(function(x) { return x.sid === '300' && x.delta === 1; }),
    sameFileDoesNotRepeat: needsMorningReconciliationV1_(completedPayload, 'FILE-1') === false,
    changedFileIsRechecked: needsMorningReconciliationV1_(completedPayload, 'FILE-2') === true
  };
  return { pass: Object.keys(checks).every(function(k) { return checks[k]; }), checks: checks };
}

/**
 * @returns {Object}
 */
function runMorningFulfillmentPlanFixturesV1() {
  var results = [
    testMorningFulfillmentPolicyV1Fixture(),
    testMorningFulfillmentRowReadinessV1Fixture(),
    testMorningFulfillmentManifestV1Fixture(),
    testMorningFulfillmentReconciliationV1Fixture()
  ];
  return { pass: results.every(function(x) { return x.pass; }), results: results };
}
