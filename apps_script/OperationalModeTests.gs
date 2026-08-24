/**
 * Фикстуры обратимого режима. Запускать из редактора Apps Script вручную.
 *
 * @returns {Object} Результат проверки.
 */
function testOperationalModeStrategyFixture() {
  const inventoryOwn = resolveWbPriceControlStrategy_('INVENTORY_ONLY', true, false);
  const inventoryNoStock = resolveWbPriceControlStrategy_('INVENTORY_ONLY', false, false);
  const fullSima = resolveWbPriceControlStrategy_('FULL_AUTOMATION', false, false);
  const fullOwn = resolveWbPriceControlStrategy_('FULL_AUTOMATION', true, false);
  const manualExcluded = resolveWbPriceControlStrategy_('INVENTORY_ONLY', true, true);

  const pass = inventoryOwn.kind === 'OWN_STOCK'
    && inventoryNoStock.kind === 'EXCLUDED'
    && fullSima.kind === 'SIMA'
    && fullOwn.kind === 'EXCLUDED'
    && manualExcluded.reason === 'MANUAL_PRICE_EXCLUSION';
  return { pass: pass, inventoryOwn: inventoryOwn, inventoryNoStock: inventoryNoStock };
}

/**
 * Проверяет контракт безопасного возврата без изменения Script Properties.
 *
 * @returns {Object} Результат проверки.
 */
function testOperationalModeRestoreFixture() {
  const activationSource = String(activateInventoryOnlyModeManual);
  const restoreSource = String(activateFullAutomationModeManual);
  const pass = activationSource.indexOf(WB_OPERATION_MODE.INVENTORY_ONLY) >= 0
    && restoreSource.indexOf(WB_OPERATION_MODE.FULL_AUTOMATION) >= 0
    && String(writeWbOperationMode_).indexOf('SIMA_JP_PURCHASE_ONESHOT') >= 0;
  return { pass: pass, property: WB_OPERATION_MODE.PROPERTY };
}
