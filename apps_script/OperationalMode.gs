/**
 * Обратимые режимы работы автоматизации WB.
 *
 * Режим INVENTORY_ONLY отключает создание закупок и заявок Сима,
 * но не меняет существующие синхронизации остатков ФФ/FBO.
 */
const WB_OPERATION_MODE = Object.freeze({
  PROPERTY: 'WB_OPERATION_MODE',
  INVENTORY_ONLY: 'INVENTORY_ONLY',
  FULL_AUTOMATION: 'FULL_AUTOMATION',
});

/**
 * @param {*} value Значение из Script Properties.
 * @returns {string} Нормализованный режим работы.
 */
function normalizeWbOperationMode_(value) {
  return String(value || '').trim().toUpperCase() === WB_OPERATION_MODE.INVENTORY_ONLY
    ? WB_OPERATION_MODE.INVENTORY_ONLY
    : WB_OPERATION_MODE.FULL_AUTOMATION;
}

/**
 * @returns {string} Текущий режим работы.
 */
function getWbOperationMode_() {
  return normalizeWbOperationMode_(
    PropertiesService.getScriptProperties().getProperty(WB_OPERATION_MODE.PROPERTY)
  );
}

/**
 * @returns {boolean} Разрешено ли автоматическое создание закупок Сима.
 */
function isSimaPurchaseAutomationEnabled_() {
  return getWbOperationMode_() === WB_OPERATION_MODE.FULL_AUTOMATION;
}

/**
 * @returns {?Object} Причина блокировки создания закупки или null.
 */
function getSimaPurchaseCreationBlock_() {
  const mode = getWbOperationMode_();
  if (mode === WB_OPERATION_MODE.FULL_AUTOMATION) return null;

  return {
    mode: mode,
    reason: 'INVENTORY_ONLY_MODE',
    message: 'Создание закупок и заявок Сима отключено режимом только остатков.',
  };
}

/**
 * Выбирает источник и область обновления цен.
 *
 * @param {*} mode Режим работы.
 * @param {boolean} hasOwnStock Есть ли остаток ФФ или FBO.
 * @param {boolean} explicitlyExcluded Ручное исключение карточки.
 * @returns {{kind:string, reason:string}} Стратегия для строки отчёта WB.
 */
function resolveWbPriceControlStrategy_(mode, hasOwnStock, explicitlyExcluded) {
  if (explicitlyExcluded) {
    return { kind: 'EXCLUDED', reason: 'MANUAL_PRICE_EXCLUSION' };
  }

  if (normalizeWbOperationMode_(mode) === WB_OPERATION_MODE.INVENTORY_ONLY) {
    return hasOwnStock
      ? { kind: 'OWN_STOCK', reason: 'FF_OR_FBO_STOCK' }
      : { kind: 'EXCLUDED', reason: 'INVENTORY_ONLY_WITHOUT_OWN_STOCK' };
  }

  return hasOwnStock
    ? { kind: 'EXCLUDED', reason: 'FULL_AUTOMATION_OWN_STOCK_POLICY' }
    : { kind: 'SIMA', reason: 'SIMA_CATALOG_ITEM' };
}

/**
 * @returns {Object} Снимок режима для мониторинга и ручной проверки.
 */
function getWbOperationalModeSnapshot_() {
  const mode = getWbOperationMode_();
  return {
    mode: mode,
    title: mode === WB_OPERATION_MODE.INVENTORY_ONLY
      ? 'Только остатки ФФ/FBO'
      : 'Полный боевой режим',
    simaPurchaseAutomationEnabled: mode === WB_OPERATION_MODE.FULL_AUTOMATION,
    ownStockPriceControlEnabled: mode === WB_OPERATION_MODE.INVENTORY_ONLY,
  };
}

/**
 * @param {string} mode Целевой режим.
 * @param {string} event Имя события аудита.
 * @returns {Object} Новый снимок режима.
 */
function writeWbOperationMode_(mode, event) {
  const normalized = normalizeWbOperationMode_(mode);
  const props = PropertiesService.getScriptProperties();
  props.setProperty(WB_OPERATION_MODE.PROPERTY, normalized);
  props.deleteProperty('SIMA_JP_PURCHASE_ONESHOT');
  props.deleteProperty('SIMA_JP_REQUEST_ONESHOT');

  const snapshot = getWbOperationalModeSnapshot_();
  logInfo_(event, snapshot);
  return snapshot;
}

/**
 * Включает безопасный режим: остатки ФФ/FBO и цены собственных остатков.
 *
 * @returns {Object} Новый снимок режима.
 */
function activateInventoryOnlyModeManual() {
  return writeWbOperationMode_(
    WB_OPERATION_MODE.INVENTORY_ONLY,
    'WB_OPERATION_MODE_INVENTORY_ONLY_ENABLED'
  );
}

/**
 * Возвращает автоматику к полному боевому режиму.
 *
 * @returns {Object} Новый снимок режима.
 */
function activateFullAutomationModeManual() {
  return writeWbOperationMode_(
    WB_OPERATION_MODE.FULL_AUTOMATION,
    'WB_OPERATION_MODE_FULL_AUTOMATION_ENABLED'
  );
}

/**
 * Выводит текущий режим в журнал выполнения Apps Script.
 *
 * @returns {Object} Текущий снимок режима.
 */
function getWbOperationalModeStatusManual() {
  const snapshot = getWbOperationalModeSnapshot_();
  logInfo_('WB_OPERATION_MODE_STATUS', snapshot);
  return snapshot;
}

/**
 * @returns {*} Результат действия меню.
 */
function menuShowOperationalMode() {
  return runMenuAction_('Статус режима WB', 'getWbOperationalModeStatusManual');
}

/**
 * @returns {*} Результат действия меню.
 */
function menuActivateInventoryOnlyMode() {
  return runMenuAction_(
    'Включение режима только остатков',
    'activateInventoryOnlyModeManual',
    { dangerous: true, expectedManualGate: 'Подтвердить отключение закупок и заявок Сима.' }
  );
}

/**
 * @returns {*} Результат действия меню.
 */
function menuActivateFullAutomationMode() {
  return runMenuAction_(
    'Возврат полного боевого режима',
    'activateFullAutomationModeManual',
    { dangerous: true, expectedManualGate: 'Подтвердить возврат автоматического создания закупок и заявок Сима.' }
  );
}
