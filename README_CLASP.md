# Подключение проекта к Google clasp

## Структура

```text
.
├─ .clasp.json
├─ .clasp.json.example
├─ .claspignore
├─ README_CLASP.md
└─ apps_script
   ├─ Code.gs
   └─ appsscript.json
```

## Что такое Script ID

Script ID — это идентификатор проекта Google Apps Script, в который `clasp` будет выгружать локальные файлы.

Где взять Script ID:

1. Открой Google Таблицу.
2. Перейди в `Расширения` -> `Apps Script`.
3. Открой `Project Settings`.
4. Скопируй `Script ID`.

Куда вставить Script ID:

Открой `.clasp.json` и замени:

```json
"scriptId": "PASTE_SCRIPT_ID_HERE"
```

на свой реальный Script ID.

## Sheet ID и Sheet name

Sheet ID обычно не нужен, если код использует:

```javascript
SpreadsheetApp.getActiveSpreadsheet()
```

Sheet name — это точное название вкладки внизу Google Таблицы. Название должно совпадать полностью, включая пробелы и регистр.

## Логин и выгрузка

Проверка версии `clasp`:

```powershell
clasp --version
```

Если PowerShell не находит команду:

```powershell
& "$env:APPDATA\npm\clasp.cmd" --version
```

Если `clasp` не установлен:

```powershell
npm.cmd install -g @google/clasp
```

Логин:

```powershell
clasp login
```

или:

```powershell
& "$env:APPDATA\npm\clasp.cmd" login
```

После замены Script ID можно проверить статус:

```powershell
clasp status
```

или:

```powershell
& "$env:APPDATA\npm\clasp.cmd" status
```

Перед выгрузкой нужно убедиться, что в Apps Script уходят только файлы из `apps_script`.

Выгрузка:

```powershell
clasp push --force
```

или:

```powershell
& "$env:APPDATA\npm\clasp.cmd" push --force
```

Если появится ошибка `User has not enabled the Apps Script API`, открой:

https://script.google.com/home/usersettings

и включи `Google Apps Script API`. После этого нужно повторить `clasp push --force`.
