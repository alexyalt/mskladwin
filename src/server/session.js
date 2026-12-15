'use strict';

/**
 * Рабочая сессия — порт `MainViewModel` + `SettingsViewModel` Android-версии.
 *
 * Состояние живёт на сервере (в процессе Electron), браузер только отображает его и
 * присылает команды. Поэтому перезагрузка страницы ничего не теряет, а всё, что должно
 * пережить перезапуск, сразу пишется в `data/` (настройки, офлайн-снимок с очередью,
 * журнал).
 *
 * Отличие от Android: там повторный ввод во время отправки отбрасывался (камера сама
 * сканирует повторно). Сканер-клавиатура этого не делает — каждый код, отправленный
 * быстрее ответа МойСклад, был бы потерян. Здесь все операции выстраиваются в очередь
 * (`Mutex`) и выполняются строго по одной, в порядке поступления.
 */

const { DocumentType, DOC, LIMITS, M } = require('./model');
const { ApiError, createClient } = require('./moysklad');
const { DocumentRepository } = require('./documents');
const offline = require('./offline');
const localstock = require('./localstock');
const { presenceKind, markText } = require('./buh-check');
const { JsonFile } = require('./store');
const { Journal, limitOf } = require('./journal');
const { formatQuantity, withUom, parseQuantity, formatTime } = require('./format');
const { BuhBook } = require('./buh');

const EPS = LIMITS.EPSILON;
/** Сколько строк живого прогресса держим для экрана. */
const LIVE_LIMIT = 24;

/** Последовательное выполнение асинхронных операций. */
class Mutex {
  constructor() {
    this.tail = Promise.resolve();
    this.pending = 0;
  }

  run(task) {
    this.pending += 1;
    const result = this.tail.then(task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.pending -= 1;
    });
  }

  get busy() {
    return this.pending > 0;
  }
}

/** Файл офлайн-данных: снимок + очередь, документы, итог последней синхронизации. */
class OfflineStore {
  constructor(filePath) {
    this.file = new JsonFile(filePath);
  }

  _raw() {
    const raw = this.file.read({}) || {};
    return typeof raw === 'object' ? raw : {};
  }

  _patch(changes) {
    this.file.write({ ...this._raw(), ...changes });
  }

  load() {
    return offline.normalizeSnapshot(this._raw().snapshot);
  }

  save(snapshot) {
    const {
      items, pending, moveId, moveName, savedAt, stockMoment, stockMomentKind, momentWarning,
      sourceName, targetName, sourceHref, targetHref,
    } = snapshot;
    this._patch({
      snapshot: {
        moveId, moveName, savedAt, stockMoment, stockMomentKind, momentWarning,
        sourceName, targetName, sourceHref, targetHref, items, pending,
      },
    });
  }

  /** Убирает остатки, но не очередь: неотправленные позиции терять нельзя. */
  clearRemnants() {
    const pending = this.load().pending;
    this.save({ ...offline.emptySnapshot(), pending });
  }

  clearPending() {
    const snapshot = this.load();
    if (snapshot.pending.length === 0) return;
    this.save({ ...snapshot, pending: [] });
  }

  docs() {
    const list = Array.isArray(this._raw().docs) ? this._raw().docs : [];
    const result = {};
    for (const doc of list) {
      if (doc && DOC[doc.type] && doc.id && doc.store && doc.store.href) result[doc.type] = doc;
    }
    return result;
  }

  saveDocs(docs) {
    this._patch({ docs: docs.filter(Boolean) });
  }

  lastSyncAt() {
    return Number(this._raw().lastSyncAt) || 0;
  }

  lastSyncLines() {
    const lines = this._raw().lastSyncLines;
    return Array.isArray(lines) ? lines.map(String) : [];
  }

  saveLastSync(at, lines) {
    this._patch({ lastSyncAt: at, lastSyncLines: lines.filter((line) => String(line).trim()) });
  }
}

/** Ключ строки очереди для подсветки отвергнутых сервером позиций. */
const keyOf = (type, href) => `${type}|${href}`;

class Session {
  /**
   * @param {object} deps
   * @param {import('./settings').SettingsStore} deps.settings
   * @param {string} deps.offlinePath
   * @param {string} deps.journalPath
   * @param {(settings: object) => object} [deps.clientFactory] клиент API (подменяется в тестах)
   * @param {() => number} [deps.now]
   */
  constructor(deps) {
    this.settings = deps.settings;
    this.offlineStore = new OfflineStore(deps.offlinePath);
    this.journal = new Journal(deps.journalPath);
    this.clientFactory =
      deps.clientFactory ||
      ((s) =>
        createClient({
          login: s.login,
          password: s.password,
          // Каждый запрос к МойСкладу виден в живом логе и в журнале дня.
          onEvent: (event) => this.logRequest(event),
        }));
    this.now = deps.now || (() => Date.now());
    this.mutex = new Mutex();
    /** Журнал дня на диске; в тестах его может не быть — живой лог тогда только в памяти. */
    this.dailyLog = deps.dailyLog || null;
    // Сверка с бухучётом: имя файла из настроек → абсолютный путь (решает bootstrap).
    this.resolveBuhPath = deps.resolveBuhPath || ((name) => name);
    this.buhBook = null;

    this.started = false;
    this.move = null;
    this.docs = {};
    this.repository = null;
    this.snapshot = offline.emptySnapshot();
    this.offline = false;
    this.docType = DocumentType.MOVE;
    this.failedKeys = new Set();
    this.result = { kind: 'idle' };
    this.syncing = false;

    /** Живой прогресс синхронизации: свежие строки сверху, на экран отдаём в обратном порядке. */
    this.live = [];

    // Лимит журнала живёт в настройках (`journalLimit`), а не в коде — держим его рядом с записями.
    this.journalMax = limitOf(this.settings.load().journalLimit);
    const stored = this.journal.load(this.journalMax);
    this.entries = stored.entries;
    this.nextSeq = Math.max(stored.nextSeq, (this.entries[0] ? this.entries[0].seq : 0) + 1);
  }

  /** Сколько последних операций журнала хранить — значение из настроек. */
  journalLimit() {
    return this.journalMax;
  }

  /**
   * Перечитывает лимит журнала из настроек: его меняют на экране настроек, не перезапуская программу.
   * Если лимит уменьшили, лишние записи уходят из памяти и с диска сразу, чтобы счётчик в интерфейсе
   * и `journal.json` не разошлись.
   */
  applyJournalLimit() {
    const limit = limitOf(this.settings.load().journalLimit);
    if (limit === this.journalMax) return;
    this.journalMax = limit;
    if (this.entries.length > limit) {
      this.entries.length = limit;
      this.persistJournal();
    }
  }

  // ------------------------------------------------------------ состояние для UI

  state() {
    const settings = this.settings.publicView();
    const snapshot = this.snapshot;
    return {
      started: this.started,
      settings,
      docs: Object.fromEntries(
        Object.values(DocumentType).map((type) => [type, this.docFor(type) ? this.docView(type) : null]),
      ),
      docType: this.docType,
      offline: this.offline,
      live: this.live.slice().reverse(),
      syncing: this.syncing,
      busy: this.mutex.busy,
      pendingCount: snapshot.pending.length,
      hasSnapshot: hasData(snapshot),
      lastSyncAt: this.offlineStore.lastSyncAt(),
      lastSyncText: formatTime(this.offlineStore.lastSyncAt()),
      journal: this.entries.map((entry) => ({
        ...entry,
        letter: DOC[entry.docType].letter,
        quantityText: withUom(entry.quantity, entry.uom),
        failed: this.failedKeys.has(keyOf(entry.docType, entry.productHref)) && entry.offline,
      })),
      result: this.result,
      buh: this.buhStatus(settings),
    };
  }

  // ------------------------------------------------------------ сверка с БУ

  /** Таблица сверки, если она включена в настройках и задано имя файла; иначе null. */
  buh(settings = this.settings.load()) {
    if (!settings.buhEnabled || !String(settings.buhFile || '').trim()) return null;
    const file = this.resolveBuhPath(String(settings.buhFile).trim());
    if (!this.buhBook || this.buhBook.filePath !== file) this.buhBook = new BuhBook(file);
    return this.buhBook;
  }

  buhStatus(settings) {
    const book = this.buh(settings);
    if (!book) return { enabled: false };
    return { enabled: true, ...book.status() };
  }

  /** Учитывает скан в таблице БУ (только офлайн). Ошибки сверки не мешают сканированию. */
  buhRecord(item, quantity, type) {
    const book = this.buh();
    if (!book) return null;
    const doc = this.docFor(type);
    const store = (doc && doc.store && doc.store.name) || this.snapshot.sourceName || '';
    try {
      return book.record(item.buhCode || item.article, quantity, store);
    } catch (error) {
      console.error('[buh]', error.message);
      return null;
    }
  }

  /**
   * Маркер сверки по наличию: код исхода (`match` / `noArticle` / `orphan` / '') и его текст
   * из настроек (`markTexts`, по умолчанию БРАВО / СИГМА / ОШИБКА БРАВО).
   * Код нужен интерфейсу для покраски: текст маркера настраиваемый, сравнивать его нельзя.
   * Ошибки таблицы не мешают сканированию.
   */
  buhMarkOf(added) {
    const settings = this.settings.load();
    const book = this.buh(settings);
    if (!book) return { kind: '', text: '' };
    try {
      const kind = presenceKind(added.productArticle, (code) => book.has(code));
      return { kind, text: markText(kind, settings.markTexts) };
    } catch (error) {
      console.error('[buh]', error.message);
      return { kind: '', text: '' };
    }
  }

  /** Только текст маркера — для отладочных тестов и старых вызовов. */
  buhMark(added) {
    return this.buhMarkOf(added).text;
  }

  /** Снятие офлайн-скана с очереди возвращает количество в таблицу БУ (склады не трогаем). */
  buhUndo(entry) {
    if (!entry.buhCode) return;
    const book = this.buh();
    if (!book) return;
    try {
      book.record(entry.buhCode, -entry.quantity, '');
    } catch (error) {
      console.error('[buh]', error.message);
    }
  }

  docView(type) {
    const doc = this.docFor(type);
    return {
      type,
      id: doc.id,
      name: doc.name,
      title: DOC[type].title,
      store: doc.store ? doc.store.name : '',
      target: doc.target ? doc.target.name : '',
    };
  }

  /** Сводка на экране настроек: время и строки последней синхронизации, размер очереди. */
  summary() {
    const lines = this.offlineStore.lastSyncLines().slice();
    const at = this.offlineStore.lastSyncAt();
    if (at > 0) lines.unshift(`Время: ${formatDateTime(at)}`);
    const pending = this.offlineStore.load().pending.length;
    if (pending > 0) lines.push(M.offlinePendingInSnapshot(pending));
    return lines;
  }

  // ------------------------------------------------------------ старт (экран настроек)

  /**
   * Сохраняет настройки, находит документы, открывает рабочий экран. Перемещение
   * обязательно, оприходование и списание — если заданы (ошибка по ним не мешает старту,
   * как и в Android-версии).
   */
  start(input) {
    return this.mutex.run(async () => {
      const current = this.settings.load();
      const next = {
        ...current,
        login: str(input.login, current.login).trim(),
        // Пустое поле пароля означает «оставить сохранённый».
        password: input.password ? String(input.password) : current.password,
        moveInput: str(input.moveInput, current.moveInput).trim(),
        supplyInput: str(input.supplyInput, current.supplyInput).trim(),
        lossInput: str(input.lossInput, current.lossInput).trim(),
        printServer: str(input.printServer, current.printServer).trim(),
      };
      this.settings.save(next);
      if (!next.login || !next.password) throw new ApiError(M.needLogin);

      const repository = new DocumentRepository(this.clientFactory(next));
      const move = await repository.findDocument(DocumentType.MOVE, next.moveInput);
      const extra = [];
      // Документ не нашёлся и остатки не прочитались — разные беды с разным заголовком на экране.
      const docWarnings = [];
      const warnings = [];
      for (const [type, value] of [
        [DocumentType.SUPPLY, next.supplyInput],
        [DocumentType.LOSS, next.lossInput],
      ]) {
        if (!value) continue;
        try {
          extra.push(await repository.findDocument(type, value));
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          docWarnings.push(`${DOC[type].title}: ${error.message}`);
        }
      }
      this.offlineStore.saveDocs([move, ...extra]);
      this.open(repository, move, next);
      // Снимок остатков — сразу при запуске: переключателя «Офлайн» больше нет, и до первой синхронизации
      // книга иначе пуста, а скан отвечает «товара нет в локальной копии». Сеть при этом не обязательна:
      // любая ошибка чтения остатков оставляет приложение рабочим — книга старая, запись пойдёт в очередь.
      try {
        await this.loadFreshSnapshot();
      } catch (error) {
        warnings.push(M.offlineLoadFailed(messageOf(error)));
      }
      warnings.unshift(...docWarnings);
      if (warnings.length > 0) {
        this.result = {
          kind: 'synced',
          message: docWarnings.length > 0 ? 'Документ не найден' : 'Остатки не загружены',
          detail: warnings.join('\n'),
          error: true,
        };
      }
      return { warnings };
    });
  }

  /** Аналог `MainViewModel.init`. */
  open(repository, move, settings) {
    this.repository = repository;
    this.move = move;
    this.docs = { ...this.offlineStore.docs(), [DocumentType.MOVE]: move };
    // Режимов больше нет: работа всегда идёт по локальному снимку, а сеть трогает только
    // синхронизация. `settings` остаётся в подписи — открытие документов и лимит журнала.
    this.offline = true;
    // Настройки могли поменять на экране, пока документы были закрыты, — лимит перечитываем.
    this.applyJournalLimit();
    this.snapshot = this.offlineStore.load();
    if (!this.docFor(this.docType)) this.docType = DocumentType.MOVE;
    this.failedKeys = new Set();
    this.result = { kind: 'idle' };
    this.started = true;
    // Шаги чтения остатков и записи попадают в живой лог: репозиторий сообщает о прогрессе.
    if (this.repository) this.repository.trace = (text) => this.logEvent(text);
  }

  /** Возврат на экран настроек. Очередь и журнал остаются на диске. */
  stop() {
    return this.mutex.run(async () => {
      this.started = false;
      this.result = { kind: 'idle' };
    });
  }

  setDocType(type) {
    if (!DOC[type]) throw new ApiError('Неизвестный тип документа');
    if (!this.docFor(type)) throw new ApiError(M.documentNotConfigured(DOC[type].title));
    this.docType = type;
  }

  // ------------------------------------------------------------ ввод позиции

  /**
   * Одна позиция: код + количество (пустое количество = 1). `type` — документ на момент
   * ввода: пока позиция стоит в очереди, пользователь может переключить документ, и
   * отправиться она должна туда, куда её сканировали.
   */
  submit(code, quantityText, type) {
    const docType = type && DOC[type] ? type : this.docType;
    return this.mutex.run(async () => {
      this.requireStarted();
      const trimmed = String(code == null ? '' : code).trim();
      if (!trimmed) return this.fail(M.codeRequired);
      const quantity = parseQuantity(quantityText);
      if (quantity === null) return this.fail(M.quantityInvalid);
      if (this.offline) return this.submitOffline(trimmed, quantity, docType);

      const doc = this.docFor(docType);
      if (!doc) return this.fail(M.documentNotConfigured(DOC[docType].title));
      try {
        const added = await this.repository.addItem(doc, trimmed, quantity);
        return this.onAdded(added);
      } catch (error) {
        return this.fail(messageOf(error));
      }
    });
  }

  submitOffline(code, quantity, type) {
    const snapshot = this.snapshot;
    if (!hasData(snapshot)) return this.fail(M.offlineNoData);
    if (!this.docFor(type)) return this.fail(M.documentNotConfigured(DOC[type].title));
    const item = offline.findItem(snapshot, code);
    if (!item) return this.fail(M.offlineProductMissing(code));
    const available = offline.available(snapshot, item.href);
    if (type !== DocumentType.SUPPLY && quantity > available + EPS) {
      return this.fail(M.offlineInsufficient(formatQuantity(Math.max(available, 0))));
    }
    const sourceBefore = offline.sourceQty(snapshot, item.href);
    const targetBefore = offline.targetQty(snapshot, item.href);
    const line = {
      type,
      productHref: item.href,
      code: item.code || code,
      name: item.name,
      quantity,
      uom: item.uom,
    };
    this.snapshot = offline.withPending(snapshot, line);
    this.offlineStore.save(this.snapshot);

    const sourceAfter = sourceBefore + offline.sourceEffect(line);
    const targetAfter = targetBefore + offline.targetEffect(line);

    const buh = this.buhRecord(item, quantity, type);

    return this.onAdded({
      buh,
      buhCode: buh ? item.buhCode || '' : '',
      docType: type,
      productName: item.name,
      productCode: item.code,
      productArticle: item.article || '',
      productHref: item.href,
      quantity,
      uom: item.uom,
      sourceAfter,
      targetAfter,
      storeBefore: sourceBefore,
    });
  }

  onAdded(added) {
    this.recordScan(added);
    const buhMarkInfo = this.buhMarkOf(added);
    this.result = {
      kind: 'success',
      docType: added.docType,
      name: added.productName,
      code: added.productCode,
      codeLine: `код: ${added.productCode}`,
      line: resultLine(added),
      // Количество по учёту в фразе больше не звучит (сценария «БУХ» нет): на экране хватает
      // остатка склада и маркера сверки (`markLine`). Поле оставлено для совместимости.
      buhLeft: added.buh && Number.isFinite(added.buh.left) ? added.buh.left : null,
      // Сверка с БУ по наличию: текст маркера из настроек + код исхода для покраски.
      buhMark: buhMarkInfo.text,
      buhMarkKind: buhMarkInfo.kind,
      markLine: buhMarkInfo.text,
      // Остаток на исходном складе после операции — для голосовой подсказки.
      stockLeft: Number.isFinite(added.sourceAfter) ? added.sourceAfter : null,
      offline: this.offline,
      error: false,
    };
    return this.result;
  }

  // ------------------------------------------------------------ журнал

  /**
   * Удаление строки журнала. Неотправленная позиция снимается с очереди, отправленная —
   * удаляется из документа МойСклад (только онлайн).
   */
  remove(seq) {
    return this.mutex.run(async () => {
      this.requireStarted();
      const entry = this.entries.find((e) => e.seq === Number(seq));
      if (!entry) return this.fail('Запись журнала не найдена');
      const stored = this.offlineStore.load();
      const queued = offline.pendingQuantity(stored, entry.docType, entry.productHref);
      if (entry.offline || queued >= entry.quantity - EPS) {
        this.snapshot = offline.withoutPendingType(
          stored,
          entry.docType,
          entry.productHref,
          Math.min(entry.quantity, queued),
        );
        this.offlineStore.save(this.snapshot);
        if (offline.pendingQuantity(this.snapshot, entry.docType, entry.productHref) <= EPS) {
          this.failedKeys.delete(keyOf(entry.docType, entry.productHref));
        }
        this.dropEntry(entry.seq);
        this.buhUndo(entry);
        return this.removed(entry);
      }
      if (this.offline) return this.syncFail(M.removeOfflineAlreadySent);
      const doc = this.docFor(entry.docType);
      if (!doc) return this.fail(M.documentNotConfigured(DOC[entry.docType].title));
      try {
        await this.repository.removeQuantity(doc, entry.productHref, entry.name, entry.quantity);
        this.dropEntry(entry.seq);
        return this.removed(entry);
      } catch (error) {
        return this.fail(messageOf(error));
      }
    });
  }

  removed(entry) {
    this.result = {
      kind: 'removed',
      message: `Удалено из документа «${DOC[entry.docType].title.toLowerCase()}»: ${entry.name} × ${withUom(
        entry.quantity,
        entry.uom,
      )}`,
      detail: `код: ${entry.code}`,
      error: false,
    };
    return this.result;
  }

  clearJournal() {
    return this.mutex.run(async () => {
      const dropped = this.offlineStore.load().pending.length;
      this.offlineStore.clearPending();
      this.snapshot = this.offlineStore.load();
      this.failedKeys = new Set();
      this.entries = [];
      this.nextSeq = 1;
      this.journal.clear();
      this.result = {
        kind: 'synced',
        message: M.journalCleared,
        detail: dropped > 0 ? M.journalClearedPending(dropped) : '',
        error: false,
        neutral: true,
      };
      return this.result;
    });
  }

  /** Текстовая выгрузка неотправленных офлайн-позиций: `X;код;кол-во;;`. */
  exportText() {
    return offline.exportText(this.offlineStore.load().pending);
  }

  /**
   * Остатки склада из локальной копии — для окна подбора товара по названию.
   * Количество живое: учитывает очередь неотправленных офлайн-операций.
   */
  stockPicker(side) {
    const target = side === 'target';
    const snapshot = this.offlineStore.load();
    if (!hasData(snapshot)) {
      const error = new Error(M.offlineNoSnapshot);
      error.status = 400;
      throw error;
    }
    return {
      side: target ? 'target' : 'source',
      title: (target ? snapshot.targetName : snapshot.sourceName) || '',
      rows: offline.stockRows(snapshot, target ? 'target' : 'source'),
    };
  }

  // ------------------------------------------------------------ офлайн и синхронизация

  /**
   * Перечитать остатки с сервера и заменить локальную книгу.
   *
   * Без мьютекса: зовётся из `start` (там он уже взят) и из `sync`. Очередь неотправленного переживает
   * перечитывание — она живёт отдельно от книги и переносится как есть.
   */
  async loadFreshSnapshot() {
    const fresh = await this.repository.loadSnapshot(
      this.move,
      this.docs[DocumentType.SUPPLY],
      this.docs[DocumentType.LOSS],
    );
    this.snapshot = { ...fresh, pending: this.offlineStore.load().pending };
    this.offlineStore.save(this.snapshot);
    this.logEvent(
      `книга обновлена: ${this.snapshot.sourceName} — ${this.snapshot.sourceCount} наим., ` +
        `${this.snapshot.targetName} — ${this.snapshot.targetCount} наим.`,
    );
    return this.snapshot;
  }

  /** Кнопка синхронизации (только офлайн): выгрузить очередь и перечитать остатки. */
  sync() {
    return this.mutex.run(async () => {
      this.requireStarted();
      this.syncing = true;
      try {
        this.logEvent(`синхронизация: в очереди ${this.snapshot.pending.length}`);
        const outcome = await this.pushQueue();
        // Остатки перечитываем всегда, даже если часть строк не ушла. Синхронизацию жмут перед работой
        // в вебе именно за свежей книгой; оставить в этом случае старый снимок — значит отправить
        // человека работать по вчерашним остаткам с ощущением, что он синхронизировался.
        // `markAllSent` — только ниже: он отмечает журнал отправленным, и при непустой очереди это была
        // бы ложь, по которой интерфейс перестал бы показывать неотправленные сканы.
        await this.loadFreshSnapshot();
        const time = formatTime(this.stampSync());
        if (this.snapshot.pending.length > 0) return this.reportLeftovers(outcome, time);
        this.markAllSent();
        const title =
          outcome.sent > 0 ? `${M.syncDone(outcome.sent)} · ${M.offlineLoaded(time)}` : `${M.syncNothing} · ${time}`;
        const summary = this.summaryLines();
        // Подтверждение доставки: из очереди уходят только строки с позицией в документе.
        if (outcome.sent > 0) summary.unshift(M.syncConfirmed(outcome.sent));
        if (this.snapshot.unreadable > 0) summary.push(M.uploadUnreadable(this.snapshot.unreadable));
        this.saveSyncResult([title, ...summary]);
        this.result = { kind: 'synced', message: [title, ...summary].join('\n'), detail: '', error: false };
        return this.result;
      } catch (error) {
        this.logEvent(`синхронизация прервана: ${messageOf(error)}`);
        const lines = [M.syncAborted(messageOf(error)), this.pendingLeft()];
        this.stampSync();
        this.saveSyncResult(lines);
        return this.syncFail(lines[0], lines[1]);
      } finally {
        this.syncing = false;
      }
    });
  }

  async pushQueue() {
    const pending = this.snapshot.pending;
    if (pending.length === 0) {
      this.logEvent('выгрузка: очередь пуста');
      return { sent: 0, skipped: [], failed: [], unconfirmed: [], stopped: '' };
    }
    this.logEvent(`выгрузка: ${pending.length} строк`);
    this.failedKeys = new Set();
    // Остаток для расхода и перемещения берём из локального снимка, а не запросом на
    // каждую строку: запрос `report/stock/*` на позицию — это половина времени выгрузки
    // при лимите «2 запроса в секунду», и ровно он растягивал синхронизацию на минуты.
    // Окно доверия здесь длиннее, чем у гибрида: офлайн и работает на снимке.
    const stockOf = localstock.localStockProvider(
      this.snapshot,
      this.now(),
      localstock.TUNING.SYNC_STOCK_TRUST_MS,
    );
    const outcome = await this.repository.pushPending(this.docs, pending, {
      stockOf,
      onSent: (line) => {
        this.snapshot = offline.baked(this.snapshot, line);
        this.offlineStore.save(this.snapshot);
        this.markSent(line.type, line.productHref);
      },
      // Строка осталась в очереди, но метку «исход неизвестен» сняли: часть уже подтверждена.
      onRetained: (line) => {
        this.snapshot = offline.replaceLine(this.snapshot, line);
        this.offlineStore.save(this.snapshot);
      },
      // Исход записи неизвестен: строка живёт до следующей сверки с документом.
      onUnconfirmed: (line) => {
        this.snapshot = offline.markUnconfirmed(this.snapshot, line);
        this.offlineStore.save(this.snapshot);
      },
    });
    this.failedKeys = new Set(outcome.failed.map((f) => keyOf(f.line.type, f.line.productHref)));
    return outcome;
  }

  /**
   * Что осталось в очереди. `loadedAt` — время, на которое перечитаны остатки: если книга уже свежая,
   * об этом надо сказать прямо, иначе отказ по одной строке читается как «синхронизация не прошла».
   */
  reportLeftovers(outcome, loadedAt = '') {
    const unconfirmed = outcome.unconfirmed || [];
    const lines = [];
    if (loadedAt) lines.push(M.offlineLoaded(loadedAt));
    if (outcome.sent > 0) lines.push(M.syncDone(outcome.sent));
    if (outcome.skipped.length > 0) {
      const types = [...new Set(outcome.skipped.map((line) => line.type))].map((t) => DOC[t].title);
      lines.push(M.syncSkipped(types.join(', ')));
    }
    if (outcome.failed.length > 0) {
      lines.push(
        M.syncFailedLines(
          outcome.failed.length,
          outcome.failed.map((f) => `${DOC[f.line.type].letter} ${f.line.code}`).join(', '),
        ),
      );
    }
    if (unconfirmed.length > 0) lines.push(M.deliveryUnconfirmed(unconfirmed.length));
    if (outcome.stopped) lines.push(outcome.stopped);
    let detail;
    if (outcome.failed[0]) detail = M.syncFailedReason(outcome.failed[0].reason);
    else if (unconfirmed[0]) detail = unconfirmed[0].reason;
    else detail = this.pendingLeft();
    if (!loadedAt) this.stampSync();
    this.saveSyncResult([...lines, detail]);
    return this.syncFail(lines.join('\n'), detail);
  }

  summaryLines() {
    const live = offline.effective(this.snapshot);
    const lines = [
      M.offlineSummary(live.sourceName, live.sourceCount, formatQuantity(live.sourceTotal)),
      M.offlineSummary(live.targetName, live.targetCount, formatQuantity(live.targetTotal)),
    ];
    const moment = formatMoment(this.snapshot.stockMoment);
    if (moment) lines.push(M.offlineStockMoment(moment, this.snapshot.stockMomentKind));
    if (this.snapshot.momentWarning === 'reversed') lines.push(M.offlineMomentReversed);
    return lines;
  }

  /**
   * Строка прогресса: на экран (живой лог у кнопки синхронизации) и в журнал дня на диск.
   *
   * Оба вывода сделаны одним методом намеренно: то, что человек видит во время выгрузки, и то,
   * что останется в файле, не должны расходиться. Раньше о прогрессе можно было судить только
   * по неподвижной надписи «идёт синхронизация».
   */
  logEvent(text) {
    const line = String(text == null ? '' : text).trim();
    if (!line) return;
    const at = this.now();
    this.live.unshift({ at, time: formatTime(at), text: line });
    if (this.live.length > LIVE_LIMIT) this.live.length = LIVE_LIMIT;
    if (this.dailyLog) this.dailyLog.write(line);
  }

  /** Запрос к МойСкладу одной строкой: метод, путь, код ответа и время. */
  logRequest(event) {
    const method = String((event && event.method) || 'GET');
    const path = String((event && event.path) || '').replace(/^\/+/, '').slice(0, 120);
    const ms = Number(event && event.ms) || 0;
    const status = event && event.status ? String(event.status) : event && event.error ? 'ошибка' : '—';
    this.logEvent(`${method} ${path} → ${status}${ms ? ` (${ms} мс)` : ''}`);
  }

  pendingLeft() {
    return M.syncPendingLeft(this.snapshot.pending.length);
  }

  stampSync() {
    const at = this.now();
    this.lastSyncStamp = at;
    return at;
  }

  saveSyncResult(lines) {
    this.offlineStore.saveLastSync(this.lastSyncStamp || this.now(), lines);
  }

  // ------------------------------------------------------------ служебное

  docFor(type) {
    if (type === DocumentType.MOVE) return this.move;
    return this.docs[type] || null;
  }

  requireStarted() {
    if (!this.started) throw new ApiError('Сначала откройте документы на экране настроек');
  }

  recordScan(added) {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    this.entries.unshift({
      seq,
      code: added.productCode,
      name: added.productName,
      productHref: added.productHref,
      quantity: added.quantity,
      docType: added.docType,
      uom: added.uom,
      offline: this.offline,
      buhCode: added.buhCode || '',
    });
    if (this.entries.length > this.journalMax) this.entries.length = this.journalMax;
    this.persistJournal();
    this.logEvent(
      `скан ${DOC[added.docType].letter}: ${added.productCode} ${added.productName} × ${formatQuantity(added.quantity)}`,
    );
  }

  dropEntry(seq) {
    this.entries = this.entries.filter((entry) => entry.seq !== seq);
    this.persistJournal();
  }

  markSent(type, href) {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.offline && entry.docType === type && entry.productHref === href) {
        entry.offline = false;
        changed = true;
      }
    }
    if (changed) this.persistJournal();
  }

  markAllSent() {
    if (!this.entries.some((entry) => entry.offline)) return;
    for (const entry of this.entries) entry.offline = false;
    this.persistJournal();
  }

  persistJournal() {
    this.journal.save(this.entries, this.nextSeq, this.journalMax);
  }

  fail(message) {
    this.result = { kind: 'error', message, detail: '', error: true };
    return this.result;
  }

  syncFail(message, detail = '') {
    this.result = { kind: 'synced', message, detail, error: true };
    return this.result;
  }
}

// ------------------------------------------------------------------ функции

function hasData(snapshot) {
  return Boolean(snapshot && snapshot.moveId && snapshot.savedAt > 0);
}

/** `ГГГГ-ММ-ДД чч:мм:сс` → `ДД.ММ.ГГГГ чч:мм`; пусто, если дата не задана. */
function formatMoment(moment) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})/.exec(String(moment || ''));
  return match ? `${match[3]}.${match[2]}.${match[1]} ${match[4]}` : '';
}

function str(value, fallback) {
  return typeof value === 'string' ? value : fallback || '';
}

function messageOf(error) {
  if (error instanceof ApiError) return error.message || M.unknownError;
  return M.unexpected((error && error.message) || String(error));
}

/**
 * Строка результата. Перемещение — «[ИЗ] - (кол-во) - {В}» между складами, оприходование
 * и списание — «[было] - (±кол-во) - {стало}» на складе документа.
 */
function resultLine(added) {
  const u = (value) => withUom(value, added.uom);
  if (added.docType === DocumentType.MOVE) {
    return `[${u(added.sourceAfter)}] - (${u(added.quantity)}) - {${u(added.targetAfter)}}`;
  }
  const sign = added.docType === DocumentType.LOSS ? '-' : '+';
  return `[${u(added.storeBefore)}] - (${sign}${u(added.quantity)}) - {${u(added.sourceAfter)}}`;
}

function formatDateTime(at) {
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

module.exports = { Session, OfflineStore, Mutex, resultLine, hasData, messageOf };
