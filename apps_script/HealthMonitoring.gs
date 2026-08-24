/**
 * Наблюдаемость WB_GAS: read-only снимок состояния и один ежедневный MAX-отчёт.
 * Отчёт отдельно отмечает заказы текущего дня, полученные до 07:30 MSK
 * и не обработанные Сима-Ленд к этой отсечке.
 * Модуль не создаёт заказы, закупки или поставки.
 */

const HEALTH_MONITORING = Object.freeze({
  TIMEZONE: 'Europe/Moscow',
  DAILY_HOUR: 8,
  DAILY_MINUTE: 0,
  ORDER_SLA_CUTOFF_HOUR: 7,
  ORDER_SLA_CUTOFF_MINUTE: 30,
  ORDER_SLA_SAMPLE_LIMIT: 5,
  HEARTBEAT_MAX_AGE_MS: 17 * 60 * 1000,
  STOCK_MAX_AGE_MS: 7 * 60 * 60 * 1000,
  ERROR_INCIDENT_WINDOW_MS: 10 * 60 * 1000,
  ERROR_CRITICAL_RECENCY_MS: 2 * 60 * 60 * 1000
});

const HEALTH_ORDER_PRICE_SNAPSHOT_PREFIX = 'WB_PRICE_GATE_V1:';

const HEALTH_PROPERTY = Object.freeze({
  LEGACY_CHAT_ID: 'MAX_HEALTH_CHAT_ID',
  SEND_ENABLED: 'MAX_HEALTH_SEND_ENABLED',
  GATEWAY_ENABLED: 'MAX_HEALTH_GATEWAY_ENABLED',
  LAST_DAILY_KEY: 'HEALTH_LAST_DAILY_REPORT_KEY',
  ALERT_SIGNATURE: 'HEALTH_ALERT_SIGNATURE',
  ALERT_SENT_AT: 'HEALTH_ALERT_SENT_AT',
  ALERT_ACTIVE: 'HEALTH_ALERT_ACTIVE'
});

const HEALTH_TRIGGER_HANDLERS = Object.freeze([
  'triggerHealthAlertWorker',
  'triggerDailyHealthReportWorkerV1'
]);

/** @returns {{enabled: boolean, gatewayEnabled: boolean, gateway: Object}} */
function getHealthMonitoringConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    enabled: String(props.getProperty(HEALTH_PROPERTY.SEND_ENABLED) || '').toLowerCase() === 'true',
    gatewayEnabled: String(props.getProperty(HEALTH_PROPERTY.GATEWAY_ENABLED) || '').toLowerCase() === 'true',
    gateway: getMaxHealthReportGatewayConfig_()
  };
}

/** @param {{enabled: boolean, gatewayEnabled: boolean, gateway: Object}} config @returns {string[]} */
function getHealthMonitoringConfigIssues_(config) {
  const issues = [];
  if (!config.enabled) issues.push('MAX_HEALTH_SEND_ENABLED не включён');
  if (!config.gatewayEnabled) issues.push('MAX_HEALTH_GATEWAY_ENABLED не включён');
  if (!config.gateway || !config.gateway.enabled) issues.push('MAX-шлюз отключён аварийным предохранителем');
  if (config.gateway && !config.gateway.ready) issues.push('MAX-шлюз не готов: ' + config.gateway.reason);
  return issues;
}

/** @returns {Object} */
function healthCheckAutomaticDeliveryConfig_() {
  const issues = getHealthMonitoringConfigIssues_(getHealthMonitoringConfig_());
  return issues.length ? { pass: true, sent: false, reason: 'HEALTH_MAX_NOT_CONFIGURED', issues: issues } : null;
}

/** @param {string} name @param {function():Object} action @returns {Object} */
function runHealthMonitoringExclusive_(name, action) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(0)) return { pass: true, skipped: true, reason: 'HEALTH_LOCK_BUSY', worker: name };
  try {
    return action();
  } catch (error) {
    logError_('HEALTH_MONITORING_FAILED', error, { worker: name });
    return { pass: false, worker: name, reason: 'HEALTH_MONITORING_FAILED', error: String(error && error.message || error) };
  } finally {
    lock.releaseLock();
  }
}

/** @param {SpreadsheetApp.Spreadsheet} spreadsheet @param {string} sheetName @returns {{found: boolean, headers: Array, rows: Array}} */
function healthReadTable_(spreadsheet, sheetName) {
  const sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 1) return { found: false, headers: [], rows: [] };
  const values = sheet.getRange(1, 1, sheet.getLastRow(), Math.max(1, sheet.getLastColumn())).getValues();
  return { found: true, headers: values[0] || [], rows: values.slice(1) };
}

/** @param {Array} headers @param {string} header @returns {number} */
function healthHeaderIndex_(headers, header) {
  return (headers || []).map(function(value) { return String(value || '').trim(); }).indexOf(header);
}

/** @param {*} value @returns {number|null} */
function healthToMs_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value) && value > 100000000000) return value;
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^\d{13}$/.test(text)) return Number(text);
  const russian = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (russian) return new Date(Number(russian[3]), Number(russian[2]) - 1, Number(russian[1]), Number(russian[4] || 0), Number(russian[5] || 0), Number(russian[6] || 0)).getTime();
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** @param {number|null} timestamp @param {number} nowMs @returns {number|null} */
function healthAgeMs_(timestamp, nowMs) {
  return timestamp === null || timestamp === undefined ? null : Math.max(0, nowMs - timestamp);
}

/** @param {Properties.Properties} props @param {number} nowMs @returns {Object} */
function healthReadHeartbeat_(props, nowMs) {
  const timestamp = healthToMs_(props.getProperty('LAST_RUN_MASTER_SCHEDULER'));
  return { lastRunMs: timestamp, ageMs: healthAgeMs_(timestamp, nowMs) };
}

/** @param {Array} row @param {number} index @returns {string} */
function healthCellText_(row, index) {
  return index >= 0 && row && row[index] !== undefined ? String(row[index] || '').trim() : '';
}

/** @param {number} nowMs @returns {{nowMs: number, dayStartMs: number, cutoffMs: number}} */
function healthOrderSlaWindow_(nowMs) {
  const day = Utilities.formatDate(new Date(nowMs), HEALTH_MONITORING.TIMEZONE, 'yyyy-MM-dd');
  const start = Date.parse(day + 'T00:00:00+03:00');
  const cutoff = Date.parse(day + 'T' + String(HEALTH_MONITORING.ORDER_SLA_CUTOFF_HOUR).padStart(2, '0') + ':' + String(HEALTH_MONITORING.ORDER_SLA_CUTOFF_MINUTE).padStart(2, '0') + ':00+03:00');
  return { nowMs: nowMs, dayStartMs: start, cutoffMs: cutoff };
}

/** @param {number|null} createdMs @param {Object} window @returns {boolean} */
function healthOrderReceivedBeforeSlaCutoff_(createdMs, window) {
  return createdMs !== null && window.nowMs >= window.cutoffMs && createdMs >= window.dayStartMs && createdMs < window.cutoffMs;
}

/** @param {string} technicalValue @returns {string} */
function healthOrderPriceGateReason_(technicalValue) {
  const source = String(technicalValue || '').trim();
  if (source.indexOf(HEALTH_ORDER_PRICE_SNAPSHOT_PREFIX) !== 0) return '';
  try {
    const snapshot = JSON.parse(source.slice(HEALTH_ORDER_PRICE_SNAPSHOT_PREFIX.length));
    return String(snapshot.decisionCode || snapshot.reason || '').trim();
  } catch (error) {
    return '';
  }
}

/** @param {Array} row @param {Object} indexes @param {string} requestId @param {number|null} sentMs @returns {string} */
function healthMissedOrderSlaReason_(row, indexes, requestId, sentMs) {
  const errorCode = healthCellText_(row, indexes.errorCode);
  if (errorCode) return errorCode;
  if (!requestId) return healthOrderPriceGateReason_(healthCellText_(row, indexes.technical)) || 'SIMA_REQUEST_NOT_CREATED';
  return sentMs === null ? 'SIMA_REQUEST_TIME_MISSING' : 'SIMA_REQUEST_AFTER_07_30';
}

/** @param {Array} row @param {Object} indexes @param {Object} window @returns {Object|null} */
function healthMissedOrderSlaDescriptor_(row, indexes, window) {
  const createdMs = healthToMs_(row[indexes.created]);
  const status = healthCellText_(row, indexes.status);
  const requestId = healthCellText_(row, indexes.requestId);
  const sentMs = healthToMs_(row[indexes.sentAt]);
  if (!healthOrderReceivedBeforeSlaCutoff_(createdMs, window) || healthIsFinalOrderStatus_(status) || healthIsDirectFulfillmentOrder_(status) || (requestId && sentMs !== null && sentMs <= window.cutoffMs)) return null;
  return { orderId: healthCellText_(row, indexes.orderId) || 'без ID', reason: healthMissedOrderSlaReason_(row, indexes, requestId, sentMs) };
}

/** @param {string} status @returns {boolean} */
function healthIsFinalOrderStatus_(status) {
  return /отмен|выкуп|отправлен/i.test(String(status || ''));
}

/** @param {string} status @returns {boolean} */
function healthIsDirectFulfillmentOrder_(status) {
  return /товар уже на фф|не требуется.*фулфилмент/i.test(String(status || ''));
}

/** @param {string} status @param {string} code @returns {boolean} */
function healthIsOrderError_(status, code) {
  return /ошиб/i.test(String(status || '')) || !!String(code || '').trim();
}

/** @param {Array} rows @param {Object} indexes @param {number} nowMs @returns {Object} */
function healthSummarizeOrders_(rows, indexes, nowMs, slaWindow) {
  const result = { total: 0, received24h: 0, pending: 0, errors: 0, missedSlaCount: 0, missedSlaSamples: [] };
  const window = slaWindow || healthOrderSlaWindow_(nowMs);
  rows.forEach(function(row) {
    const status = healthCellText_(row, indexes.status);
    const requestId = healthCellText_(row, indexes.requestId);
    const errorCode = healthCellText_(row, indexes.errorCode);
    const createdMs = healthToMs_(row[indexes.created]);
    const final = healthIsFinalOrderStatus_(status);
    const failed = healthIsOrderError_(status, errorCode);
    result.total++;
    if (createdMs && nowMs - createdMs <= 24 * 60 * 60 * 1000) result.received24h++;
    if (!final && failed) result.errors++;
    if (!requestId && !final && !failed) result.pending++;
    const missedSla = healthMissedOrderSlaDescriptor_(row, indexes, window);
    if (missedSla) {
      result.missedSlaCount++;
      if (result.missedSlaSamples.length < HEALTH_MONITORING.ORDER_SLA_SAMPLE_LIMIT) result.missedSlaSamples.push(missedSla);
    }
  });
  return result;
}

/** @param {SpreadsheetApp.Spreadsheet} spreadsheet @param {number} nowMs @returns {Object} */
function healthReadOrderMetrics_(spreadsheet, nowMs) {
  const table = healthReadTable_(spreadsheet, APP.SHEETS.ORDERS);
  if (!table.found) return { available: false, total: 0, received24h: 0, pending: 0, errors: 0, missedSlaCount: 0, missedSlaSamples: [] };
  const indexes = {
    created: healthHeaderIndex_(table.headers, 'Дата заказа'),
    status: healthHeaderIndex_(table.headers, 'Статус'),
    requestId: healthHeaderIndex_(table.headers, 'ID заявки Сима-Ленд'),
    sentAt: healthHeaderIndex_(table.headers, 'Дата отправки в Сима-Ленд'),
    errorCode: healthHeaderIndex_(table.headers, 'Код ошибки'),
    orderId: healthHeaderIndex_(table.headers, 'ID заказа маркетплейса'),
    technical: healthHeaderIndex_(table.headers, 'SKU тех.')
  };
  if (indexes.created < 0) indexes.created = healthHeaderIndex_(table.headers, 'Дата заказа на ВБ');
  if (indexes.orderId < 0) indexes.orderId = healthHeaderIndex_(table.headers, 'ID заказа ВБ');
  return Object.assign({ available: true }, healthSummarizeOrders_(table.rows, indexes, nowMs));
}

/** @param {Array} row @param {Object} indexes @param {number} nowMs @returns {boolean} */
function healthIsCurrentPurchase_(row, indexes, nowMs) {
  const status = healthCellText_(row, indexes.status);
  const requests = Number(healthCellText_(row, indexes.requests).replace(',', '.')) || 0;
  const createdMs = healthToMs_(row[indexes.created]);
  const endedMs = healthToMs_(row[indexes.endedAt]);
  const window = healthOrderSlaWindow_(nowMs);
  return /открыт|open/i.test(status) && requests > 0 &&
    createdMs !== null && createdMs <= nowMs &&
    endedMs !== null && endedMs >= window.dayStartMs;
}

/** @param {Array} rows @param {Object} indexes @param {number} nowMs @returns {Object} */
function healthSummarizePurchases_(rows, indexes, nowMs) {
  const result = {
    openCount: 0,
    requestsCount: 0,
    commonOrderCount: 0,
    staleOpenCount: 0,
    staleRequestsCount: 0
  };
  rows.forEach(function(row) {
    const status = healthCellText_(row, indexes.status);
    const requests = Number(healthCellText_(row, indexes.requests).replace(',', '.')) || 0;
    const commonOrder = healthCellText_(row, indexes.commonOrder);
    if (healthIsCurrentPurchase_(row, indexes, nowMs)) {
      result.openCount++;
      result.requestsCount += requests;
      if (commonOrder) result.commonOrderCount++;
    } else if (/открыт|open/i.test(status)) {
      result.staleOpenCount++;
      result.staleRequestsCount += requests;
    }
  });
  return result;
}

/** @param {SpreadsheetApp.Spreadsheet} spreadsheet @param {number} nowMs @returns {Object} */
function healthReadPurchaseMetrics_(spreadsheet, nowMs) {
  const table = healthReadTable_(spreadsheet, APP.SHEETS.SIMA_PURCHASES);
  if (!table.found) return { available: false, openCount: 0, requestsCount: 0, commonOrderCount: 0, staleOpenCount: 0, staleRequestsCount: 0 };
  const indexes = {
    status: healthHeaderIndex_(table.headers, 'Статус закупки'),
    requests: healthHeaderIndex_(table.headers, 'Количество заявок'),
    commonOrder: healthHeaderIndex_(table.headers, 'ID заказа Сима'),
    created: healthHeaderIndex_(table.headers, 'Дата создания'),
    endedAt: healthHeaderIndex_(table.headers, 'Дата окончания')
  };
  return Object.assign({ available: true }, healthSummarizePurchases_(table.rows, indexes, nowMs));
}

/** @param {Properties.Properties} props @param {number} nowMs @returns {Object} */
function healthReadStockMetrics_(props, nowMs) {
  const timestamp = healthToMs_(props.getProperty('WB_STOCK_PATCH262_LAST_DONE_AT'));
  return { lastSyncMs: timestamp, ageMs: healthAgeMs_(timestamp, nowMs) };
}

/** @param {Array} row @returns {string} */
function healthErrorIncidentKey_(row) {
  const text = (row || []).slice(1).map(function(value) {
    return String(value || '').toLowerCase();
  }).join(' ');
  if (/(^|\D)429(\D|$)/.test(text) && /fbs.*stock|stock.*fbs|api\/v3\/stocks/i.test(text)) {
    return 'WB_FBS_STOCKS_429';
  }
  return healthCellText_(row, 1) + '|' + healthCellText_(row, 2).slice(0, 120);
}

/** @param {Array} rows @param {number} nowMs @returns {Object[]} */
function healthGroupErrorIncidents_(rows, nowMs) {
  const startMs = nowMs - 24 * 60 * 60 * 1000;
  const records = (rows || []).map(function(row) {
    return { row: row, timestamp: healthToMs_(row[0]), key: healthErrorIncidentKey_(row) };
  }).filter(function(record) {
    return record.timestamp !== null && record.timestamp >= startMs && record.timestamp <= nowMs;
  }).sort(function(left, right) { return left.timestamp - right.timestamp; });
  const incidents = [];
  const lastByKey = {};
  records.forEach(function(record) {
    const previous = lastByKey[record.key];
    const windowMs = record.key === 'WB_FBS_STOCKS_429'
      ? 24 * 60 * 60 * 1000
      : HEALTH_MONITORING.ERROR_INCIDENT_WINDOW_MS;
    if (previous && previous.key === record.key &&
        record.timestamp - previous.latestMs <= windowMs) {
      previous.latestMs = record.timestamp;
      previous.recordsCount++;
      return;
    }
    const incident = { key: record.key, firstMs: record.timestamp, latestMs: record.timestamp, recordsCount: 1 };
    incidents.push(incident);
    lastByKey[record.key] = incident;
  });
  return incidents;
}

/** @param {Array} rows @param {number} nowMs @returns {Object} */
function healthSummarizeErrors_(rows, nowMs) {
  let latestMs = null;
  rows.forEach(function(row) {
    const timestamp = healthToMs_(row[0]);
    if (timestamp && (!latestMs || timestamp > latestMs)) latestMs = timestamp;
  });
  const incidents = healthGroupErrorIncidents_(rows, nowMs);
  const recentStartMs = nowMs - HEALTH_MONITORING.ERROR_CRITICAL_RECENCY_MS;
  return {
    count24h: incidents.length,
    rawCount24h: incidents.reduce(function(total, incident) { return total + incident.recordsCount; }, 0),
    recentIncidentCount: incidents.filter(function(incident) { return incident.latestMs >= recentStartMs; }).length,
    latestMs: latestMs,
    incidents: incidents
  };
}

/** @param {SpreadsheetApp.Spreadsheet} spreadsheet @param {number} nowMs @returns {Object} */
function healthReadErrorMetrics_(spreadsheet, nowMs) {
  const table = healthReadTable_(spreadsheet, APP.SHEETS.ERRORS);
  return table.found ? healthSummarizeErrors_(table.rows, nowMs) : { count24h: 0, rawCount24h: 0, recentIncidentCount: 0, latestMs: null, incidents: [] };
}

/** @param {Date=} now @returns {Object} */
function collectHealthSnapshot_(now) {
  const date = now instanceof Date ? now : new Date();
  const nowMs = date.getTime();
  const props = PropertiesService.getScriptProperties();
  const config = getHealthMonitoringConfig_();
  const spreadsheet = getSpreadsheet_();
  return {
    capturedAt: date.toISOString(),
    runEnabled: String(props.getProperty('RUN_ENABLED') || '').toLowerCase() === 'true',
    heartbeat: healthReadHeartbeat_(props, nowMs),
    orders: healthReadOrderMetrics_(spreadsheet, nowMs),
    purchases: healthReadPurchaseMetrics_(spreadsheet, nowMs),
    stocks: healthReadStockMetrics_(props, nowMs),
    errors: healthReadErrorMetrics_(spreadsheet, nowMs),
    operationMode: getWbOperationalModeSnapshot_(),
    configIssues: getHealthMonitoringConfigIssues_(config)
  };
}

/** @param {'WARNING'|'CRITICAL'} severity @param {string} code @param {string} text @returns {Object} */
function healthFinding_(severity, code, text) {
  return { severity: severity, code: code, text: text };
}

/** @param {Object} snapshot @returns {Object[]} */
function healthEvaluateHeartbeat_(snapshot) {
  const age = snapshot.heartbeat.ageMs;
  if (age === null) return [healthFinding_('CRITICAL', 'MASTER_HEARTBEAT_MISSING', 'Нет отметки запуска основного планировщика')];
  if (age > HEALTH_MONITORING.HEARTBEAT_MAX_AGE_MS) return [healthFinding_('CRITICAL', 'MASTER_HEARTBEAT_STALE', 'Основной планировщик не подтверждал работу более 17 минут')];
  return [];
}

/** @param {Object} snapshot @returns {Object[]} */
function healthEvaluateStocks_(snapshot) {
  const age = snapshot.stocks.ageMs;
  if (age === null) return [healthFinding_('CRITICAL', 'STOCK_SYNC_MISSING', 'Нет успешного обновления остатков WB')];
  if (age > HEALTH_MONITORING.STOCK_MAX_AGE_MS) return [healthFinding_('CRITICAL', 'STOCK_SYNC_STALE', 'Остатки WB не обновлялись более 7 часов')];
  return [];
}

/** @param {Object[]} samples @returns {string} */
function healthFormatMissedOrderSlaSamples_(samples) {
  return (samples || []).map(function(sample) { return sample.orderId + ' (' + sample.reason + ')'; }).join(', ');
}

/** @param {Object} snapshot @returns {Object[]} */
function healthEvaluateOperationalFindings_(snapshot) {
  const findings = [];
  if (!snapshot.runEnabled) findings.push(healthFinding_('CRITICAL', 'RUN_DISABLED', 'Автоматизация отключена свойством RUN_ENABLED'));
  if (snapshot.orders.errors > 0) findings.push(healthFinding_('WARNING', 'ORDER_ERRORS', 'Заказов с ошибкой: ' + snapshot.orders.errors));
  const missedSlaCount = Number(snapshot.orders.missedSlaCount || 0);
  if (missedSlaCount > 0) findings.push(healthFinding_('CRITICAL', 'ORDERS_MISSED_SIMA_CUTOFF', 'Не обработано к 07:30 MSK: ' + missedSlaCount + '. ' + healthFormatMissedOrderSlaSamples_(snapshot.orders.missedSlaSamples)));
  const errorIncidents = Number(snapshot.errors.count24h || 0);
  const recentErrorIncidents = Number(snapshot.errors.recentIncidentCount || 0);
  if (recentErrorIncidents >= 3) findings.push(healthFinding_('CRITICAL', 'REPEATED_ERROR_INCIDENTS', 'Повторяющихся инцидентов за последние 2 часа: ' + recentErrorIncidents));
  else if (errorIncidents > 0) findings.push(healthFinding_('WARNING', 'ERROR_INCIDENTS_24H', 'Инцидентов в ERRORS за 24 часа: ' + errorIncidents));
  return findings;
}

/** @param {Object} snapshot @returns {Object[]} */
function evaluateHealthSnapshot_(snapshot) {
  return healthEvaluateHeartbeat_(snapshot)
    .concat(healthEvaluateStocks_(snapshot))
    .concat(healthEvaluateOperationalFindings_(snapshot));
}

/** @param {Object[]} findings @returns {'GREEN'|'YELLOW'|'RED'} */
function healthStatusFromFindings_(findings) {
  if ((findings || []).some(function(finding) { return finding.severity === 'CRITICAL'; })) return 'RED';
  return (findings || []).length ? 'YELLOW' : 'GREEN';
}

/** @param {'GREEN'|'YELLOW'|'RED'} status @returns {string} */
function healthStatusEmoji_(status) {
  return status === 'RED' ? '🔴' : (status === 'YELLOW' ? '🟡' : '🟢');
}

/** @param {number|null} ageMs @returns {string} */
function healthFormatAge_(ageMs) {
  if (ageMs === null || ageMs === undefined) return 'нет данных';
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 60) return minutes + ' мин';
  const hours = Math.floor(minutes / 60);
  return hours + ' ч ' + (minutes % 60) + ' мин';
}

/** @param {Object[]} findings @returns {string[]} */
function healthFindingLines_(findings) {
  return (findings || []).slice(0, 5).map(function(finding) { return '• ' + finding.text; });
}

/** @param {Object} snapshot @returns {string} */
function healthFormatOperationMode_(snapshot) {
  const operationMode = snapshot.operationMode || {};
  return operationMode.title || 'Полный боевой режим';
}

/** @param {Object} purchases @returns {string} */
function healthFormatPurchaseMetrics_(purchases) {
  const stale = Number(purchases.staleOpenCount || 0);
  const staleSuffix = stale > 0 ? ', старых записей не считаем ' + stale : '';
  return 'Сима: актуальных закупок ' + Number(purchases.openCount || 0) +
    ', заявок ' + Number(purchases.requestsCount || 0) + staleSuffix;
}

/** @param {Object} snapshot @param {Object[]} findings @param {string=} prefix @returns {string} */
function buildHealthReportMessage_(snapshot, findings, prefix) {
  const status = healthStatusFromFindings_(findings);
  const date = Utilities.formatDate(new Date(snapshot.capturedAt), HEALTH_MONITORING.TIMEZONE, 'dd.MM.yyyy HH:mm');
  const rawErrors = snapshot.errors.rawCount24h === undefined
    ? Number(snapshot.errors.count24h || 0)
    : Number(snapshot.errors.rawCount24h || 0);
  const lines = [prefix || 'WB_GAS — ежедневный контроль', healthStatusEmoji_(status) + ' Статус: ' + ({ GREEN: 'норма', YELLOW: 'есть предупреждения', RED: 'требуется внимание' }[status]), 'Время: ' + date, 'Режим: ' + healthFormatOperationMode_(snapshot), 'Планировщик: ' + healthFormatAge_(snapshot.heartbeat.ageMs) + ' назад', 'WB: за 24 ч ' + snapshot.orders.received24h + ', ожидают ' + snapshot.orders.pending + ', с ошибкой ' + snapshot.orders.errors, 'SLA до 07:30 MSK: не обработано ' + Number(snapshot.orders.missedSlaCount || 0), healthFormatPurchaseMetrics_(snapshot.purchases), 'Остатки WB: ' + healthFormatAge_(snapshot.stocks.ageMs) + ' назад', 'Инциденты за 24 ч: ' + Number(snapshot.errors.count24h || 0) + ' (записей ERRORS: ' + rawErrors + ')'];
  const issues = healthFindingLines_(findings);
  if (issues.length) lines.push('Проблемы:', issues.join('\n'));
  else lines.push('Действий от вас не требуется.');
  return lines.join('\n');
}

/** @param {Object} snapshot @param {Object[]} findings @returns {Object} */
function buildHealthReport_(snapshot, findings) {
  const status = healthStatusFromFindings_(findings);
  return { status: status, findings: findings, message: buildHealthReportMessage_(snapshot, findings), snapshot: snapshot };
}

/** @param {string} kind @param {string} key @returns {string} */
function healthGatewayDedupKey_(kind, key) {
  const raw = ['WB_GAS_HEALTH', String(kind || '').toUpperCase(), String(key || '')].join('|');
  return 'health-' + String(kind || 'report').toLowerCase() + '-' + sha256HexUtf8_(raw);
}

/** @returns {Object} */
function testHealthGatewayDedupKeyFixture() {
  const first = healthGatewayDedupKey_('DAILY', 'HEALTH_DAILY|2026-07-28');
  const second = healthGatewayDedupKey_('DAILY', 'HEALTH_DAILY|2026-07-28');
  const checks = {
    deterministic: first === second,
    serverSafe: /^health-daily-[a-f0-9]{64}$/.test(first),
    noRawSeparators: first.indexOf('|') < 0
  };
  return { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
}

/** @param {Object} report @param {string} kind @param {string} key @returns {Object} */
function healthSendReportToMax_(report, kind, key) {
  const config = getHealthMonitoringConfig_();
  const issues = getHealthMonitoringConfigIssues_(config);
  if (issues.length) return { pass: false, sent: false, reason: 'HEALTH_MAX_NOT_CONFIGURED', issues: issues };
  const response = sendHealthReportViaGateway_(config.gateway, report.message, healthGatewayDedupKey_(kind, key));
  const payload = { kind: kind, key: key, status: report.status, transport: response.transport, httpCode: response.messageHttpCode, sent: response.ok === true };
  if (response.ok === true) logInfo_('MAX_HEALTH_REPORT_SENT', payload);
  else logError_('MAX_HEALTH_REPORT_FAILED', new Error('MAX_HTTP_' + response.httpCode), payload);
  return Object.assign({ pass: response.ok === true, sent: response.ok === true }, payload);
}

/** @param {string} key @param {Object} report @param {Object} result @returns {void} */
function healthRecordDailySuccess_(key, report, result) {
  if (!result.sent) return;
  PropertiesService.getScriptProperties().setProperty(HEALTH_PROPERTY.LAST_DAILY_KEY, key);
  appendMaxSendLog_({ created_at: new Date().toISOString(), send_hash: key, max_chat_id: 'HEALTH', payload: JSON.stringify({ channel: 'MAX_HEALTH', status: report.status, httpCode: result.httpCode }) });
}

/** @param {Date} now @returns {string} */
function healthDailyKey_(now) {
  return 'HEALTH_DAILY|' + Utilities.formatDate(now, HEALTH_MONITORING.TIMEZONE, 'yyyy-MM-dd');
}

/** @returns {Object} */
function triggerDailyHealthReportWorkerV1() {
  return runHealthMonitoringExclusive_('daily_report', function() {
    const configState = healthCheckAutomaticDeliveryConfig_();
    if (configState) return configState;
    const now = new Date();
    const key = healthDailyKey_(now);
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(HEALTH_PROPERTY.LAST_DAILY_KEY) === key) return { pass: true, sent: false, reason: 'HEALTH_DAILY_ALREADY_SENT' };
    const snapshot = collectHealthSnapshot_(now);
    const report = buildHealthReport_(snapshot, evaluateHealthSnapshot_(snapshot));
    const result = healthSendReportToMax_(report, 'DAILY', key);
    healthRecordDailySuccess_(key, report, result);
    return result;
  });
}

/** @returns {Object} */
function previewHealthMonitoringReportDryRun() {
  const snapshot = collectHealthSnapshot_(new Date());
  const report = buildHealthReport_(snapshot, evaluateHealthSnapshot_(snapshot));
  const payload = { pass: true, dryRun: true, wouldSendMax: false, status: report.status, findings: report.findings, message: report.message };
  logInfo_('HEALTH_REPORT_DRY_RUN', payload);
  return payload;
}

/** @returns {void} */
function healthClearLegacyAlertState_() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(HEALTH_PROPERTY.ALERT_SIGNATURE);
  props.deleteProperty(HEALTH_PROPERTY.ALERT_SENT_AT);
  props.deleteProperty(HEALTH_PROPERTY.ALERT_ACTIVE);
}

/**
 * Обработчик оставлен только для безопасного удаления ранее созданного
 * 15-минутного триггера. Сообщения в MAX он не отправляет.
 * @returns {Object}
 */
function triggerHealthAlertWorker() {
  const removed = healthRemoveTriggersByHandler_('triggerHealthAlertWorker');
  healthClearLegacyAlertState_();
  const result = { pass: true, sent: false, disabled: true, removedTriggers: removed, reason: 'DAILY_ONLY_MONITORING' };
  logInfo_('HEALTH_ALERT_TRIGGER_RETIRED', result);
  return result;
}

/** @returns {Object} */
function sendHealthMonitoringTestReportManual() {
  return runHealthMonitoringExclusive_('manual_test', function() {
    const snapshot = collectHealthSnapshot_(new Date());
    const report = buildHealthReport_(snapshot, evaluateHealthSnapshot_(snapshot));
    report.message = buildHealthReportMessage_(snapshot, report.findings, 'WB_GAS — тестовый отчёт');
    return healthSendReportToMax_(report, 'TEST', 'HEALTH_TEST|' + new Date().toISOString());
  });
}

/** @param {string} handler @returns {number} */
function healthRemoveTriggersByHandler_(handler) {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === handler) {
      ScriptApp.deleteTrigger(trigger);
      removed++;
    }
  });
  return removed;
}

/** @returns {Object} */
function installHealthMonitoringTriggersManual() {
  const config = getHealthMonitoringConfig_();
  const issues = getHealthMonitoringConfigIssues_(config);
  if (issues.length) return { pass: false, installed: false, reason: 'HEALTH_MAX_NOT_CONFIGURED', issues: issues };
  const removed = HEALTH_TRIGGER_HANDLERS.reduce(function(total, handler) { return total + healthRemoveTriggersByHandler_(handler); }, 0);
  healthClearLegacyAlertState_();
  ScriptApp.newTrigger('triggerDailyHealthReportWorkerV1').timeBased().atHour(HEALTH_MONITORING.DAILY_HOUR).nearMinute(HEALTH_MONITORING.DAILY_MINUTE).everyDays(1).inTimezone(HEALTH_MONITORING.TIMEZONE).create();
  const result = { pass: true, installed: true, removedOldTriggers: removed, alertsEnabled: false, dailyReportsPerDay: 1, dailyAtMsk: 'около 08:00' };
  logInfo_('HEALTH_MONITORING_TRIGGERS_INSTALLED', result);
  return result;
}

/**
 * Enables server-only MAX monitoring without relying on a spreadsheet UI.
 * It creates only health-monitoring triggers and sends one explicit test.
 * @returns {Object}
 */
function enableHealthMonitoringServerGatewayOneShotManual() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty(HEALTH_PROPERTY.SEND_ENABLED, 'true');
  props.setProperty(HEALTH_PROPERTY.GATEWAY_ENABLED, 'true');
  props.deleteProperty(HEALTH_PROPERTY.LEGACY_CHAT_ID);
  const install = installHealthMonitoringTriggersManual();
  if (!install.pass) return { pass: false, enabled: false, install: install };
  const snapshot = collectHealthSnapshot_(new Date());
  const report = buildHealthReport_(snapshot, evaluateHealthSnapshot_(snapshot));
  report.message = buildHealthReportMessage_(snapshot, report.findings, 'WB_GAS — тестовый отчёт');
  const test = healthSendReportToMax_(report, 'TEST', 'HEALTH_ENABLE_TEST|' + new Date().toISOString());
  return { pass: test.pass === true, enabled: true, install: install, test: test };
}

/** @returns {Object} */
function removeHealthMonitoringTriggersManual() {
  const removed = HEALTH_TRIGGER_HANDLERS.reduce(function(total, handler) { return total + healthRemoveTriggersByHandler_(handler); }, 0);
  const result = { pass: true, removed: removed };
  logInfo_('HEALTH_MONITORING_TRIGGERS_REMOVED', result);
  return result;
}

/** @returns {Object} */
function configureHealthMonitoringMaxManual() {
  const ui = SpreadsheetApp.getUi();
  const confirm = ui.alert('Подтверждение', 'Включить отправку отчётов через защищённый серверный шлюз? Чат задаётся только на сервере свойством MAX_HEALTH_CHAT_ID.', ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return { pass: true, configured: false, reason: 'NOT_CONFIRMED' };
  const props = PropertiesService.getScriptProperties();
  props.setProperty(HEALTH_PROPERTY.SEND_ENABLED, 'true');
  props.setProperty(HEALTH_PROPERTY.GATEWAY_ENABLED, 'true');
  props.deleteProperty(HEALTH_PROPERTY.LEGACY_CHAT_ID);
  const result = { pass: true, configured: true, gatewayOnly: true, gatewayEnabled: true, legacyChatIdRemoved: true, sendEnabled: true };
  logInfo_('HEALTH_MAX_CONFIGURED_MANUALLY', result);
  return result;
}

/** @returns {Object} */
function testHealthMonitoringEvaluationFixture() {
  const green = evaluateHealthSnapshot_({ runEnabled: true, heartbeat: { ageMs: 1000 }, stocks: { ageMs: 1000 }, orders: { errors: 0 }, errors: { count24h: 0 } });
  const red = evaluateHealthSnapshot_({ runEnabled: true, heartbeat: { ageMs: 20 * 60 * 1000 }, stocks: { ageMs: 8 * 60 * 60 * 1000 }, orders: { errors: 0 }, errors: { count24h: 0 } });
  const checks = { green: healthStatusFromFindings_(green) === 'GREEN', red: healthStatusFromFindings_(red) === 'RED', staleHeartbeat: red.some(function(finding) { return finding.code === 'MASTER_HEARTBEAT_STALE'; }) };
  const payload = { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
  logInfo_('TEST_HEALTH_MONITORING_EVALUATION_FIXTURE', payload);
  return payload;
}

/** @returns {Object} */
function testHealthOrderSlaCutoffFixture() {
  const window = { nowMs: Date.parse('2026-07-29T08:00:00+03:00'), dayStartMs: Date.parse('2026-07-29T00:00:00+03:00'), cutoffMs: Date.parse('2026-07-29T07:30:00+03:00') };
  const configuredWindow = healthOrderSlaWindow_(window.nowMs);
  const indexes = { created: 0, status: 1, requestId: 2, sentAt: 3, errorCode: 4, orderId: 5, technical: 6 };
  const rows = [
    ['2026-07-29T00:22:57+03:00', 'Новый', '', '', '', '5395903612', 'WB_PRICE_GATE_V1:{"reason":"WB_ORDER_PRICE_BELOW_MIN_PRICE"}'],
    ['2026-07-29T07:00:00+03:00', 'Новый', '1001', '2026-07-29T07:20:00+03:00', '', '5395903613', ''],
    ['2026-07-29T07:01:00+03:00', 'Новый', '1002', '2026-07-29T07:31:00+03:00', '', '5395903614', ''],
    ['2026-07-29T07:30:00+03:00', 'Новый', '', '', '', '5395903615', ''],
    ['2026-07-29T07:10:00+03:00', 'Товар уже на ФФ — срочное ТЗ', '', '', '', '5395903616', '']
  ];
  const orders = healthSummarizeOrders_(rows, indexes, window.nowMs, window);
  const findings = healthEvaluateOperationalFindings_({ runEnabled: true, orders: orders, errors: { count24h: 0 } });
  const message = buildHealthReportMessage_({ capturedAt: '2026-07-29T05:00:00.000Z', heartbeat: { ageMs: 1000 }, orders: orders, purchases: { openCount: 0, requestsCount: 0 }, stocks: { ageMs: 1000 }, errors: { count24h: 0 } }, findings);
  const checks = {
    configuredCutoff: configuredWindow.cutoffMs === window.cutoffMs,
    missedBeforeCutoff: orders.missedSlaCount === 2,
    priceReason: orders.missedSlaSamples[0].reason === 'WB_ORDER_PRICE_BELOW_MIN_PRICE',
    requestAfterCutoff: orders.missedSlaSamples[1].reason === 'SIMA_REQUEST_AFTER_07_30',
    cutoffBoundaryExcluded: orders.missedSlaSamples.every(function(sample) { return sample.orderId !== '5395903615'; }),
    directFulfillmentExcluded: orders.missedSlaSamples.every(function(sample) { return sample.orderId !== '5395903616'; }),
    reportCritical: findings.some(function(finding) { return finding.code === 'ORDERS_MISSED_SIMA_CUTOFF' && finding.severity === 'CRITICAL'; }),
    reportHasOrder: message.indexOf('5395903612') >= 0
  };
  const payload = { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
  logInfo_('TEST_HEALTH_ORDER_SLA_CUTOFF_FIXTURE', payload);
  return payload;
}

/** @returns {Object} */
function testHealthMonitoringMessageFixture() {
  const snapshot = { capturedAt: '2026-07-27T05:10:00.000Z', heartbeat: { ageMs: 300000 }, orders: { received24h: 2, pending: 0, errors: 0, missedSlaCount: 0 }, purchases: { openCount: 1, requestsCount: 2 }, stocks: { ageMs: 3600000 }, errors: { count24h: 0 } };
  const message = buildHealthReportMessage_(snapshot, []);
  const checks = { noToken: message.indexOf('TOKEN') < 0, hasGreen: message.indexOf('🟢') >= 0, hasOrders: message.indexOf('WB:') >= 0, hasSla: message.indexOf('SLA до 07:30 MSK') >= 0 };
  const payload = { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
  logInfo_('TEST_HEALTH_MONITORING_MESSAGE_FIXTURE', payload);
  return payload;
}

/** @returns {Object} */
function testHealthPurchaseAndErrorIncidentFixture() {
  const nowMs = Date.parse('2026-08-05T08:03:00+03:00');
  const purchaseIndexes = { status: 0, requests: 1, commonOrder: 2, created: 3, endedAt: 4 };
  const purchases = healthSummarizePurchases_([
    ['Открыта', '1', '', '2026-07-12', '2026-07-13'],
    ['Открыта', '0', '', '2026-07-26', '2026-07-27'],
    ['Открыта', '2', '', '2026-08-05', '2026-08-05']
  ], purchaseIndexes, nowMs);
  const errors = healthSummarizeErrors_([
    ['2026-08-05T06:10:00+03:00', 'WB_FBS_STOCKS_FAILED', 'HTTP 429'],
    ['2026-08-05T06:10:30+03:00', 'JOB_FAILED', 'WB FBS stocks HTTP 429'],
    ['2026-08-05T06:11:00+03:00', 'WORKER_FAILED', 'api/v3/stocks HTTP 429'],
    ['2026-08-05T06:30:00+03:00', 'WB_FBS_STOCKS_FAILED', 'HTTP 429']
  ], nowMs);
  const checks = {
    currentPurchasesOnly: purchases.openCount === 1 && purchases.requestsCount === 2,
    stalePurchasesExcluded: purchases.staleOpenCount === 2 && purchases.staleRequestsCount === 1,
    grouped429: errors.count24h === 1 && errors.rawCount24h === 4,
    recentIncidents: errors.recentIncidentCount === 1
  };
  return { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
}

/** @returns {Object} */
function testDailyOnlyHealthMonitoringScheduleFixture() {
  const installSource = String(installHealthMonitoringTriggersManual);
  const legacyAlertSource = String(triggerHealthAlertWorker);
  const checks = {
    dailyTimeMsk0800: HEALTH_MONITORING.TIMEZONE === 'Europe/Moscow' && HEALTH_MONITORING.DAILY_HOUR === 8 && HEALTH_MONITORING.DAILY_MINUTE === 0,
    dailyTriggerInstalled: installSource.indexOf("newTrigger('triggerDailyHealthReportWorkerV1')") >= 0,
    alertTriggerNotInstalled: installSource.indexOf("newTrigger('triggerHealthAlertWorker')") < 0,
    legacyAlertCannotSend: legacyAlertSource.indexOf('healthSendReportToMax_') < 0,
    legacyAlertSelfRetires: legacyAlertSource.indexOf('healthRemoveTriggersByHandler_') >= 0
  };
  const payload = { pass: Object.keys(checks).every(function(key) { return checks[key]; }), fixtureOnly: true, checks: checks };
  logInfo_('TEST_DAILY_ONLY_HEALTH_MONITORING_SCHEDULE_FIXTURE', payload);
  return payload;
}

function menuPreviewHealthMonitoringReport() { return runMenuAction_('Проверить состояние мониторинга', 'previewHealthMonitoringReportDryRun'); }
function menuConfigureHealthMonitoringMax() { return runMenuAction_('Включить серверный MAX-отчёт', 'configureHealthMonitoringMaxManual', { dangerous: true, expectedManualGate: 'Чат мониторинга задан на сервере' }); }
function menuSendHealthMonitoringTestReport() { return runMenuAction_('Отправить тестовый отчёт MAX', 'sendHealthMonitoringTestReportManual', { dangerous: true, expectedManualGate: 'MAX_HEALTH_SEND_ENABLED=true' }); }
function menuInstallHealthMonitoringTriggers() { return runMenuAction_('Включить ежедневный отчёт в 08:00', 'installHealthMonitoringTriggersManual', { dangerous: true, expectedManualGate: 'MAX_HEALTH_REPORT_ENABLED=true на сервере' }); }
function menuRemoveHealthMonitoringTriggers() { return runMenuAction_('Отключить мониторинг MAX', 'removeHealthMonitoringTriggersManual', { dangerous: true }); }
