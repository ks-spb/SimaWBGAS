/**
 * Read-only recovery baseline for WB_GAS. It never changes orders, purchases,
 * prices, stock, or Script Properties; the menu wrapper records an audit entry.
 */

const RECOVERY_BASELINE = Object.freeze({
  ERROR_WINDOW_MS: 24 * 60 * 60 * 1000,
  MAX_ERROR_GROUPS: 10
});

/** @returns {Object} */
function collectRecoveryBaselineDryRun() {
  const now = new Date();
  const spreadsheet = getSpreadsheet_();
  const health = collectHealthSnapshot_(now);
  const triggers = recoveryReadTriggerState_();
  const stocks = WB_STOCK_PATCH262.recoverySnapshot();
  const maxFulfillment = recoveryReadMaxFulfillmentGateway_();
  const errors = recoveryReadRecentErrors_(spreadsheet, now.getTime());
  const baseline = {
    pass: true, dryRun: true, readOnly: true,
    capturedAt: now.toISOString(),
    automation: { runEnabled: health.runEnabled === true, heartbeatAgeMs: health.heartbeat.ageMs },
    triggers: triggers, stocks: stocks, maxFulfillment: maxFulfillment, errors: errors
  };
  baseline.nextActions = recoveryNextActions_(baseline);
  baseline.menuSummary = recoveryBuildMenuSummary_(baseline);
  baseline.warning = 'No orders, purchases, prices, stock, triggers, or Script Properties were changed.';
  return baseline;
}

/** @returns {{total: number, masterCount: number, handlers: string[]}} */
function recoveryReadTriggerState_() {
  const handlers = ScriptApp.getProjectTriggers().map(function(trigger) {
    return String(trigger.getHandlerFunction() || '');
  }).filter(Boolean);
  return {
    total: handlers.length,
    masterCount: handlers.filter(function(handler) { return handler === 'masterScheduler'; }).length,
    handlers: handlers.sort()
  };
}

/** @returns {{enabled: boolean, ready: boolean, reason: string}} */
function recoveryReadMaxFulfillmentGateway_() {
  const config = getMaxFulfillmentGatewayConfig_();
  return {
    enabled: config.enabled === true,
    ready: config.ready === true,
    reason: String(config.reason || '')
  };
}

/** @param {SpreadsheetApp.Spreadsheet} spreadsheet @param {number} nowMs @returns {Object} */
function recoveryReadRecentErrors_(spreadsheet, nowMs) {
  const table = healthReadTable_(spreadsheet, APP.SHEETS.ERRORS);
  const groups = {};
  let count = 0;
  let latestAt = '';
  (table.rows || []).forEach(function(row) {
    const timestamp = healthToMs_(row[0]);
    if (!timestamp || nowMs - timestamp > RECOVERY_BASELINE.ERROR_WINDOW_MS) return;
    count++;
    const event = String(row[1] || 'UNSPECIFIED_ERROR').trim() || 'UNSPECIFIED_ERROR';
    groups[event] = recoveryAppendErrorGroup_(groups[event], event, timestamp, recoverySafeErrorMessage_(row[2]));
    if (!latestAt || timestamp > Date.parse(latestAt)) latestAt = new Date(timestamp).toISOString();
  });
  return { count24h: count, latestAt: latestAt, groups: recoverySortErrorGroups_(groups) };
}

/** @param {Object=} group @param {string} event @param {number} timestamp @param {string} message @returns {Object} */
function recoveryAppendErrorGroup_(group, event, timestamp, message) {
  const value = group || { event: event, count: 0, lastSeenAt: '', lastMessage: '' };
  value.count++;
  if (!value.lastSeenAt || timestamp > Date.parse(value.lastSeenAt)) {
    value.lastSeenAt = new Date(timestamp).toISOString();
    value.lastMessage = message;
  }
  return value;
}

/** @param {*} value @returns {string} */
function recoverySafeErrorMessage_(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return truncateStringSafe_(maskSecretsForMenuSummary_(text), 160);
}

/** @param {Object<string, Object>} groups @returns {Object[]} */
function recoverySortErrorGroups_(groups) {
  return Object.keys(groups).map(function(event) {
    return groups[event];
  }).sort(function(left, right) {
    return right.count - left.count || Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt);
  }).slice(0, RECOVERY_BASELINE.MAX_ERROR_GROUPS);
}

/** @param {Object} baseline @returns {string[]} */
function recoveryNextActions_(baseline) {
  const actions = [];
  if (!baseline.automation.runEnabled) actions.push('Проверить, почему RUN_ENABLED не включён.');
  if (!baseline.triggers.masterCount) actions.push('Проверить отсутствие masterScheduler перед отдельным согласованием на его установку.');
  if (!baseline.stocks.source.ready) actions.push('Разобрать блокировку обновления остатков: ' + (baseline.stocks.source.reason || 'UNKNOWN'));
  if (!baseline.maxFulfillment.ready) actions.push('Проверить аварийный переключатель MAX-шлюза: ' + (baseline.maxFulfillment.reason || 'UNKNOWN'));
  if (baseline.errors.count24h) actions.push('Разобрать повторяющиеся типы ошибок, не удаляя историю ERRORS.');
  return actions.length ? actions : ['Оснований для восстановления не найдено; повторно проверить снимок через 20 минут.'];
}

/** @param {Object} baseline @returns {string} */
function recoveryBuildMenuSummary_(baseline) {
  const stocks = baseline.stocks;
  const source = stocks.source || {};
  const lines = [
    'Автоматизация: ' + (baseline.automation.runEnabled ? 'включена' : 'выключена'),
    'masterScheduler: ' + baseline.triggers.masterCount + '; всего триггеров: ' + baseline.triggers.total,
    'Остатки: режим ' + stocks.mode + '; подтверждён: ' + stocks.modeConfirmed + '; очередь: ' + stocks.due + '; стадия: ' + (stocks.stateStage || 'нет') + '; worker: ' + stocks.workerTriggerCount + '; обновлена: ' + (stocks.stateUpdatedAt || 'нет') + '; аварийный: ' + stocks.emergencyActive,
    'Источники остатков: ' + (source.ready ? 'готовы' : 'заблокированы') + (source.reason ? ' (' + source.reason + ')' : ''),
    'Последнее обновление остатков: ' + (stocks.lastDoneAt || 'нет данных'),
    'Последняя защита APPLY: ' + recoveryStockFailureSummary_(stocks.lastApplyFailure),
    'MAX фулфилмент: ' + (baseline.maxFulfillment.ready ? 'серверный шлюз готов' : 'заблокирован') + (baseline.maxFulfillment.reason ? ' (' + baseline.maxFulfillment.reason + ')' : ''),
    'ERRORS за 24 ч: ' + baseline.errors.count24h + '; ' + recoveryErrorGroupsSummary_(baseline.errors.groups),
    'Следующий шаг: ' + baseline.nextActions[0]
  ];
  return lines.join('\n');
}

/** @param {Object[]} groups @returns {string} */
function recoveryErrorGroupsSummary_(groups) {
  const values = (groups || []).slice(0, 3).map(function(group) {
    return group.event + ' ×' + group.count + (group.lastMessage ? ': ' + group.lastMessage : '');
  });
  return values.length ? values.join(', ') : 'ошибок нет';
}

/** @param {Object|null} failure @returns {string} */
function recoveryStockFailureSummary_(failure) {
  if (!failure) return 'нет';
  const errors = (failure.errors || []).map(function(error) {
    return maskSecretsForMenuSummary_(String(error || '')).slice(0, 100);
  }).join(', ');
  return 'строка ' + failure.controlRow + '; изменений ' + failure.changedItems + '; подтверждено ' + failure.confirmedItems + '; mismatch ' + failure.mismatches + '; readback отсутствует ' + failure.missingReadback + (errors ? '; ' + errors : '');
}

/** @returns {Object} */
function menuCaptureRecoveryBaseline() {
  return runMenuAction_('Зафиксировать исходное состояние', 'collectRecoveryBaselineDryRun');
}
