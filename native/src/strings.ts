// Строки, которых нет в общем словаре браузера (src/i18n/ru.ts): заголовки нативных кнопок,
// бейдж демо, подписи скрытых настроек, камеры. Остальные подписи берутся из src/i18n/ru.ts без копирования.
// Структура повторяет ru.ts, чтобы позже добавить en частичным словарём, как в src/i18n/en.ts.

import { ru } from '../../src/i18n/ru';

export const nativeRu = {
  app: {
    /** Отображаемое имя приложения (как заголовок веб-шапки, src/i18n/ru.ts app.title); id пакета прежний. */
    title: ru.app.title,
    subtitle: ru.app.subtitle,
  },
  /** Бейджи в шапке — только у демо разработчика (XOP_DEV=demo): данные автомобиля бейджа не имеют. */
  badge: {
    demo: 'ДЕМО',
    paused: 'ПАУЗА',
  },
  /** Кнопки на странице (G.button, только когда kit сам ведёт экран). */
  buttons: {
    newSession: 'Сброс',
  },
  /** Подписи скрытых настроек app.json (в интерфейсе не показываются; значения ведёт приложение). */
  settings: {
    dataSource: 'Источник данных',
    dataDemo: 'Демо (смоделированные данные)',
    dataVehicle: 'Автомобиль (только чтение)',
    scenario: 'Сценарий демо',
    layout: 'Раскладка экрана',
    layoutFull: 'Весь экран',
    layoutStandard: 'Стандартная',
    renderer: 'Отрисовка',
    rendererAuto: 'GPU (по умолчанию)',
    rendererSoftware: 'Программная',
  },
  /** Величины диагностического чтения, смысл которых отличается от доменных сигналов. */
  extra: {
    brakeCircuit1: 'Тормоз, контур 1',
    brakeCircuit2: 'Контур 2',
    rideHeightSensor: 'Датчик высоты',
    sensorHeightDeltas: 'Разницы датчиков',
    brakeTmc: 'Давление ГТЦ',
    brakeSystem: 'Давление системы',
    /** Отклонение колеса от опорной скорости DSC — оценка, не физическое проскальзывание. */
    wheelDelta: 'К опорной, оценка',
    maxWheelDelta: 'Макс. отклонение',
    maxWheelDeltaPerWheel: 'Пики отклонений по колёсам',
    lockTitle: 'Задний дифференциал',
    lockTorque: 'Момент блокировки',
    lockTarget: 'Заданный момент',
    lockBlock: 'Блок',
    lockOil: 'Масло редуктора',
    lockPosition: 'Положение',
    lockIncrement: 'инкр.',
    lockSpeedDelta: 'Разн. оборотов',
    dscFdr: 'DSC',
    dtcDerived: 'DTC',
    hdcAvailable: 'HDC',
    driveMode: 'Режим движения',
    /** BDC D54D: статический тангаж корректора фар — кузов относительно осей, не к горизонту. */
    pitchVsAxles: 'Кузов к осям',
    fdr: { 0: 'недоступна', 1: 'полная', 3: 'расшир. проскальз.' } as Readonly<Record<number, string>>,
    dtc: { on: 'вкл', off: 'выкл' },
    hdc: { 0: 'недоступен', 1: 'доступен' } as Readonly<Record<number, string>>,
  },
  /** 0.2.0: вкладки и подписи экранов «Бездорожье», «Колёса», «Системы». */
  tabs: { offroad: 'Бездорожье', wheels: 'Колёса', systems: 'Системы', cameras: 'Камеры' },
  estimate: 'оценка',
  notCalibrated: 'без калибровки',
  offroad: {
    suspension: 'Подвеска',
    level: 'Уровень',
    fromNormal: 'от нормы, мм',
    needCalib: 'высоты — после калибровки («Системы»)',
    split: 'Момент по осям',
    front: 'Перед',
    rear: 'Зад',
    assists: 'Ассистенты',
    dsc: 'DSC',
    hdc: 'HDC',
    mode: 'Режим',
    slipping: 'буксует',
    braking: 'тормоз',
    legendSlip: 'буксует',
    legendBrake: 'подтормаживает электроника',
    legendBoth: 'мигает — оба сразу',
  },
  dscState: { on: 'ВКЛ', dtc: 'DTC', off: 'ВЫКЛ' },
  hdcState: { off: 'недоступен', standby: 'доступен', active: 'работает' } as Readonly<Record<string, string>>,
  levels: { loading: 'Погрузка −40', sport: 'Низкий −20', normal: 'Норма', high: 'Высокий +20', offroad: 'Бездорожье +40', dynamic: 'Динамичный', unknown: 'Неизвестно' } as Readonly<Record<string, string>>,
  wheels: {
    slip: 'Буксование',
    brake: 'Подтормаживание',
    brakeOn: 'да',
    brakeOff: 'нет',
    brakeDriver: 'тормозит водитель',
    tyres: 'Давление шин',
    diff: 'Задний дифференциал',
    lock: 'Блокировка',
    lockOil: 'Масло',
  },
  systems: {
    drive: 'Трансмиссия',
    temps: 'Температуры',
    diffOil: 'Масло редуктора',
    calib: 'Калибровка',
    calibHow: 'Ровная площадка, уровень подвески «Норма», машина стоит. Записывает нуль крена/тангажа и высоты подвески.',
    calibDo: 'Калибровать',
    calibReset: 'Сбросить',
    calibNone: 'Не выполнялась: крен/тангаж — от датчика без поправки, высот от нормы нет',
    calibAt: 'Выполнена',
    calibNoTouch: 'Кнопки доступны при касании экрана',
    tilt: 'наклон',
    heights: 'высоты',
  },
  /**
   * Почему касания нет (запасной путь: панель HMI «Далее»/«Назад»). Только в журнал приложения, не на экран.
   */
  input: {
    software: 'Касание недоступно: программная отрисовка (рендерера нет). Листания нет до его появления; выход — «Назад» HMI',
    upstream: 'Касание недоступно: рендерер без mgu-render/1. Листания нет; выход — «Назад» HMI',
    noTouch: 'Касание недоступно: рендерер не передаёт касания. Листание — контроллером iDrive по вкладкам, если он у приложения',
    standard: 'Стандартная раскладка: касание вкладок выключено. Листания нет; выход — «Назад» HMI',
    waiting: 'Подключение к рендереру… Листание вернётся с ним; выход — «Назад» HMI',
  },
  /**
   * Камеры: левая — передняя (крупно) — правая. Без свежего кадра — одна короткая подпись на вид; почему (нет
   * источника кадров, кадры встали, рендерер без видео) — в журнал и лист диагностики. Демо-снимки — только в демо
   * разработчика, с пометкой.
   */
  cameras: {
    names: { left: 'Левая', front: 'Передняя', right: 'Правая' },
    noFeed: 'Недоступно',
    /** Подсказка над крупным окном (касание или нажатие контроллера). */
    expand: 'Нажмите для увеличения',
    collapse: 'Вернуть три камеры',
    demo: 'ДЕМО',
  },
} as const;

export type NativeStrings = typeof nativeRu;

/** Словарь браузера + нативные строки; язык сборки фиксирован (build.py --language ru). */
export const T = { ...ru, native: nativeRu };
export type Dict = typeof T;

export const TAB_LABELS: readonly string[] = [nativeRu.tabs.offroad, nativeRu.tabs.wheels, nativeRu.tabs.systems, nativeRu.tabs.cameras];
