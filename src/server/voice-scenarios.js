'use strict';

/**
 * Сценарии озвучки: список, подписи и порядок по умолчанию.
 *
 * Один источник правды для сервера: `settings.js` чистит значения из формы,
 * `voice-hints.js` собирает фразу. Добавление сценария — правка этого файла и
 * ветки в `segmentFor`, а не поиск константы по трём модулям.
 *
 * Браузер серверные модули не видит, поэтому в `web/app.js` лежит копия подписей
 * (`VOICE_LABELS`); она должна совпадать с этим списком.
 */

/** Порядок в списке — порядок по умолчанию, когда номера не заданы. */
const VOICE_SCENARIOS = Object.freeze(['code', 'name', 'stock', 'mark']);

/** Подписи для интерфейса, логов и сообщений об ошибках. */
const VOICE_LABELS = Object.freeze({
  code: 'Код товара',
  name: 'Название товара',
  stock: 'Остаток на складе',
  mark: 'Сверка с БУ (маркер)',
});

/**
 * Голоса Silero v5_ru: один и тот же файл модели, разные спикеры. Пустое имя — голос
 * воркера (`--speaker`, по умолчанию baya), его и оставляем выбором по умолчанию.
 * Порядок — как в меню настроек: сначала женские, потом мужские.
 */
const VOICE_SPEAKERS = Object.freeze(['', 'baya', 'aidar', 'kseniya', 'xenia', 'eugene']);

/** Подписи голосов для интерфейса: по ним видно, мужской он или женский. */
const VOICE_SPEAKER_LABELS = Object.freeze({
  '': 'как в воркере (baya)',
  baya: 'baya — женский',
  aidar: 'aidar — мужской',
  kseniya: 'kseniya — женский',
  xenia: 'xenia — женский',
  eugene: 'eugene — мужской',
});

/**
 * Шаг номеров по умолчанию: 10, 20, 30, 40. С запасом, чтобы вставить пункт
 * между соседями (например 15), не перенумеровывая остальные.
 */
const ORDER_STEP = 10;
const ORDER_MIN = 1;
const ORDER_MAX = 99;

const DEFAULT_ORDER = Object.freeze({
  code: 10,
  name: 20,
  stock: 30,
  mark: 40,
});

module.exports = {
  VOICE_SCENARIOS,
  VOICE_LABELS,
  VOICE_SPEAKERS,
  VOICE_SPEAKER_LABELS,
  ORDER_STEP,
  ORDER_MIN,
  ORDER_MAX,
  DEFAULT_ORDER,
};
