/*
 * Веб-интерфейс Msklad Scanner (portable). Всё состояние — на встроенном сервере,
 * здесь только отображение и команды. Режимов «сканирование» и «комбинированный» нет:
 * ввод с клавиатуры или со сканера-клавиатуры (логика — scanner.js).
 */
(function () {
  'use strict';

  var HIGHLIGHT_MS = 3000;
  var $ = function (id) {
    return document.getElementById(id);
  };

  var state = null;
  var info = {};
  var inflight = 0;
  var highlightTimer = null;
  var pollTimer = null;
  var hybridTimer = null;
  var lastAlertSeq = 0;
  var firstAlertsRender = true;
  var screen = 'settings';
  var labelsReturn = 'settings';

  /**
   * Пока длинная команда выполняется, состояние опрашивается отдельно.
   *
   * Сервер снимает с очереди каждую выгруженную строку сразу, но ответ на
   * `/api/sync` приходит один раз в конце — до него счётчик неотправленных
   * показывал бы значение на момент нажатия кнопки. Опрос делает его живым.
   */
  var POLL_MS = 600;

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      if (inflight === 0 && !(state && state.syncing)) {
        stopPolling();
        return;
      }
      api('GET', '/api/state')
        .then(function (next) {
          // Ответ команды главнее: если операция уже завершилась, опрос устарел.
          if (inflight === 0 && !(state && state.syncing)) return;
          render(next);
        })
        .catch(function () {
          /* опрос не должен мешать работе */
        });
    }, POLL_MS);
  }

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  /**
   * В гибриде сеть работает без участия пользователя: очередь выгружается и остатки сверяются
   * в фоне. Экран узнаёт об этом только опросом, поэтому в гибриде держим тихий опрос и вне команд —
   * иначе расхождение остатков и отказ сервера появились бы лишь после следующего скана.
   */
  var HYBRID_POLL_MS = 3000;

  function startHybridWatch() {
    if (hybridTimer) return;
    hybridTimer = setInterval(function () {
      if (inflight > 0) return; // команда в работе — её ответ сам обновит экран
      api('GET', '/api/state')
        .then(function (next) {
          if (inflight === 0) render(next);
        })
        .catch(function () {
          /* фоновый опрос не должен мешать работе */
        });
    }, HYBRID_POLL_MS);
  }

  function stopHybridWatch() {
    if (!hybridTimer) return;
    clearInterval(hybridTimer);
    hybridTimer = null;
  }

  // ------------------------------------------------------------------ API

  function api(method, path, body) {
    var options = { method: method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(path, options).then(function (response) {
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (json) {
          if (!response.ok) {
            var error = new Error(json.error || 'Ошибка ' + response.status);
            error.state = json.state;
            error.status = response.status;
            throw error;
          }
          return json;
        });
    });
  }

  // ------------------------------------------------------------------ звук

  var audio = null;
  function beep(kind) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      var tones = {
        scan: [[1200, 0.05]],
        success: [[880, 0.08], [1320, 0.1]],
        error: [[300, 0.25], [220, 0.25]],
        // Предупреждение о расхождении остатков: две ноты вверх, слышно поверх шума склада.
        alert: [[660, 0.12], [990, 0.12], [660, 0.12], [990, 0.18]],
      }[kind] || [[440, 0.1]];
      var t = audio.currentTime;
      tones.forEach(function (tone) {
        var osc = audio.createOscillator();
        var gain = audio.createGain();
        osc.type = kind === 'error' ? 'square' : 'sine';
        osc.frequency.value = tone[0];
        gain.gain.setValueAtTime(kind === 'alert' ? 0.25 : 0.15, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + tone[1]);
        osc.connect(gain).connect(audio.destination);
        osc.start(t);
        osc.stop(t + tone[1]);
        t += tone[1];
      });
    } catch (e) {
      /* звук не обязателен */
    }
  }

  // ------------------------------------------------------------------ подсветка

  function highlight(kind) {
    document.body.classList.remove('hl-none', 'hl-sending', 'hl-success', 'hl-error');
    document.body.classList.add('hl-' + kind);
    clearTimeout(highlightTimer);
    if (kind === 'success' || kind === 'error') {
      highlightTimer = setTimeout(function () {
        if (inflight === 0) highlight('none');
      }, HIGHLIGHT_MS);
    }
  }

  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () {
      el.hidden = true;
    }, 2500);
  }

  // ------------------------------------------------------------------ остатки склада (офлайн)

  var stockRowsAll = [];

  /**
   * Названия складов в шапке. В офлайне каждое название — кнопка, открывающая остатки склада.
   * Строится через DOM (textContent), без вставки HTML из данных склада.
   */
  function renderStores(current, offline) {
    var box = $('doc-stores');
    box.textContent = '';
    if (!current) return;
    var parts = [{ side: 'source', name: current.store }];
    if (current.target) parts.push({ side: 'target', name: current.target });
    parts.forEach(function (part, index) {
      if (index > 0) box.appendChild(document.createTextNode(' → '));
      if (offline && part.name) {
        var link = document.createElement('button');
        link.type = 'button';
        link.className = 'store-link';
        link.setAttribute('data-side', part.side);
        link.title = 'Остатки склада в офлайн-копии';
        link.textContent = part.name;
        box.appendChild(link);
      } else {
        box.appendChild(document.createTextNode(part.name || ''));
      }
    });
  }

  function openStock(side) {
    api('POST', '/api/offline/stock', { side: side })
      .then(function (data) {
        stockRowsAll = data.rows || [];
        $('stock-title').textContent =
          (side === 'target' ? 'Целевой склад' : 'Исходный склад') + (data.title ? ': ' + data.title : '');
        $('stock-filter').value = '';
        renderStockList();
        if (!$('stock-dialog').open) $('stock-dialog').showModal();
        setTimeout(function () {
          $('stock-filter').focus();
        }, 0);
      })
      .catch(function (error) {
        toast(error.message);
      });
  }

  function stockMatches(row, query) {
    if (!query) return true;
    return row.name.toLowerCase().indexOf(query) >= 0;
  }

  function renderStockList() {
    var query = $('stock-filter').value.trim().toLowerCase();
    var list = $('stock-list');
    list.textContent = '';
    var shown = stockRowsAll.filter(function (row) {
      return stockMatches(row, query);
    });
    $('stock-count').textContent = shown.length + ' из ' + stockRowsAll.length;
    if (shown.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'stock-empty';
      empty.textContent = stockRowsAll.length === 0 ? 'Остатков на складе нет' : 'Ничего не найдено';
      list.appendChild(empty);
      return;
    }
    shown.forEach(function (row) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'stock-row';
      item.setAttribute('role', 'option');
      item.title = 'Подставить код ' + row.code;
      var code = document.createElement('span');
      code.className = 'stock-code';
      code.textContent = row.code;
      var name = document.createElement('span');
      name.className = 'stock-name';
      name.textContent = row.name;
      var qty = document.createElement('span');
      qty.className = 'stock-qty';
      qty.textContent = row.quantityText + (row.uom ? ' ' + row.uom : '');
      item.appendChild(code);
      item.appendChild(name);
      item.appendChild(qty);
      item.addEventListener('click', function () {
        pickStock(row.code);
      });
      list.appendChild(item);
    });
  }

  /** Код выбранной позиции — в поле ввода кода; окно закрывается, фокус на поле. */
  function pickStock(code) {
    $('code-input').value = code;
    $('stock-dialog').close();
    $('code-input').focus();
  }

  function closeStock() {
    $('stock-dialog').close();
  }

  // ------------------------------------------------------------------ экран работы


  function show(name) {
    screen = name;
    ['settings', 'work', 'labels'].forEach(function (n) {
      $('screen-' + n).hidden = n !== name;
    });
    if (name === 'work') setTimeout(focusCode, 0);
    if (name === 'labels') setTimeout(function () {
      $('label-code').focus();
    }, 0);
    if (name === 'settings') loadSummary();
  }

  function focusCode() {
    if (screen === 'work' && !document.querySelector('dialog[open]')) $('code-input').focus();
  }

  // ------------------------------------------------------------------ экран настроек

  function fillSettings(settings) {
    $('f-login').value = settings.login || '';
    $('f-password').value = '';
    $('f-password').placeholder = settings.hasPassword ? 'сохранён — оставьте пустым' : '';
    $('f-move').value = settings.moveInput || '';
    $('f-supply').value = settings.supplyInput || '';
    $('f-loss').value = settings.lossInput || '';
    $('f-print').value = settings.printServer || '';
    $('f-internal').checked = settings.internalBarcodesOnly === true;
    $('f-buh').checked = settings.buhEnabled === true;
    $('f-buh-file').value = settings.buhFile || '';
    var scenarios = settings.voiceScenarios || [];
    voiceBoxes().forEach(function (box) {
      box.checked = scenarios.indexOf(box.getAttribute('data-voice')) >= 0;
    });
    var rates = settings.voiceRates || {};
    rateInputs().forEach(function (input) {
      var rate = rates[input.getAttribute('data-rate')];
      input.value = rate ? String(rate) : '';
    });
    var order = settings.voiceOrder || {};
    orderInputs().forEach(function (input) {
      var value = order[input.getAttribute('data-order')];
      input.value = value ? String(value) : '';
    });
    var speakers = settings.voiceSpeakers || {};
    speakerInputs().forEach(function (select) {
      select.value = speakers[select.getAttribute('data-speaker')] || '';
    });
    var markTexts = settings.markTexts || {};
    $('f-mark-match').value = markTexts.match || '';
    $('f-mark-noarticle').value = markTexts.noArticle || '';
    $('f-mark-orphan').value = markTexts.orphan || '';
    $('f-voice-name-length').value = settings.voiceNameLength == null ? 30 : settings.voiceNameLength;
    $('f-journal-limit').value = settings.journalLimit == null ? 200 : settings.journalLimit;
    $('f-stock-moment').value = settings.stockMomentMode === 'move' ? 'move' : 'corrections';
    $('f-voice-python').value = settings.voicePython || '';
    $('f-voice-model').value = settings.voiceModel || '';
    $('f-voice-speaker').value = settings.voiceSpeaker || '';
    updateExtras();
  }

  /** Короткая подпись голоса для свёрнутой строки: "aidar - мужской". */
  function speakerLabel(value) {
    for (var i = 0; i < VOICE_SPEAKERS.length; i += 1) {
      if (VOICE_SPEAKERS[i].value === value) return VOICE_SPEAKERS[i].label;
    }
    return value;
  }

  /** Подписи пунктов меню озвучки — те же имена, что в свёрнутом виде. */
  var VOICE_LABELS = {
    code: 'Код товара',
    name: 'Название',
    stock: 'Остаток',
    mark: 'Сверка с БУ',
  };

  /**
   * Голоса Silero для меню настроек: тот же список, что VOICE_SPEAKERS на сервере
   * (`src/server/voice-scenarios.js`). Пустое значение — общий голос воркера.
   */
  var VOICE_SPEAKERS = [
    { value: '', label: 'как в воркере (baya)' },
    { value: 'baya', label: 'baya — женский' },
    { value: 'aidar', label: 'aidar — мужской' },
    { value: 'kseniya', label: 'kseniya — женский' },
    { value: 'xenia', label: 'xenia — женский' },
    { value: 'eugene', label: 'eugene — мужской' },
  ];

  function voiceBoxes() {
    return Array.prototype.slice.call(document.querySelectorAll('#voice-menu input[data-voice]'));
  }

  /** Поля голоса: по одному на пункт озвучки, пустое значение — голос воркера. */
  function speakerInputs() {
    return Array.prototype.slice.call(document.querySelectorAll('#voice-menu select[data-speaker]'));
  }

  /** Заполняет выпадающие списки голосов — один раз при запуске. */
  function fillSpeakerOptions() {
    speakerInputs().forEach(function (select) {
      VOICE_SPEAKERS.forEach(function (item) {
        var option = document.createElement('option');
        option.value = item.value;
        option.textContent = item.label;
        select.appendChild(option);
      });
    });
  }

  /** Выбранные голоса: {name: 'aidar'}. Пустой выбор не отправляем — это голос воркера. */
  function selectedSpeakers() {
    var speakers = {};
    speakerInputs().forEach(function (select) {
      var value = select.value;
      if (value) speakers[select.getAttribute('data-speaker')] = value;
    });
    return speakers;
  }

  /** Поля скорости: по одному на сценарий, пустое — обычная скорость. */
  function rateInputs() {
    return Array.prototype.slice.call(document.querySelectorAll('#voice-menu input[data-rate]'));
  }

  /**
   * Поля порядка: по одному на сценарий. Номер, а не перетаскивание строк — так порядок
   * не сбивается, когда пункт включают/выключают, и его видно в файле настроек.
   */
  function orderInputs() {
    return Array.prototype.slice.call(document.querySelectorAll('#voice-menu input[data-order]'));
  }

  /** Номера порядка из полей: целые 1…99, пустое поле — значение по умолчанию. */
  function selectedOrder() {
    var order = {};
    orderInputs().forEach(function (input) {
      var value = parseInt(input.value, 10);
      if (!isFinite(value)) return;
      order[input.getAttribute('data-order')] = Math.min(99, Math.max(1, value));
    });
    return order;
  }

  /** Свои тексты маркеров: пустое поле не отправляем — сервер подставит значение по умолчанию. */
  function selectedMarkTexts() {
    return {
      match: $('f-mark-match').value,
      noArticle: $('f-mark-noarticle').value,
      orphan: $('f-mark-orphan').value,
    };
  }

  /** Скорости из полей: 0.5…2.0, 1.0 не сохраняем (это «как обычно»). */
  function selectedRates() {
    var rates = {};
    rateInputs().forEach(function (input) {
      var value = parseFloat(String(input.value).replace(',', '.'));
      if (!isFinite(value) || value <= 0) return;
      var clamped = Math.min(2, Math.max(0.5, Math.round(value * 100) / 100));
      if (Math.abs(clamped - 1) > 0.001) rates[input.getAttribute('data-rate')] = clamped;
    });
    return rates;
  }

  function selectedScenarios() {
    return voiceBoxes()
      .filter(function (box) {
        return box.checked;
      })
      .map(function (box) {
        return box.getAttribute('data-voice');
      });
  }

  /** Видимость полей и подпись выпадающего меню озвучки. */
  function updateExtras() {
    $('buh-file-row').hidden = !$('f-buh').checked;
    var names = voiceBoxes()
      .filter(function (box) {
        return box.checked;
      })
      .map(function (box) {
        return VOICE_LABELS[box.getAttribute('data-voice')] || box.getAttribute('data-voice');
      });
    $('voice-paths').hidden = names.length === 0;
    // В свёрнутой строке видно, что включено и с какими настройками — раскрывать не нужно.
    Array.prototype.forEach.call(document.querySelectorAll('#voice-menu details.voice-item'), function (details) {
      var box = details.querySelector('input[data-voice]');
      var tag = details.querySelector('[data-tags]');
      if (!tag) return;
      if (!box || !box.checked) {
        tag.textContent = 'выкл';
        return;
      }
      var parts = [];
      var order = details.querySelector('input[data-order]');
      if (order && order.value) parts.push('порядок ' + order.value);
      var rate = details.querySelector('input[data-rate]');
      parts.push('скорость ' + (rate && rate.value ? rate.value : '1'));
      var speaker = details.querySelector('select[data-speaker]');
      if (speaker && speaker.value) parts.push(speakerLabel(speaker.value));
      tag.textContent = parts.join(' · ');
    });
  }

  /** Статус файла сверки и голосового воркера под соответствующими блоками. */
  function renderExtrasStatus(data) {
    var buh = (data && data.buh) || { enabled: false };
    var buhEl = $('buh-status');
    buhEl.classList.toggle('error', Boolean(buh.enabled && (buh.error || !buh.exists)));
    buhEl.textContent = !buh.enabled
      ? ''
      : buh.exists
        ? 'Файл: ' + buh.path + ' — строк: ' + buh.rows
        : buh.error || 'Файл не найден';
    var voice = (data && data.voice) || { enabled: false };
    var voiceEl = $('voice-status');
    voiceEl.classList.toggle('error', Boolean(voice.error));
    voiceEl.textContent = !voice.enabled
      ? ''
      : voice.error
        ? 'Озвучка недоступна: ' + voice.error
        : voice.running
          ? 'Озвучка запущена (модель: ' + (voice.model || '') + ')'
          : 'Озвучка: ожидание запуска';
  }

  function settingsPayload() {
    return {
      login: $('f-login').value,
      password: $('f-password').value,
      moveInput: $('f-move').value,
      supplyInput: $('f-supply').value,
      lossInput: $('f-loss').value,
      printServer: $('f-print').value,
      internalBarcodesOnly: $('f-internal').checked,
      buhEnabled: $('f-buh').checked,
      buhFile: $('f-buh-file').value,
      voiceScenarios: selectedScenarios(),
      voiceNameLength: parseInt($('f-voice-name-length').value, 10) || 0,
      journalLimit: parseInt($('f-journal-limit').value, 10) || 0,
      stockMomentMode: $('f-stock-moment').value,
      voiceRates: selectedRates(),
      voiceOrder: selectedOrder(),
      voiceSpeakers: selectedSpeakers(),
      markTexts: selectedMarkTexts(),
      voicePython: $('f-voice-python').value,
      voiceModel: $('f-voice-model').value,
      voiceSpeaker: $('f-voice-speaker').value,
    };
  }

  function loadSummary() {
    api('GET', '/api/summary')
      .then(function (data) {
        $('summary-card').hidden = data.lines.length === 0;
        $('summary-lines').textContent = data.lines.join('\n');
        renderExtrasStatus(data);
      })
      .catch(function () {});
  }

  function onStart(event) {
    event.preventDefault();
    var button = $('start-button');
    button.disabled = true;
    $('settings-error').textContent = '';
    var payload = settingsPayload();
    // Флаг «только внутренние» не требует связи — сохраняем отдельно до старта.
    api('POST', '/api/settings', payload)
      .then(function () {
        return api('POST', '/api/start', payload);
      })
      .then(function (next) {
        render(next);
        show('work');
        if (next.warnings && next.warnings.length) beep('error');
      })
      .catch(function (error) {
        $('settings-error').textContent = error.message;
        beep('error');
      })
      .then(function () {
        button.disabled = false;
      });
  }

  // ------------------------------------------------------------------ рабочий экран

  function render(next) {
    if (!next) return;
    state = next;
    var docs = next.docs || {};
    var current = docs[next.docType];

    $('doc-title').textContent = current ? current.title + ' № ' + current.name : '';
    // Названия складов: в офлайне каждое — кнопка, открывающая остатки склада по названию.
    renderStores(current, next.offline);

    Array.prototype.forEach.call(document.querySelectorAll('#doc-group button'), function (b) {
      var type = b.getAttribute('data-doc');
      b.setAttribute('aria-checked', String(type === next.docType));
      b.disabled = !docs[type];
      b.title = docs[type] ? docs[type].title + ' № ' + docs[type].name : 'Документ не задан в настройках';
    });

    var off = next.offline;
    // Режим приходит с сервера одним полем; старые сборки присылали только `offline`.
    var mode = next.mode || (off ? 'offline' : 'online');
    var isHybrid = mode === 'hybrid';
    document.body.classList.toggle('offline', off);
    document.body.classList.toggle('hybrid', isHybrid);
    // В гибриде переключатель офлайн-режима выключен и заблокирован: режим один, `offline` тут лишь
    // означает «работаем по снимку», а сеть живёт в фоне.
    $('offline-toggle').checked = mode === 'offline';
    $('offline-toggle').disabled = next.syncing || isHybrid;
    var hybridToggle = $('hybrid-toggle');
    if (hybridToggle) {
      hybridToggle.checked = isHybrid;
      hybridToggle.disabled = next.syncing;
    }
    renderHybridState(isHybrid, next.hybridStatus);
    $('sync-button').hidden = !off;
    $('sync-button').disabled = next.syncing;
    $('export-button').hidden = !off;
    $('sync-time').hidden = !off;
    $('sync-time').textContent = next.lastSyncText;
    // В гибриде счётчик очереди уже внутри метки фонового режима — второй раз не показываем.
    $('pending-label').hidden = !(off && !isHybrid && next.pendingCount > 0);
    $('pending-label').textContent = 'не передано: ' + next.pendingCount;
    $('label-button').hidden = !(next.settings && next.settings.printServer);
    $('queue-info').textContent = off && next.pendingCount > 0 ? 'жирным — ещё не выгружено в МойСклад' : '';

    renderAlerts(next);
    // Экран узнаёт о работе фона только опросом, поэтому в гибриде он идёт всегда,
    // а не только пока висит команда.
    if (isHybrid) startHybridWatch();
    else stopHybridWatch();

    renderResult(next.result);
    renderJournal(next.journal || []);
    $('progress').hidden = inflight === 0 && !next.syncing;
  }

  /**
   * Метка фонового режима: сколько выгружено, сколько остатков сверено и сколько ещё в очереди.
   * Отказ сети важнее цифр — он и красится, иначе экран показывал бы бодрые нули при мёртвом сервере.
   */
  function renderHybridState(isHybrid, status) {
    var label = $('hybrid-state');
    if (!label) return;
    status = status || {};
    label.hidden = !isHybrid;
    if (!isHybrid) {
      label.textContent = '';
      label.classList.remove('warn');
      return;
    }
    var failed = String(status.error || '');
    label.classList.toggle('warn', failed !== '');
    label.textContent = failed
      ? failed
      : 'выгружено ' + (status.pushed || 0) + ' · сверено ' + (status.refreshed || 0) + ' · в очереди ' + (status.pending || 0);
  }

  /**
   * Предупреждения фонового режима: расхождения остатков и отказы сервера. Звук — только на новые
   * записи и никогда на первом рендере: при запуске экран не должен трезвонить о старом расхождении.
   */
  function renderAlerts(next) {
    var box = $('alerts');
    var list = $('alerts-list');
    if (!box || !list) return;
    var alerts = next.alerts || [];
    list.textContent = '';
    alerts.forEach(function (alert) {
      var item = document.createElement('li');
      item.className = 'alert alert-' + (alert.level || 'info');
      var head = document.createElement('div');
      head.className = 'alert-head';
      head.textContent = alert.title || '';
      item.appendChild(head);
      (alert.lines || []).forEach(function (line) {
        var text = document.createElement('div');
        text.className = 'alert-line';
        text.textContent = line;
        item.appendChild(text);
      });
      list.appendChild(item);
    });
    box.hidden = alerts.length === 0;

    var seq = next.alertSeq || 0;
    if (!firstAlertsRender && seq > lastAlertSeq) {
      var fresh = alerts.filter(function (alert) {
        return (alert.id || 0) > lastAlertSeq;
      });
      var silent = fresh.length > 0 && fresh.every(function (alert) {
        return alert.sound === false;
      });
      if (!silent) beep('alert');
    }
    // Сервер сбрасывает предупреждения вместе со счётчиком — иначе экран молчал бы до перезапуска.
    lastAlertSeq = seq;
    firstAlertsRender = false;
  }

  function renderResult(result) {
    result = result || { kind: 'idle' };
    var box = $('result');
    box.classList.toggle('error', result.error === true);
    // Сверка с БУ по наличию: текст маркера настраиваемый, поэтому красим по коду исхода
    // (`buhMarkKind`), а не по сравнению строк.
    var markEl = $('result-mark');
    var mark = result.kind === 'success' ? result.markLine || '' : '';
    var markKind = result.kind === 'success' ? result.buhMarkKind || '' : '';
    markEl.hidden = !mark;
    markEl.textContent = mark;
    markEl.classList.toggle('error', markKind === 'orphan');
    markEl.classList.toggle('warn', markKind === 'noArticle');
    markEl.classList.toggle('ok', markKind === 'match');
    if (result.kind === 'success') {
      $('result-line').textContent = result.line;
      $('result-name').textContent = result.name;
      $('result-code').textContent = result.codeLine;
    } else if (result.kind === 'idle') {
      $('result-line').textContent = '';
      $('result-name').textContent = 'Отсканируйте или введите код товара';
      $('result-code').textContent = '';
    } else {
      $('result-line').textContent = '';
      $('result-name').textContent = result.message || '';
      $('result-code').textContent = result.detail || '';
    }
  }

  function renderJournal(entries) {
    var list = $('journal-list');
    // Во время синхронизации экран перерисовывается по опросу, а журнал в это
    // время не меняется — незачем пересобирать список на каждой итерации.
    var signature = entries
      .map(function (entry) {
        return entry.seq + (entry.failed ? '!' : '') + (entry.offline ? '*' : '');
      })
      .join(',');
    if (signature === renderJournal.signature) return;
    renderJournal.signature = signature;
    list.textContent = '';
    $('journal-empty').hidden = entries.length > 0;
    entries.forEach(function (entry) {
      var li = document.createElement('li');
      if (entry.offline) li.classList.add('offline');
      if (entry.failed) li.classList.add('failed');
      li.appendChild(cell('seq', entry.seq + '.'));
      li.appendChild(cell('letter', entry.letter));
      var name = cell('name', entry.name);
      var small = document.createElement('small');
      small.textContent = 'код: ' + entry.code;
      name.appendChild(small);
      li.appendChild(name);
      li.appendChild(cell('qty', entry.quantityText));
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '✕';
      remove.title = 'Удалить из документа';
      remove.tabIndex = -1;
      remove.addEventListener('click', function () {
        confirmRemove(entry);
      });
      li.appendChild(remove);
      list.appendChild(li);
    });
  }

  function cell(cls, text) {
    var span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    return span;
  }

  /** Команда, меняющая состояние: подсветка «отправка», затем результат + звук. */
  function command(path, body, options) {
    options = options || {};
    inflight += 1;
    highlight('sending');
    $('progress').hidden = false;
    startPolling();
    return api('POST', path, body)
      .then(function (next) {
        inflight -= 1;
        render(next);
        if (!options.quiet) {
          var error = next.result && next.result.error;
          if (inflight === 0 || error) {
            highlight(error ? 'error' : next.result && next.result.neutral ? 'none' : 'success');
          }
          beep(error ? 'error' : 'success');
          if (!error && next.speech) speakAfterBeep(next.speech, next.speechSegments);
        } else if (inflight === 0) {
          highlight('none');
        }
        return next;
      })
      .catch(function (error) {
        inflight -= 1;
        if (error.state) render(error.state);
        renderResult({ kind: 'error', message: error.message, error: true });
        highlight('error');
        beep('error');
        if (error.status === 401) toast('Сессия устарела — перезапустите приложение');
      })
      .then(function (next) {
        if (inflight === 0) {
          $('progress').hidden = !(state && state.syncing);
          if (!(state && state.syncing)) stopPolling();
        }
        return next;
      });
  }

  /** Отложенная реплика: таймер помним, чтобы новый скан мог её снять. */
  var speakTimer = null;

  /**
   * Оборвать озвучку: снимает отложенную фразу и просит воркер замолчать.
   * Нужно, когда новый код отсканирован, а озвучивать по нему нечего —
   * иначе старое название договаривается до конца.
   */
  function stopSpeech() {
    if (speakTimer) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    api('POST', '/api/voice/stop', {}).catch(function () {
      /* голос не обязателен */
    });
  }

  /** Голосовая подсказка — после сигнала успеха (≈0,2 с), чтобы не наложиться на него. */
  function speakAfterBeep(text, segments) {
    // Новая реплика обрывает предыдущую — это делает воркер по новой строке.
    if (speakTimer) clearTimeout(speakTimer);
    speakTimer = setTimeout(function () {
      speakTimer = null;
      var body = segments && segments.length ? { text: text, segments: segments } : { text: text };
      api('POST', '/api/voice/say', body).catch(function () {
        /* голос не обязателен */
      });
    }, 200);
  }

  function submit(code, quantity) {
    if (!state || !state.started) return;
    // Скан или ручной ввод кода — сразу гасим предыдущую фразу, не дожидаясь ответа сервера.
    stopSpeech();
    beep('scan');
    // Документ фиксируется в момент ввода: позиция уйдёт туда, куда её сканировали,
    // даже если она ещё в очереди, а документ уже переключили.
    command('/api/scan', { code: code, quantity: quantity, docType: state.docType });
  }

  function setDocType(type) {
    if (!state || !state.docs[type]) return;
    api('POST', '/api/doctype', { type: type })
      .then(render)
      .catch(function (error) {
        renderResult({ kind: 'error', message: error.message, error: true });
      })
      .then(focusCode);
  }

  function confirmDialog(title, text, okText) {
    return new Promise(function (resolve) {
      var dialog = $('confirm-dialog');
      $('confirm-title').textContent = title;
      $('confirm-text').textContent = text;
      $('confirm-ok').textContent = okText || 'OK';
      dialog.returnValue = '';
      dialog.addEventListener(
        'close',
        function () {
          resolve(dialog.returnValue === 'ok');
          focusCode();
        },
        { once: true },
      );
      dialog.showModal();
      $('confirm-ok').focus();
    });
  }

  function confirmRemove(entry) {
    var where = state.docs[entry.docType] ? state.docs[entry.docType].title.toLowerCase() : '';
    var text = entry.offline
      ? 'Снять с очереди неотправленную позицию «' + entry.name + '» × ' + entry.quantityText + '?'
      : 'Удалить из документа «' + where + '»: ' + entry.name + ' × ' + entry.quantityText + '?';
    confirmDialog('Удаление из документа', text, 'Удалить').then(function (ok) {
      if (ok) command('/api/remove', { seq: entry.seq });
    });
  }

  function clearJournal() {
    confirmDialog(
      'Очистка журнала',
      'Очистить журнал последних операций? Неотправленные офлайн-сканы (выделены жирным) будут удалены из памяти и не попадут в МойСклад. Документы в МойСклад не изменятся.',
      'Очистить',
    ).then(function (ok) {
      if (ok) command('/api/journal/clear', {});
    });
  }

  function toggleOffline() {
    var wanted = $('offline-toggle').checked;
    $('offline-toggle').checked = state ? state.offline : false; // пока сервер не подтвердит
    command('/api/mode', { mode: wanted ? 'offline' : 'online' }).then(focusCode);
  }

  /**
   * Гибрид: один раз качаем остатки, дальше скан идёт по локальной копии,
   * а очередь и сверка остатков работают в фоне. Выключение возвращает онлайн
   * и выгружает остаток очереди — как обычное выключение офлайна.
   */
  function toggleHybrid() {
    var wanted = $('hybrid-toggle').checked;
    $('hybrid-toggle').checked = state ? state.mode === 'hybrid' : false;
    command('/api/mode', { mode: wanted ? 'hybrid' : 'online' }).then(focusCode);
  }

  function openExport() {
    api('GET', '/api/export').then(function (data) {
      if (data.empty) {
        toast(data.emptyMessage);
        return;
      }
      $('export-text').value = data.text;
      $('export-dialog').showModal();
      $('export-copy').focus();
    });
  }

  function copyExport() {
    var text = $('export-text').value;
    var done = function () {
      toast('Скопировано в буфер обмена');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        fallbackCopy();
        done();
      });
    } else {
      fallbackCopy();
      done();
    }
  }

  function fallbackCopy() {
    var area = $('export-text');
    area.select();
    document.execCommand('copy');
  }

  function saveExport() {
    var blob = new Blob([$('export-text').value.replace(/\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    var stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    a.href = URL.createObjectURL(blob);
    a.download = 'msklad-offline-' + stamp + '.txt';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  // ------------------------------------------------------------------ печать этикеток

  function labelStatus(text, kind) {
    var el = $('label-status');
    el.textContent = text;
    el.className = 'status ' + (kind || '');
  }

  function lookupLabel() {
    var code = $('label-code').value.trim();
    $('label-product').textContent = 'Поиск…';
    api('POST', '/api/label/lookup', { code: code })
      .then(function (p) {
        $('label-product').textContent = p.name + '\nКод: ' + p.code;
        $('label-count').focus();
        $('label-count').select();
      })
      .catch(function (error) {
        $('label-product').textContent = '';
        labelStatus(error.message, 'error');
        beep('error');
      });
  }

  function printLabel(event) {
    if (event) event.preventDefault();
    var button = $('label-print');
    button.disabled = true;
    labelStatus('Отправка на печать…');
    highlight('sending');
    api('POST', '/api/label/print', { code: $('label-code').value, count: $('label-count').value })
      .then(function (result) {
        labelStatus(result.message, 'ok');
        highlight('success');
        beep('success');
        $('label-code').value = '';
        $('label-count').value = '';
        $('label-product').textContent = '';
        $('label-code').focus();
      })
      .catch(function (error) {
        labelStatus(error.message, 'error');
        highlight('error');
        beep('error');
      })
      .then(function () {
        button.disabled = false;
      });
  }

  function openLabels(from) {
    labelsReturn = from;
    labelStatus('');
    show('labels');
  }

  // ------------------------------------------------------------------ события

  function bind() {
    $('settings-form').addEventListener('submit', onStart);
    // Сверка и озвучка применяются сразу: воркер TTS успевает загрузить модель до первого скана.
    var saveExtras = function () {
      updateExtras();
      api('POST', '/api/settings', settingsPayload())
        .then(renderExtrasStatus)
        .catch(function () {});
    };
    $('f-buh').addEventListener('change', saveExtras);
    $('f-buh-file').addEventListener('change', saveExtras);
    $('f-voice-python').addEventListener('change', saveExtras);
    $('f-voice-model').addEventListener('change', saveExtras);
    $('f-voice-speaker').addEventListener('change', saveExtras);
    $('f-voice-name-length').addEventListener('change', saveExtras);
    // Лимит журнала сохраняем сразу: его меняют, не закрывая экран настроек.
    $('f-journal-limit').addEventListener('change', saveExtras);
    // Момент снимка меняют перед загрузкой остатков — сохраняем сразу, экран настроек может быть закрыт.
    $('f-stock-moment').addEventListener('change', saveExtras);
    voiceBoxes().forEach(function (box) {
      box.addEventListener('change', saveExtras);
    });
    // Порядок, скорость и тексты маркеров сохраняем сразу: их меняют по одному полю,
    // и потерять набранное из-за незакрытой формы неудобно.
    orderInputs().forEach(function (input) {
      input.addEventListener('change', saveExtras);
    });
    rateInputs().forEach(function (input) {
      input.addEventListener('change', saveExtras);
    });
    speakerInputs().forEach(function (select) {
      select.addEventListener('change', saveExtras);
    });
    ['f-mark-match', 'f-mark-noarticle', 'f-mark-orphan'].forEach(function (id) {
      $(id).addEventListener('change', saveExtras);
    });
    $('open-labels').addEventListener('click', function () {
      api('POST', '/api/settings', settingsPayload()).then(function () {
        openLabels('settings');
      });
    });
    $('back-button').addEventListener('click', function () {
      api('POST', '/api/stop', {}).then(function (next) {
        state = next;
        fillSettings(next.settings);
        show('settings');
      });
    });
    $('label-button').addEventListener('click', function () {
      openLabels('work');
    });
    $('labels-back').addEventListener('click', function () {
      show(labelsReturn);
    });

    Array.prototype.forEach.call(document.querySelectorAll('#doc-group button'), function (b) {
      b.tabIndex = -1;
      b.addEventListener('click', function () {
        setDocType(b.getAttribute('data-doc'));
      });
    });

    $('offline-toggle').addEventListener('change', toggleOffline);
    var hybridToggle = $('hybrid-toggle');
    if (hybridToggle) hybridToggle.addEventListener('change', toggleHybrid);
    var alertsClose = $('alerts-close');
    if (alertsClose) {
      alertsClose.addEventListener('click', function () {
        api('POST', '/api/alerts/clear', {})
          .then(render)
          .catch(function () {
            /* скрыть предупреждения — не критичная операция */
          });
      });
    }
    $('sync-button').addEventListener('click', function () {
      command('/api/sync', {}).then(focusCode);
    });
    $('export-button').addEventListener('click', openExport);
    $('export-copy').addEventListener('click', copyExport);
    $('export-save').addEventListener('click', saveExport);
    $('export-dialog').addEventListener('close', focusCode);
    // Окно остатков склада: элементы обязательны, но если разметка разъедется с кодом,
    // интерфейс не должен падать целиком (в 1.2.2 падал — окно открывалось пустым).
    var stockFilter = $('stock-filter');
    var stockClose = $('stock-close');
    var stockDialog = $('stock-dialog');
    if (stockFilter) stockFilter.addEventListener('input', renderStockList);
    if (stockClose) stockClose.addEventListener('click', closeStock);
    if (stockDialog) stockDialog.addEventListener('close', focusCode);
    $('doc-stores').addEventListener('click', function (e) {
      var link = e.target.closest ? e.target.closest('.store-link') : null;
      if (link && state && state.offline) openStock(link.getAttribute('data-side'));
    });
    $('clear-journal').addEventListener('click', clearJournal);

    // Форма ввода: Enter/Tab разбирает scanner.js, кнопка «Ввод» — тот же путь, что Enter.
    $('scan-form').addEventListener('submit', function (e) {
      e.preventDefault();
    });
    var scanner = window.MskladScanner.attach({
      code: $('code-input'),
      qty: $('qty-input'),
      onSubmit: submit,
      onError: function (message) {
        renderResult({ kind: 'error', message: message, error: true });
        highlight('error');
        beep('error');
      },
      accept: function (code) {
        return !(state && state.settings && state.settings.internalBarcodesOnly) || code.charAt(0) === '2';
      },
      isActive: function () {
        return screen === 'work';
      },
    });
    $('submit-button').addEventListener('click', function () {
      scanner.keydown('code', { key: 'Enter', preventDefault: function () {} });
    });

    // Метки клавиш документов F1–F3.
    document.addEventListener('keydown', function (e) {
      if (screen !== 'work' || document.querySelector('dialog[open]')) return;
      var map = { F1: 'MOVE', F2: 'SUPPLY', F3: 'LOSS' };
      if (map[e.key]) {
        e.preventDefault();
        setDocType(map[e.key]);
      }
    });

    // Печать этикеток: Enter в коде — поиск, Enter в количестве — печать.
    $('label-code').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && $('label-code').value.trim())) {
        e.preventDefault();
        lookupLabel();
      }
    });
    $('label-lookup').addEventListener('click', lookupLabel);
    $('label-form').addEventListener('submit', printLabel);

    // Возврат фокуса в поле кода, когда окно снова активно.
    window.addEventListener('focus', focusCode);
  }

  function init() {
    try {
      fillSpeakerOptions();
      bind();
    } catch (error) {
      // Все экраны в разметке скрыты, показывает их show(). Раньше исключение в bind()
      // оставляло окно Electron пустым без единого сообщения — теперь причина на экране.
      document.body.textContent =
        'Не удалось отрисовать интерфейс: ' + (error && error.message ? error.message : String(error));
      return;
    }
    Promise.all([api('GET', '/api/info'), api('GET', '/api/state')])
      .then(function (results) {
        info = results[0];
        $('version').textContent = 'версия ' + info.version;
        $('data-dir').textContent =
          'Данные: ' + info.dataDir + (info.fallbackDataDir ? ' (рядом с EXE запись недоступна)' : '');
        render(results[1]);
        fillSettings(results[1].settings);
        show(results[1].started ? 'work' : 'settings');
      })
      .catch(function (error) {
        document.body.textContent = 'Нет связи со встроенным сервером: ' + error.message;
      });
  }

  init();
})();
