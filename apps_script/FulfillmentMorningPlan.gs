/**
 * Утреннее плановое ТЗ и вечерняя сверка с фактической описью Сима.
 *
 * Модуль не создаёт новые листы или Script Properties. Неизменяемый состав
 * сохраняется в существующем Payload строки «Закупки Сима».
 */

/**
 * Единая политика дневного цикла по московскому времени.
 * @returns {Object}
 */
function getMorningFulfillmentPolicyV1_() {
  return {
    version: 'SIMA_DAILY_CYCLE_0730_1100_V2',
    timezone: 'Europe/Moscow',
    orderCutoffTime: '08:00',
    requestIntakeCloseTime: '07:30',
    requestIntakeWindow: '07:30 предыдущего дня–07:29 текущего дня',
    finalizeWindow: '07:30–07:45',
    finalizeFrom: '07:30',
    finalizeTo: '07:45',
    fulfillmentStartTime: '10:15',
    fulfillmentFreezeTime: '10:50',
    fulfillmentHardDeadline: '10:55',
    fulfillmentContractDeadline: '11:00',
    fulfillmentSendWindow: '10:15–10:55'
  };
}

/** @returns {string} */
function getMorningFulfillmentRowStatusV1_() {
  return 'Плановое ТЗ готово — опись будет сверена вечером';
}

/**
 * Проверяет только структурные поля утренней строки, без order-file.
 * @param {Object} row
 * @returns {boolean}
 */
function isMorningFulfillmentRowReadyV1_(row) {
  row = row || {};
  var ids = Array.isArray(row.wbOrderIds) ? row.wbOrderIds : splitFulfillmentMultiIdCell_(row.wbOrderId);
  return ids.length > 0 &&
    !!String(row.simaRequestId || '').trim() &&
    !!String(row.wbSupplyId || '').trim() &&
    !!String(row.commonOrderId || '').trim() &&
    !!String(row.article || '').trim() &&
    !!String(row.title || '').trim() &&
    Number(row.qty || 0) > 0;
}

/**
 * @param {*} status
 * @returns {boolean}
 */
function isMorningFulfillmentRowStatusV1_(status) {
  return String(status || '').indexOf('Плановое ТЗ готово') === 0;
}

/**
 * Защищает утреннюю отправку от долгого вечернего polling.
 * @param {Date=} date
 * @returns {boolean}
 */
function isMorningFulfillmentPriorityWindowV1_(date) {
  var d = date instanceof Date ? date : new Date();
  var hhmm = Number(Utilities.formatDate(d, 'Europe/Moscow', 'HHmm'));
  return hhmm >= 1000 && hhmm < 1100;
}

/**
 * @param {Object} row
 * @returns {Object}
 */
function normalizeMorningManifestRowV1_(row) {
  row = row || {};
  var ids = Array.isArray(row.wbOrderIds) ? row.wbOrderIds : splitFulfillmentMultiIdCell_(row.wbOrderId);
  return {
    commonOrderId: String(row.commonOrderId || '').trim(),
    supplyId: String(row.wbSupplyId || '').trim(),
    wbOrderIds: unique_(ids.map(String).filter(Boolean)).sort(),
    sid: String(row.article || '').trim(),
    qty: Math.max(1, Math.floor(Number(row.qty || 1)))
  };
}

/**
 * Строит неизменяемый снимок состава, по которому создан XLSX.
 * @param {Object} plan
 * @param {string=} commonOrderId
 * @returns {Object}
 */
function buildMorningFulfillmentManifestV1_(plan, commonOrderId) {
  plan = plan || {};
  var target = String(commonOrderId || '').trim();
  var items = (plan.rows || []).map(normalizeMorningManifestRowV1_).filter(function(item) {
    return item.commonOrderId && item.supplyId && item.wbOrderIds.length > 0 &&
      item.sid && item.qty > 0 && (!target || item.commonOrderId === target);
  }).sort(function(a, b) {
    return JSON.stringify(a).localeCompare(JSON.stringify(b));
  });
  var stable = JSON.stringify({ version: 1, commonOrderId: target, items: items });
  return {
    version: 1,
    commonOrderId: target,
    cycleDate: String(plan.orderDateText || ''),
    createdAt: formatDateTimeMsk_(new Date()),
    manifestHash: sha256HexUtf8_('MORNING_FULFILLMENT_PLAN_V1|' + stable),
    items: items
  };
}

/**
 * @param {*} raw
 * @returns {Object}
 */
function parseMorningPurchasePayloadV1_(raw) {
  if (raw && typeof raw === 'object') return Object.assign({}, raw);
  try { return JSON.parse(String(raw || '{}')) || {}; }
  catch (e) { return {}; }
}

/**
 * @param {Object} payload
 * @param {string=} orderFileHash
 * @returns {boolean}
 */
function isMorningReconciliationCompleteV1_(payload, orderFileHash) {
  var rec = payload && payload.morningFulfillmentReconciliationV1;
  var terminal = !!(rec && (rec.status === 'MATCHED' || rec.status === 'MISMATCH'));
  var currentHash = String(orderFileHash || '').trim();
  if (!terminal || !currentHash) return terminal;
  return String(rec.orderFileHash || '').trim() === currentHash;
}

/**
 * После отправки ТЗ polling продолжается до сверки текущей версии order-file.
 * @param {Object} payload
 * @param {string=} orderFileHash
 * @returns {boolean}
 */
function needsMorningReconciliationV1_(payload, orderFileHash) {
  return !!(payload && payload.morningFulfillmentManifestV1) &&
    !isMorningReconciliationCompleteV1_(payload, orderFileHash);
}

/**
 * @param {string} purchaseId
 * @param {string=} commonOrderId
 * @returns {Object|null}
 */
function findMorningPurchaseRecordV1_(purchaseId, commonOrderId) {
  var pid = String(purchaseId || '').trim();
  var cid = String(commonOrderId || '').trim();
  var rows = loadSimaPurchases_() || [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] || {};
    var rowPid = String(row['ID закупки Сима'] || '').trim();
    var rowCid = String(row['ID заказа Сима'] || '').trim();
    if ((pid && rowPid === pid) || (!pid && cid && rowCid === cid)) return row;
  }
  return null;
}

/**
 * Сохраняет утренний манифест в существующем Payload.
 * @param {Object} plan
 * @returns {Object}
 */
function persistMorningFulfillmentManifestsV1_(plan) {
  var commonIds = unique_((plan && plan.commonOrderIds) || []).map(String).filter(Boolean);
  var results = commonIds.map(function(commonId) {
    var record = findMorningPurchaseRecordV1_('', commonId);
    if (!record) return { pass: false, commonOrderId: commonId, reason: 'PURCHASE_NOT_FOUND' };
    var purchaseId = String(record['ID закупки Сима'] || '').trim();
    var payload = parseMorningPurchasePayloadV1_(record['Payload']);
    var manifest = buildMorningFulfillmentManifestV1_(plan, commonId);
    payload.morningFulfillmentManifestV1 = manifest;
    delete payload.morningFulfillmentReconciliationV1;
    var write = updateSimaPurchaseRow_(purchaseId, {
      'Payload': JSON.stringify(payload),
      'Последняя проверка': formatDateTimeMsk_(new Date())
    });
    return { pass: !!(write && write.updated), commonOrderId: commonId, manifestHash: manifest.manifestHash };
  });
  return { pass: results.length > 0 && results.every(function(x) { return x.pass; }), results: results };
}

/**
 * @param {Object} manifest
 * @returns {Object<string, number>}
 */
function expectedMorningQtyBySidV1_(manifest) {
  var out = {};
  ((manifest && manifest.items) || []).forEach(function(item) {
    var sid = String(item && item.sid || '').trim();
    if (sid) out[sid] = Number(out[sid] || 0) + Number(item && item.qty || 0);
  });
  return out;
}

/**
 * @param {Object<string, number>} expected
 * @param {Object<string, number>} actual
 * @returns {Array<Object>}
 */
function compareMorningAndActualQtyV1_(expected, actual) {
  var sids = unique_(Object.keys(expected || {}).concat(Object.keys(actual || {}))).sort();
  return sids.map(function(sid) {
    var planned = Number(expected && expected[sid] || 0);
    var shipped = Number(actual && actual[sid] || 0);
    return { sid: sid, plannedQty: planned, shippedQty: shipped, delta: shipped - planned };
  }).filter(function(x) { return x.delta !== 0; });
}

/**
 * Сверяет сохранённый утренний состав с готовой фактической описью.
 * @param {string} purchaseId
 * @param {string} commonOrderId
 * @param {Object} orderFileState
 * @returns {Object}
 */
function reconcileMorningFulfillmentWithOpisV1_(purchaseId, commonOrderId, orderFileState) {
  var record = findMorningPurchaseRecordV1_(purchaseId, commonOrderId);
  var payload = parseMorningPurchasePayloadV1_(record && record['Payload']);
  var manifest = payload.morningFulfillmentManifestV1;
  if (!record || !manifest) return { pass: true, skipped: true, reason: 'NO_MORNING_MANIFEST' };
  if (isMorningReconciliationCompleteV1_(payload, orderFileState && orderFileState.hash)) {
    return { pass: true, skipped: true, reason: 'ALREADY_RECONCILED' };
  }
  var opis = getSimaOpisCompositionForPurchasePatch267U_(purchaseId, commonOrderId, orderFileState);
  if (!opis || opis.pass !== true) return { pass: false, pending: true, reason: opis && opis.reason || 'OPIS_NOT_READY' };
  var differences = compareMorningAndActualQtyV1_(
    expectedMorningQtyBySidV1_(manifest),
    opis.qtyBySid || {}
  );
  record = findMorningPurchaseRecordV1_(purchaseId, commonOrderId);
  payload = parseMorningPurchasePayloadV1_(record && record['Payload']);
  payload.morningFulfillmentReconciliationV1 = {
    version: 1,
    status: differences.length ? 'MISMATCH' : 'MATCHED',
    checkedAt: formatDateTimeMsk_(new Date()),
    manifestHash: String(manifest.manifestHash || ''),
    orderFileHash: String(orderFileState && orderFileState.hash || ''),
    differences: differences.slice(0, 200)
  };
  var write = updateSimaPurchaseRow_(purchaseId, { 'Payload': JSON.stringify(payload) });
  return { pass: !!(write && write.updated), status: payload.morningFulfillmentReconciliationV1.status, differences: differences };
}

/**
 * Адаптер Stage2: выполняет сверку и пишет компактный диагностический лог.
 * @param {Object} candidate
 * @param {Object} statePatch
 * @param {boolean} writeSheets
 * @returns {Object}
 */
function runMorningReconciliationForStageV1_(candidate, statePatch, writeSheets) {
  if (!writeSheets || statePatch['Файл Сима стабилен'] !== true) {
    return { pass: true, skipped: true, reason: 'ORDER_FILE_NOT_STABLE' };
  }
  try {
    var result = reconcileMorningFulfillmentWithOpisV1_(
      candidate.purchaseId,
      candidate.simaCommonOrderId,
      { stable: true, hash: String(statePatch['Hash файла Сима'] || '') }
    );
    logInfo_(result.status === 'MISMATCH'
      ? 'MORNING_FULFILLMENT_OPIS_MISMATCH_V1'
      : 'MORNING_FULFILLMENT_OPIS_RECONCILED_V1', {
      pass: result.pass === true,
      purchaseIdMasked: !!candidate.purchaseId,
      simaCommonOrderId: candidate.simaCommonOrderId,
      status: result.status || '',
      reason: result.reason || '',
      differencesCount: (result.differences || []).length,
      differencesPreview: (result.differences || []).slice(0, 20)
    });
    return result;
  } catch (e) {
    logError_('MORNING_FULFILLMENT_OPIS_RECONCILIATION_FAILED_V1', e, {
      purchaseIdMasked: !!candidate.purchaseId,
      simaCommonOrderId: candidate.simaCommonOrderId
    });
    return { pass: false, reason: 'MORNING_RECONCILIATION_EXCEPTION_V1', error: String(e && e.message ? e.message : e) };
  }
}
