/**
 * Guarded recovery for a stale WB stock APPLY cursor.
 * The menu action never reuses the stale stock plan: it queues a fresh rebuild.
 */

const STOCK_RECOVERY = Object.freeze({
  STALE_AFTER_MS: 24 * 60 * 60 * 1000
});

/** @param {Object} snapshot @param {number} nowMs @returns {Object} */
function evaluateStockStaleApplyRecovery_(snapshot, nowMs) {
  const value = snapshot || {};
  const updatedAtMs = Date.parse(String(value.stateUpdatedAt || ''));
  const ageMs = Number.isFinite(updatedAtMs) ? Math.max(0, nowMs - updatedAtMs) : null;
  const checks = {
    autoMode: value.mode === 'AUTO', modeConfirmed: value.modeConfirmed === true,
    dueQueued: value.due === true, noPendingMode: !String(value.pendingMode || '').trim(),
    staleApply: value.stateStage === 'APPLY' && ageMs !== null && ageMs >= STOCK_RECOVERY.STALE_AFTER_MS,
    sourceReady: !!(value.source && value.source.ready === true),
    emergencyOff: value.emergencyActive !== true
  };
  const failed = Object.keys(checks).filter(function(key) { return checks[key] !== true; });
  return { pass: failed.length === 0, checks: checks, failedChecks: failed, stateAgeMs: ageMs };
}

/** @param {Object} result @returns {string} */
function buildStockRecoveryMenuSummary_(result) {
  if (!result.pass) return 'Восстановление заблокировано защитой: ' + (result.failedChecks || []).join(', ');
  return [
    'Старый APPLY-курсор сброшен: да',
    'Удалено зависших worker-триггеров: ' + result.removedWorkerTriggers,
    'Новый worker создан: ' + result.workerTriggerCreated,
    'Режим остатков: AUTO сохранён',
    'Следующее действие: свежий план → применение → проверка WB',
    'Реальные остатки WB могут измениться после запуска worker-а.'
  ].join('\n');
}

/** @returns {Object} */
function recoverStaleWbStockApplyManual() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return {
      pass: false, recovered: false, reason: 'SCRIPT_LOCK_BUSY_RETRY',
      menuSummary: 'Восстановление не запускалось: планировщик занят. Повторите через 1–2 минуты.'
    };
  }
  try {
    const result = WB_STOCK_PATCH262.recoverStaleApply();
    result.menuSummary = buildStockRecoveryMenuSummary_(result);
    return result;
  } finally {
    lock.releaseLock();
  }
}

/** @returns {Object} */
function menuRecoverStaleWbStockApply() {
  return runMenuAction_('Восстановить зависший AUTO свежим планом', 'recoverStaleWbStockApplyManual', {
    dangerous: true,
    expectedManualGate: 'Старый APPLY старше 24 часов; будет построен свежий план и затем изменены реальные остатки WB'
  });
}

/** @returns {Object} */
function testStockStaleApplyRecoveryGateFixture() {
  const now = Date.parse('2026-07-28T12:00:00.000Z');
  const valid = evaluateStockStaleApplyRecovery_({
    mode: 'AUTO', modeConfirmed: true, due: true, pendingMode: '', stateStage: 'APPLY',
    stateUpdatedAt: '2026-07-20T12:00:00.000Z', emergencyActive: false,
    source: { ready: true }
  }, now);
  const fresh = evaluateStockStaleApplyRecovery_({
    mode: 'AUTO', modeConfirmed: true, due: true, pendingMode: '', stateStage: 'APPLY',
    stateUpdatedAt: '2026-07-28T11:30:00.000Z', emergencyActive: false,
    source: { ready: true }
  }, now);
  return { pass: valid.pass === true && fresh.pass === false, fixtureOnly: true, valid: valid, fresh: fresh };
}
