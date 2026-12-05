// Планировщик чтения UDS: сначала идентификация каждого блока (22 F150), затем — только для опознанного варианта —
// записи с их периодами; неопознанный вариант читается раз в UNVERIFIED_PERIOD_MS только в диагностику.
// 0.2.1 — частота показываемых величин:
//  • опрашивается то, что на открытой вкладке; остальное — раз в OFFVIEW_PERIOD_MS (диагностика и быстрый возврат);
//  • записи одного блока, срок которых близок, читаются ОДНИМ запросом 0x22 с несколькими DID (до MAX_GROUP);
//    блок, который так не умеет (отказ, неполный/неверный ответ), переходит на меньшие группы и одиночные запросы;
//  • к разным блокам — до двух запросов в полёте (если транспорт это умеет); первый отказ «занят» или пропажа ответа
//    при параллельном запросе — навсегда (до перезапуска) обратно к последовательному опросу;
//  • бюджет канала растягивает периоды показываемых записей пропорционально (быстрые остаются быстрее медленных),
//    медленные — не дальше STRETCH_CAP_MS, чтобы не устаревать; если и этого мало — общий «пол» периода.
// Без экрана (скрыт/не на переднем плане) — ни одного запроса. stop() — цикл завершается, транспорт закрывается.

import type { ReadResult } from './tasu';
import { DIAGNOSTIC_PERIOD_MS, ECUS, recordsFor, UNVERIFIED_PERIOD_MS, type EcuKey, type EcuSpec, type RecordSpec, type Target } from './ecus';
import { decodeExact, hexBytes, identityHex, IDENT_DID, type DecodedRecord } from './records';

export interface ReadPort {
  readonly available: boolean;
  read(ecu: number, did: number): Promise<ReadResult>;
  /** Несколько DID одним запросом 0x22; ответ — байты после 0x62 (DID + данные подряд). */
  readMany?(ecu: number, dids: readonly number[]): Promise<ReadResult>;
  /** Транспорт принимает запросы к разным блокам одновременно (к одному — всегда по одному). */
  readonly concurrent?: boolean;
  readThrottle?(): Promise<ReadResult>;
  readonly throttleSource?: string;
  close(): void;
}

/** Значение для приложения: цель, значение (null — нет), причина, время, срок свежести, поле-источник. */
export interface UdsOutput {
  readonly target: Target;
  readonly value: number | null;
  /** true — «значения нет» (не опознан, не поддерживается), а не недопустимое значение. */
  readonly absent: boolean;
  readonly reason: string | null;
  /** Время ответа в шкале снимка/адаптера; одинаково для всех выходов одной записи. */
  readonly at: number;
  readonly staleMs: number;
  readonly field: string;
}
export type UdsSink = (o: UdsOutput) => void;

/** Журнал приложения (ctx.log): только переходы состояний, без повтора на каждое чтение. */
export interface UdsLog {
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
}
/** Предел строки журнала. Сырые байты — не больше 32 (hexBytes). */
const LOG_MAX = 240;

export const GAP_MS = 20;
export const REQUESTED_DATA_PERIOD_MS = 200;
// не отвечающий блок (не установлен / спит): после первых попыток — раз в 5 мин, каждая попытка держит шину до тайм-аута
const IDENT_BACKOFF_MS = [0, 5000, 10000, 20000, 40000, 60000, 120000, 300000];
/** Запись, которую блок отвергает (NRC), — реже: не забивать шину отказами. */
const REFUSED_PERIOD_MS = 30000;
/** Причина «нет данных» живёт столько, сколько её обновляют (идентификация повторяется). */
const ABSENT_STALE_MS = 120000;
/**
 * Доля времени канала для периодических записей (остальное — идентификации, повторы, чужие приложения TASU).
 * Канал последовательный (у каждого блока — один запрос за раз): если записи вместе просят больше, их периоды
 * растягиваются (см. budget()).
 */
export const BUS_TARGET = 0.9;
export const MAX_STALE_MS = 10000;
/**
 * Запас срока свежести на один чужой тайм-аут перед очередным чтением (шина последовательна: молчащий блок держит её
 * до ответа-тайм-аута 1,5 с + пауза). Без него значение «устаревало» бы из-за чужого блока при исправном своём.
 */
export const TIMEOUT_ALLOWANCE_MS = 2000;
/** Нет ответа на запись: повтор не раньше, чем через 2 с × 2^(подряд−1), не реже раза в 30 с. */
const TIMEOUT_BACKOFF_MS = 2000;
const TIMEOUT_MAX_MS = 30000;
/** Начальная оценка длительности одного запроса, мс (затем — скользящее среднее измеренных). */
const COST_START_MS = 300;
/** Записи вне открытой вкладки (их выходы на экране не показаны) — раз в столько, мс. */
export const OFFVIEW_PERIOD_MS = 8000;
/** Пропорциональное растяжение периода не дальше этого (иначе значение устареет между чтениями: 3 × P + запас ≤ 10 с). */
export const STRETCH_CAP_MS = 2600;
/** Наибольшее число DID в одном запросе. */
export const MAX_GROUP = 6;
/** Попутная запись: читается вместе с наступившей, если до её срока не больше этой доли её периода (1 — каждая
 * запись блока идёт в каждом групповом запросе: лишний DID стоит лишь несколько байт ответа). */
const GROUP_EARLY = 1;
/** Группа уменьшена из-за пропажи ответа — через столько снова пробуется полная (блок мог просто спать). */
const GROUP_REPROBE_MS = 120000;
/**
 * После тайм-аута столько не берутся «рискованные» запросы (повтор неудавшейся идентификации, запись на отсрочке):
 * два тайм-аута подряд не помещаются в запас срока свежести, и исправные значения мигали бы «устарело».
 */
const TIMEOUT_COOLDOWN_MS = 1000;
/** Запросов в полёте при параллельном опросе (к разным блокам). */
export const PARALLEL_LANES = 2;
/** Столько ответов, полученных при параллельном запросе, — и параллельность считается подтверждённой. */
const PARALLEL_CONFIRM = 40;

export type PollingView = 'offroad' | 'wheels' | 'systems' | 'cameras';
const VIEW_TARGETS: Record<PollingView, readonly string[]> = {
  offroad: ['imu.', 'wheelSpeed.', 'wheelDelta.', 'brakePressure.', 'rideHeightSensor.', 'ehcLevel', 'xdrive.', 'lmv.', 'dsc.', 'hdc.', 'driveMode', 'rearLock.state', 'rearLock.torqueNm'],
  wheels: ['wheelSpeed.', 'wheelDelta.', 'brakePressure.', 'rearLock.'],
  systems: ['temperature.gearboxC', 'driveMode', 'dsc.', 'hdc.', 'rearLock.', 'imu.', 'rideHeightSensor.'],
  cameras: [],
};

/** Параллельный опрос: пробуется, подтверждён или выключен (с причиной). */
export type ParallelState = 'off' | 'trial' | 'on';

/** Состояние канала для листа диагностики. */
export interface UdsBus {
  readonly costMs: number;
  readonly stretch: number;
  readonly floorMs: number;
  readonly parallel: ParallelState;
  readonly parallelNote: string | null;
  readonly overlapped: number;
}

export type IdentState = 'pending' | 'accepted' | 'unverified' | 'failed';

interface RecState {
  nextAt: number;
  /** Сколько раз пришла попутно в групповом ответе. */
  grouped: number;
  /** Нет ответа подряд (сброс при ответе). */
  timeouts: number;
  /** Измеренный промежуток между двумя последними ответами и наибольший за работу, мс. */
  intervalMs: number | null;
  maxIntervalMs: number;
  ok: number;
  failed: number;
  lastAt: number | null;
  lastRaw: string | null;
  lastError: string | null;
  last: DecodedRecord | null;
}

interface EcuState {
  readonly spec: EcuSpec;
  ident: IdentState;
  /** Наибольшее число DID в одном запросе к этому блоку сейчас (1 — только одиночные). */
  group: number;
  /** Почему группа меньше полной (для листа диагностики). */
  groupNote: string | null;
  /** Когда снова попробовать полную группу (после пропажи ответа), null — не пробовать. */
  groupProbeAt: number | null;
  /** DID, которые блок не вернул в групповом ответе: читаются только по одному. */
  readonly solo: Set<number>;
  /** Запрос к блоку в полёте. */
  busy: boolean;
  identity: string | null;
  identAttempts: number;
  nextIdentAt: number;
  identError: string | null;
  readonly recs: Map<number, RecState>;
}

export interface RecordDiagnostics {
  readonly did: string;
  readonly name: string;
  readonly ok: number;
  readonly failed: number;
  readonly lastAt: number | null;
  readonly lastRaw: string | null;
  readonly lastError: string | null;
  /** Ответов в составе группового запроса. */
  readonly grouped: number;
  /** Текущий период чтения с бюджетом шины, мс. */
  readonly periodMs: number;
  /** Измеренный промежуток между ответами: последний и наибольший, мс. */
  readonly intervalMs: number | null;
  readonly maxIntervalMs: number;
  /** Разбор по каталогу (у неопознанного блока — только кандидат, в сигналы не идёт). */
  readonly values: Readonly<Record<string, number | null>> | null;
}

export interface EcuDiagnostics {
  readonly key: EcuKey;
  /** DID в одном запросе сейчас и почему меньше полного. */
  readonly group: number;
  readonly groupNote: string | null;
  readonly addr: string;
  readonly name: string;
  readonly state: IdentState;
  readonly identity: string | null;
  readonly variant: string | null;
  readonly reason: string | null;
  readonly records: readonly RecordDiagnostics[];
}

const did4 = (d: number) => d.toString(16).toUpperCase().padStart(4, '0');
const resultText = (r: ReadResult): string => (r.kind === 'nrc' ? `NRC ${r.nrc.toString(16).toUpperCase()}` : r.kind === 'refused' ? `отказ: ${r.detail}` : r.kind === 'timeout' ? 'нет ответа' : r.kind);

type Job = { readonly ecu: EcuState; readonly recs: readonly RecordSpec[] };

export class UdsReader {
  private readonly ecus: EcuState[];
  private readonly log: UdsLog | null;
  /** Последняя записанная в журнал строка по ключу (блок / запись): повтор той же строки не пишется. */
  private readonly logged = new Map<string, string>();
  private running = false;
  private visible = false;
  private loop: Promise<void> | null = null;
  /** Скользящее среднее длительности запроса вместе с паузой, мс. */
  private costMs = COST_START_MS;
  /** Множитель периодов показываемых записей (≥ 1; не дальше STRETCH_CAP_MS) по бюджету канала. */
  private stretch = 1;
  /** Общий наименьший период показываемых записей, если растяжения мало, мс (0 — не ограничивает). */
  private floorMs = 0;
  private view: PollingView | null = null;
  private parallel: ParallelState;
  private parallelNote: string | null = null;
  /** Ответов, полученных, пока в полёте был ещё один запрос. */
  private overlapped = 0;
  private inFlight = 0;
  private lastTimeoutAt = -Infinity;

  constructor(
    private readonly port: ReadPort,
    private readonly now: () => number,
    private readonly sink: UdsSink,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    opts: { readonly specs?: readonly EcuSpec[]; readonly log?: UdsLog; readonly parallel?: boolean } = {},
  ) {
    const specs = opts.specs ?? ECUS;
    this.log = opts.log ?? null;
    const group = port.readMany ? MAX_GROUP : 1;
    this.ecus = specs.filter((spec) => !spec.standardThrottle || !!port.readThrottle).map((spec) => ({
      spec, ident: (spec.standardThrottle ? 'accepted' : 'pending') as IdentState, identity: null, identAttempts: 0, nextIdentAt: 0, identError: null,
      recs: new Map(), group: spec.standardThrottle ? 1 : group, groupNote: port.readMany ? null : 'транспорт без группового чтения', groupProbeAt: null, solo: new Set<number>(), busy: false,
    }));
    this.parallel = port.concurrent && opts.parallel !== false ? 'trial' : 'off';
    if (this.parallel === 'off') this.parallelNote = port.concurrent ? 'выключен' : 'транспорт последовательный';
  }

  /** Экран приложения виден: только тогда идут запросы. */
  setVisible(v: boolean): void {
    this.visible = v;
  }

  setView(view: PollingView): void {
    if (this.view === view) return;
    this.view = view;
    this.budget();
    const now = this.now();
    for (const e of this.ecus) {
      if (e.ident !== 'accepted') continue;
      for (const rec of recordsFor(e.spec, e.identity)) {
        const st = e.recs.get(rec.schema.did);
        if (!st || st.lastError || rec.diagnosticOnly) continue;
        // Возврат на вкладку ускоряет ближайшее чтение, но быстрое листание не обходит базовый период.
        if (this.inView(rec)) st.nextAt = Math.min(st.nextAt, Math.max(now, (st.lastAt ?? 0) + rec.periodMs));
        // Ушедшая с экрана запись — не раньше своего нового (редкого) срока.
        else st.nextAt = Math.max(st.nextAt, (st.lastAt ?? now) + this.periodOf(e, rec));
      }
    }
  }

  private inView(rec: RecordSpec): boolean {
    // Записи состояния/калибровки без выходов нужны для пригодности основных измерений.
    return this.view === null || !rec.outputs.length || rec.outputs.some((o) =>
      VIEW_TARGETS[this.view!].some((prefix) => o.target.id === prefix || (prefix.endsWith('.') && o.target.id.startsWith(prefix))));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  stop(): Promise<void> {
    this.running = false;
    this.port.close();
    return this.loop ? this.loop.then(() => undefined, () => undefined) : Promise.resolve();
  }

  private lanes(): number {
    return this.parallel === 'off' ? 1 : PARALLEL_LANES;
  }

  private async run(): Promise<void> {
    const flying = new Set<Promise<void>>();
    while (this.running) {
      if (!this.visible || !this.port.available) {
        if (flying.size) await Promise.race(flying);
        else await this.sleep(250);
        continue;
      }
      while (this.running && flying.size < this.lanes()) {
        const job = this.next(this.now());
        if (!job) break;
        const p: Promise<void> = this.exec(job).then(() => undefined, () => undefined).then(() => { flying.delete(p); });
        flying.add(p);
      }
      if (flying.size >= this.lanes()) await Promise.race(flying);
      await this.sleep(GAP_MS);
    }
    await Promise.all(Array.from(flying));
  }

  /** Один запрос (последовательно), если какой-то срок наступил. true — запрос был. */
  async step(): Promise<boolean> {
    const job = this.next(this.now());
    if (!job) return false;
    await this.exec(job);
    return true;
  }

  private async exec(job: Job): Promise<void> {
    const e = job.ecu;
    e.busy = true;
    const overlap = this.inFlight > 0;
    this.inFlight++;
    const started = this.now();
    let r: ReadResult;
    try {
      r = e.spec.standardThrottle ? await this.port.readThrottle!()
        : !job.recs.length ? await this.port.read(e.spec.addr, IDENT_DID)
          : job.recs.length === 1 ? await this.port.read(e.spec.addr, job.recs[0].schema.did)
            : await this.port.readMany!(e.spec.addr, job.recs.map((x) => x.schema.did));
    } catch (err) {
      r = { kind: 'refused', detail: String(err).slice(0, 80) };
    } finally {
      this.inFlight--;
      e.busy = false;
    }
    // измеренная стоимость ОТВЕЧЕННОГО запроса (с паузой) — для бюджета шины; тайм-ауты учитываются отсрочкой, не здесь
    if (r.kind === 'ok' || r.kind === 'nrc') this.costMs = this.costMs * 0.8 + (Math.max(0, this.now() - started) + GAP_MS) * 0.2;
    if (r.kind === 'timeout') this.lastTimeoutAt = this.now();
    if (!this.running && r.kind === 'closed') return;
    if (this.parallelFailed(job, r, overlap || this.inFlight > 0)) return;
    if (!job.recs.length) this.onIdent(e, r);
    else if (job.recs.length === 1) this.onRecord(e, job.recs[0], r);
    else this.onGroup(e, job.recs, r);
  }

  /**
   * Параллельный запрос не удался (транспорт «занят», отказ без адреса, пропажа ответа записи, которая раньше
   * отвечала): параллельность выключается до перезапуска, запрос считается непосланным (срок остаётся — повтор сразу).
   */
  private parallelFailed(job: Job, r: ReadResult, overlap: boolean): boolean {
    if (this.parallel === 'off') return false;
    if (r.kind === 'ok' && overlap && this.parallel === 'trial' && ++this.overlapped >= PARALLEL_CONFIRM) {
      this.parallel = 'on';
      this.note('parallel', 'info', `uds: parallel requests confirmed (${this.overlapped} overlapped replies)`);
    }
    if (!overlap) return false;
    const answeredBefore = job.recs.length > 0 && job.recs.some((x) => (job.ecu.recs.get(x.schema.did)?.ok ?? 0) > 0);
    const why = r.kind === 'refused' && r.busy ? `транспорт занят (${r.detail})` : r.kind === 'timeout' && answeredBefore && this.parallel === 'trial' ? `нет ответа ${job.ecu.spec.key} при параллельном запросе` : null;
    if (!why) return false;
    this.parallel = 'off';
    this.parallelNote = why;
    this.note('parallel', 'warn', `uds: parallel requests off — ${why}`);
    return r.kind === 'refused';
  }

  /** Базовый период записи без бюджета: неопознанный блок / только диагностика / вне вкладки / свой. */
  private basePeriod(e: EcuState, rec: RecordSpec): number {
    const normal = e.ident !== 'accepted' ? UNVERIFIED_PERIOD_MS
      : rec.diagnosticOnly ? Math.max(rec.periodMs, DIAGNOSTIC_PERIOD_MS)
      : !this.inView(rec) ? Math.max(rec.periodMs, OFFVIEW_PERIOD_MS)
      // показываемые записи — со своим периодом, но не чаще REQUESTED_DATA_PERIOD_MS
      : Math.max(rec.outputs.length ? REQUESTED_DATA_PERIOD_MS : 0, rec.periodMs);
    const st = e.recs.get(rec.schema.did);
    // Отвергнутый DID / несовместимый формат уже читается редко. Нельзя резервировать для него
    // исходный быстрый период: на G07 отказ D8EC замедлял все исправные показания.
    return st && st.lastError && st.timeouts === 0 ? Math.max(normal, REFUSED_PERIOD_MS) : normal;
  }

  /** Запись растягивается бюджетом: показываемая, опознанного блока, на открытой вкладке, без ошибки. */
  private scaled(e: EcuState, rec: RecordSpec): boolean {
    const st = e.recs.get(rec.schema.did);
    return e.ident === 'accepted' && !rec.diagnosticOnly && this.inView(rec) && !(st && st.lastError && st.timeouts === 0);
  }

  private stretched(base: number, stretch: number, floor: number): number {
    return Math.max(base, Math.min(base * stretch, Math.max(base, STRETCH_CAP_MS)), floor);
  }

  /** Период с бюджетом канала. */
  periodOf(e: EcuState, rec: RecordSpec): number {
    const base = this.basePeriod(e, rec);
    return this.scaled(e, rec) ? this.stretched(base, this.stretch, this.floorMs) : base;
  }

  /** Запись может идти в групповом запросе. */
  private groupable(e: EcuState, rec: RecordSpec): boolean {
    const st = e.recs.get(rec.schema.did);
    return e.ident === 'accepted' && !e.spec.standardThrottle && rec.schema.length > 0 && !e.solo.has(rec.schema.did) && !(st && (st.lastError || st.timeouts > 0));
  }

  /**
   * Бюджет: доля канала, которую просят записи, ≤ BUS_TARGET × число запросов в полёте (и ≤ BUS_TARGET у каждого
   * блока — к нему всегда по одному). Записи одного блока в группе стоят как один запрос с частотой самой быстрой.
   * Сначала периоды растягиваются пропорционально (до STRETCH_CAP_MS), затем — общий «пол» периода.
   */
  private budget(): void {
    const fixedByEcu = new Map<EcuState, number>();
    let fixed = 0;
    const live: { e: EcuState; scaled: { base: number; grouped: boolean }[] }[] = [];
    for (const e of this.ecus) {
      if (e.ident === 'pending' || e.ident === 'failed') continue;
      const scaled: { base: number; grouped: boolean }[] = [];
      let f = 0;
      for (const rec of recordsFor(e.spec, e.identity)) {
        const st = e.recs.get(rec.schema.did);
        if (st && st.timeouts > 0) continue; // молчащая запись — на отсрочке, шину почти не занимает
        const base = this.basePeriod(e, rec);
        if (this.scaled(e, rec)) scaled.push({ base, grouped: e.group > 1 && this.groupable(e, rec) });
        else f += this.costMs / base;
      }
      fixedByEcu.set(e, f);
      fixed += f;
      if (scaled.length) live.push({ e, scaled });
    }
    const lanes = this.lanes();
    const room = Math.max(0.05, BUS_TARGET * lanes - fixed);
    const ecuLoad = (x: { e: EcuState; scaled: { base: number; grouped: boolean }[] }, stretch: number, floor: number): number => {
      let rate = 0;
      let gSum = 0;
      let gMin = Infinity;
      let gN = 0;
      for (const r of x.scaled) {
        const p = this.stretched(r.base, stretch, floor);
        if (r.grouped) { gSum += 1 / p; gMin = Math.min(gMin, p); gN++; } else rate += 1 / p;
      }
      if (gN) rate += gN === 1 ? gSum : Math.max(1 / gMin, gSum / Math.min(x.e.group, gN));
      return this.costMs * rate;
    };
    const fits = (stretch: number, floor: number): boolean => {
      let total = 0;
      for (const x of live) {
        const l = ecuLoad(x, stretch, floor);
        if (l > Math.max(0.05, BUS_TARGET - (fixedByEcu.get(x.e) ?? 0))) return false;
        total += l;
      }
      return total <= room;
    };
    this.stretch = 1;
    this.floorMs = 0;
    if (fits(1, 0)) return;
    const MAX_STRETCH = 1000;
    if (fits(MAX_STRETCH, 0)) {
      let lo = 1;
      let hi = MAX_STRETCH;
      for (let i = 0; i < 30; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid, 0)) hi = mid;
        else lo = mid;
      }
      this.stretch = hi;
      return;
    }
    this.stretch = MAX_STRETCH;
    let lo = 0;
    let hi = 120000;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (fits(MAX_STRETCH, mid)) hi = mid;
      else lo = mid;
    }
    this.floorMs = hi;
  }

  /** Срок свежести выхода записи: как в схеме, растянутый вместе с периодом, но не больше MAX_STALE_MS. */
  private staleOf(e: EcuState, rec: RecordSpec): number {
    const period = this.periodOf(e, rec);
    return Math.max(rec.staleMs, Math.min(3 * period + TIMEOUT_ALLOWANCE_MS, MAX_STALE_MS));
  }

  /** Наступившая идентификация — раньше любой записи (сначала понять, какой это блок); затем самая просроченная запись. */
  private next(t: number): Job | null {
    this.budget();
    let best: { ecu: EcuState; rec: RecordSpec | null; due: number } | null = null;
    // первая идентификация — раньше всего (сначала понять, какой это блок)
    for (const e of this.ecus) {
      if (!e.busy && e.ident === 'pending' && e.nextIdentAt <= t && (!best || e.nextIdentAt < best.due)) best = { ecu: e, rec: null, due: e.nextIdentAt };
    }
    if (best) return { ecu: best.ecu, recs: [] };
    // повтор неудавшейся идентификации — наравне с записями по сроку (не вперёд всех: молчащий блок держит шину до
    // тайм-аута, а показываемые записи уже идут)
    const cooling = t - this.lastTimeoutAt < TIMEOUT_COOLDOWN_MS;
    for (const e of this.ecus) {
      if (!cooling && !e.busy && e.ident === 'failed' && e.nextIdentAt <= t && (!best || e.nextIdentAt < best.due)) best = { ecu: e, rec: null, due: e.nextIdentAt };
    }
    for (const e of this.ecus) {
      if (e.busy || e.ident === 'pending' || e.ident === 'failed') continue;
      for (const rec of recordsFor(e.spec, e.identity)) {
        const st = this.rec(e, rec);
        if (cooling && st.timeouts > 0) continue;
        if (st.nextAt <= t && (!best || st.nextAt < best.due)) best = { ecu: e, rec, due: st.nextAt };
      }
    }
    if (!best) return null;
    if (!best.rec) return { ecu: best.ecu, recs: [] };
    return { ecu: best.ecu, recs: this.companions(best.ecu, best.rec, t) };
  }

  /** Наступившая запись и попутные записи того же блока (их срок близок) — в один запрос, до e.group штук. */
  private companions(e: EcuState, first: RecordSpec, t: number): RecordSpec[] {
    if (e.groupProbeAt !== null && t >= e.groupProbeAt) {
      e.group = MAX_GROUP;
      e.groupProbeAt = null;
      e.groupNote = null;
    }
    if (e.group <= 1 || !this.groupable(e, first)) return [first];
    const more = recordsFor(e.spec, e.identity)
      .filter((rec) => rec !== first && this.groupable(e, rec))
      .map((rec) => ({ rec, at: this.rec(e, rec).nextAt, early: GROUP_EARLY * this.periodOf(e, rec) }))
      .filter((x) => x.at <= t + x.early)
      .sort((x, y) => x.at - y.at)
      .slice(0, e.group - 1)
      .map((x) => x.rec);
    return [first, ...more];
  }

  /** Групповой ответ: разбор по длинам схем; блок, который так не умеет, переходит на меньшие группы. */
  private onGroup(e: EcuState, recs: readonly RecordSpec[], r: ReadResult): void {
    const t = this.now();
    const shrink = (why: string, probe: boolean) => {
      e.group = Math.max(1, Math.floor(e.group / 2));
      e.groupNote = why;
      e.groupProbeAt = probe ? t + GROUP_REPROBE_MS : null;
      this.note(`${e.spec.key}:group`, 'warn', `uds ${e.spec.key}: multi-DID read ${why} -> up to ${e.group} DID per request`);
    };
    if (r.kind === 'closed') return;
    if (r.kind === 'refused') {
      // транспорт отказал — как у одиночного запроса: повтор через период, значения устареют сами
      for (const rec of recs) this.rec(e, rec).nextAt = t + this.periodOf(e, rec);
      return;
    }
    if (r.kind === 'timeout') return shrink('нет ответа', true);
    if (r.kind === 'nrc') return shrink(`NRC ${r.nrc.toString(16).toUpperCase()}`, false);
    const parts = new Map<number, number[]>();
    const p = r.payload;
    let i = 0;
    while (i < p.length) {
      const did = i + 1 < p.length ? (p[i] << 8) | p[i + 1] : -1;
      const rec = recs.find((x) => x.schema.did === did);
      if (!rec || parts.has(did) || i + 2 + rec.schema.length > p.length) return shrink(`неразборчивый ответ (${hexBytes(p.slice(0, 32))})`, false);
      parts.set(did, p.slice(i + 2, i + 2 + rec.schema.length) as number[]);
      i += 2 + rec.schema.length;
    }
    // сначала записи без выходов (состояния, нужные для пригодности), затем остальные
    const order = recs.slice().sort((a, b) => (a.outputs.length ? 1 : 0) - (b.outputs.length ? 1 : 0));
    for (const rec of order) {
      const part = parts.get(rec.schema.did);
      if (!part) {
        // блок не вернул этот DID в группе — дальше только по одному (срок остаётся: прочитается следующим)
        e.solo.add(rec.schema.did);
        continue;
      }
      this.rec(e, rec).grouped++;
      this.onRecord(e, rec, { kind: 'ok', payload: part });
    }
  }

  private rec(e: EcuState, rec: RecordSpec): RecState {
    let st = e.recs.get(rec.schema.did);
    if (!st) {
      st = { nextAt: 0, grouped: 0, timeouts: 0, intervalMs: null, maxIntervalMs: 0, ok: 0, failed: 0, lastAt: null, lastRaw: null, lastError: null, last: null };
      e.recs.set(rec.schema.did, st);
    }
    return st;
  }

  private onIdent(e: EcuState, r: ReadResult): void {
    const t = this.now();
    e.identAttempts++;
    if (r.kind === 'ok' && r.payload.length > 0 && r.payload.length <= 8) {
      e.identity = identityHex(r.payload);
      e.identError = null;
      e.ident = e.spec.identities[e.identity] ? 'accepted' : 'unverified';
      this.note(e.spec.key, 'info', `uds ${e.spec.key} 0x${e.spec.addr.toString(16)}: F150 ${e.identity} -> ${e.ident === 'accepted' ? `accepted (${e.spec.identities[e.identity]})` : 'unverified variant: values diagnostics-only'}`);
      if (e.ident === 'unverified') this.absentAll(e, `${e.spec.name}: вариант ${e.identity} не из проверенных`, t);
      return;
    }
    e.ident = 'failed';
    e.identError = r.kind === 'ok' ? `ответ F150 длиной ${r.payload.length}` : resultText(r);
    e.nextIdentAt = t + IDENT_BACKOFF_MS[Math.min(e.identAttempts, IDENT_BACKOFF_MS.length - 1)];
    this.note(e.spec.key, 'warn', `uds ${e.spec.key} 0x${e.spec.addr.toString(16)}: identification failed: ${e.identError}`);
    this.absentAll(e, `${e.spec.name}: не опознан (${e.identError})`, t);
  }

  /** Строка в журнал, только если для этого ключа она другая, чем в прошлый раз. */
  private note(key: string, level: 'info' | 'warn', msg: string): void {
    if (!this.log || this.logged.get(key) === msg) return;
    this.logged.set(key, msg);
    const line = msg.length > LOG_MAX ? `${msg.slice(0, LOG_MAX - 1)}…` : msg;
    if (level === 'warn') this.log.warn(line);
    else this.log.info(line);
  }

  /** Состояние записи для журнала: «ok» (первый ответ / восстановление — с сырыми байтами) или текст ошибки. */
  private noteRecord(e: EcuState, rec: RecordSpec, st: RecState, error: string | null, d: DecodedRecord | null): void {
    const key = `${e.spec.key}:${did4(rec.schema.did)}`;
    const head = `uds ${e.spec.key} ${did4(rec.schema.did)}`;
    if (error) return this.note(key, 'warn', `${head}: ${error}${st.lastRaw && error.indexOf('длина') >= 0 ? ` raw ${st.lastRaw}` : ''}`);
    // «ok» — один раз до следующей ошибки; у неопознанного блока — с разбором-кандидатом (для сверки по журналу)
    if (this.logged.get(key)?.indexOf(`${head}: ok`) === 0) return;
    const vals = d && e.ident !== 'accepted' ? ` candidate ${Object.keys(d.values).map((k) => `${k}=${d.values[k]}`).join(' ')}` : '';
    this.note(key, 'info', `${head}: ok raw ${st.lastRaw}${vals}`);
  }

  private absentAll(e: EcuState, reason: string, at: number): void {
    for (const rec of recordsFor(e.spec, e.identity))
      for (const o of rec.outputs) this.sink({ target: o.target, value: null, absent: true, reason, at, staleMs: ABSENT_STALE_MS, field: this.field(e, rec) });
  }

  private field(e: EcuState, rec: RecordSpec): string {
    return e.spec.standardThrottle ? (this.port.throttleSource ?? 'DME F411 / OBD 01/11') : `UDS ${e.spec.key} ${did4(rec.schema.did)}`;
  }

  private onRecord(e: EcuState, rec: RecordSpec, r: ReadResult): void {
    const t = this.now();
    const st = this.rec(e, rec);
    /** Срок, к которому было назначено это чтение (до ответа). */
    const due = st.nextAt;
    const accepted = e.ident === 'accepted';
    const period = this.periodOf(e, rec);
    const staleMs = this.staleOf(e, rec);
    st.nextAt = t + period;
    if (r.kind === 'timeout') {
      // молчащая запись не должна занимать шину каждый период (каждый тайм-аут — до 1,5…4 с)
      st.timeouts++;
      st.nextAt = t + Math.max(period, Math.min(TIMEOUT_MAX_MS, TIMEOUT_BACKOFF_MS * 2 ** (st.timeouts - 1)));
    } else st.timeouts = 0;
    if (r.kind !== 'ok') {
      st.failed++;
      st.lastError = resultText(r);
      this.noteRecord(e, rec, st, st.lastError, null);
      if (r.kind === 'nrc') {
        st.nextAt = t + Math.max(period, REFUSED_PERIOD_MS);
        if (accepted) for (const o of rec.outputs) this.sink({ target: o.target, value: null, absent: true, reason: `${e.spec.name} ${did4(rec.schema.did)}: ${st.lastError}`, at: t, staleMs: ABSENT_STALE_MS, field: this.field(e, rec) });
      }
      // нет ответа / отказ транспорта — не отсчёт: прежнее значение устареет само
      return;
    }
    st.lastRaw = hexBytes(r.payload);
    const d = decodeExact(rec.schema, r.payload);
    if (!d.ok) {
      st.failed++;
      st.lastError = d.error;
      st.last = null;
      st.nextAt = t + Math.max(period, REFUSED_PERIOD_MS);
      this.noteRecord(e, rec, st, d.error, null);
      if (accepted) for (const o of rec.outputs) this.sink({ target: o.target, value: null, absent: false, reason: `${did4(rec.schema.did)}: ${d.error}`, at: t, staleMs, field: this.field(e, rec) });
      return;
    }
    st.ok++;
    if (st.lastAt !== null) {
      st.intervalMs = t - st.lastAt;
      st.maxIntervalMs = Math.max(st.maxIntervalMs, st.intervalMs);
    }
    st.lastAt = t;
    st.lastError = null;
    st.last = d.rec;
    // После восстановления больше не держать отсрочку ошибки.
    this.budget();
    // Следующий срок — от назначенного (ожидание очереди и время ответа не удлиняют промежуток сверх периода),
    // но не раньше, чем через полпериода после ответа (опоздавшая запись не читается очередью подряд).
    // Прочитанная попутно раньше срока — от ответа.
    const next = this.periodOf(e, rec);
    st.nextAt = due <= t ? Math.max(due + next, t + next / 2) : t + next;
    this.noteRecord(e, rec, st, null, d.rec);
    if (!accepted) return;
    const others = (did: number) => {
      const o = e.recs.get(did);
      const spec = recordsFor(e.spec, e.identity).find((x) => x.schema.did === did);
      return o && o.last && o.lastAt !== null && spec && t - o.lastAt <= this.staleOf(e, spec) ? o.last : null;
    };
    for (const o of rec.outputs) {
      const gate = rec.gate ? rec.gate(o.value, others) : null;
      const v = gate ? null : d.rec.values[o.value];
      const reason = gate ?? d.rec.reasons[o.value] ?? null;
      // «смысл не установлен» — нет данных (не ошибка); живёт столько же, сколько любая причина «нет данных»
      const unknown = !gate && !!(d.rec.unknown && d.rec.unknown[o.value]);
      this.sink({ target: o.target, value: v === undefined ? null : v, absent: unknown, reason, at: t, staleMs: unknown ? ABSENT_STALE_MS : staleMs, field: this.field(e, rec) });
    }
  }

  /** Бюджет канала: измеренная стоимость запроса, растяжение периодов, общий «пол», параллельность. */
  bus(): UdsBus {
    return { costMs: Math.round(this.costMs), stretch: Math.round(this.stretch * 100) / 100, floorMs: Math.round(this.floorMs), parallel: this.parallel, parallelNote: this.parallelNote, overlapped: this.overlapped };
  }

  diagnostics(): EcuDiagnostics[] {
    return this.ecus.map((e) => ({
      key: e.spec.key,
      group: e.group,
      groupNote: e.groupNote,
      addr: `0x${e.spec.addr.toString(16).toUpperCase()}`,
      name: e.spec.name,
      state: e.ident,
      identity: e.identity,
      variant: e.identity ? e.spec.identities[e.identity] ?? null : null,
      reason:
        e.ident === 'failed'
          ? `идентификация: ${e.identError}`
          : e.ident === 'unverified'
            ? Object.keys(e.spec.identities).length
              ? `вариант ${e.identity} не из проверенных (${Object.keys(e.spec.identities).join(', ')}) — значения только в диагностике`
              : `вариант ${e.identity}: проверенных вариантов нет — значения только в диагностике`
            : e.ident === 'pending'
              ? 'ещё не опрошен'
              : null,
      records: recordsFor(e.spec, e.identity).map((rec) => {
        const st = e.recs.get(rec.schema.did);
        return {
          did: did4(rec.schema.did),
          name: rec.schema.name,
          ok: st ? st.ok : 0,
          failed: st ? st.failed : 0,
          lastAt: st ? st.lastAt : null,
          lastRaw: st ? st.lastRaw : null,
          lastError: st ? st.lastError : null,
          grouped: st ? st.grouped : 0,
          periodMs: Math.round(this.periodOf(e, rec)),
          intervalMs: st ? st.intervalMs : null,
          maxIntervalMs: st ? st.maxIntervalMs : 0,
          values: st && st.last ? st.last.values : null,
        };
      }),
    }));
  }
}
