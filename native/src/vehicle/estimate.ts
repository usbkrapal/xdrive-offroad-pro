// Оценки 0.2.0 для экрана «Бездорожье». Ни одна из этих величин не читается из автомобиля готовой: каждая выводится
// из того, что читается (SOME/IP и UDS 0x22), и помечается как runtimeSource 'estimated' («оценка» на экране).
// Пригодный сигнал адаптера того же имени (измеренный или выведенный им самим) всегда главнее оценки.
//
//   тангаж / крен      — вектор тяжести ACSM5 (ускорения X/Y/Z) с поправкой на разгон (dv/dt скорости) и поворот
//                        (v · скорость рыскания), сглаживание ~0,4 с; нуль — калибровкой на ровном месте;
//   буксование колеса  — превышение скорости колеса над самым медленным из четырёх, % (стоя тоже: колесо крутится,
//                        машина нет — 100 %);
//   подтормаживание    — IB: давление системы при отпущенной педали тормоза (ГТЦ ≈ 0) значит, что тормоз включила
//                        электроника. Колёса — те, что буксовали последние 2 с; если ни одно — все четыре (HDC/удержание);
//   высота от нормы    — ход датчика высоты VDP DC05 минус значение, записанное калибровкой на уровне «Норма»;
//   уровень подвески   — EHC D8EC, если блок ответил; иначе по средней высоте от нормы (±10 / ±30 мм);
//   доля момента       — момент к передней оси LMV DB32 / (момент двигателя × передаточное число ступени АКПП);
//   DSC / DTC / HDC    — коды состояния IB (DC6E FDR, DC70 HDC); «HDC работает» — при доступном HDC, движении и
//                        тормозе электроники без буксования.
// Показания не предназначены для определения безопасного уклона или риска опрокидывания.

import { SIGNAL_CATALOG } from '../../../src/domain/signalCatalog';
import { usableNumber, usableValue } from '../../../src/domain/signal';
import { WHEELS, type HdcStatus, type Signal, type SignalId, type SignalMap, type SignalValueMap, type SuspensionLevel, type Wheel } from '../../../src/domain/types';
import type { ExtraSignal } from './adapter';
import type { ExtraId } from './uds/ecus';

type Extras = Readonly<Record<ExtraId, ExtraSignal>>;

const DEG = 180 / Math.PI;
/** Отсчёт оценки считается свежим столько (опрос UDS: период до ~1 с при занятом канале, плюс один тайм-аут). */
export const EST_STALE_MS = 3500;
/** Состояния, которые меняются редко (DSC/DTC/HDC): свежие дольше — не мигают «устарело» из-за паузы опроса. */
export const STATE_STALE_MS = 10000;
/** Последний наклон держится (с пометкой «устарело») столько, а не пропадает в «нет данных» при паузе опроса. */
export const TILT_HOLD_MS = 15000;
/** Тангаж/крен считаются только медленнее этой скорости (в движении быстрее — динамика сильнее наклона). */
export const TILT_MAX_KMH = 40;
/** Вектор ускорения допустим, если |a| в этих пределах (иначе удар/тряска). */
const G_MIN = 7.5;
const G_MAX = 12;
/** Постоянная времени сглаживания наклона, с. */
const TILT_TAU_S = 0.4;
/** Буксование: порог превышения скорости, км/ч (ниже — шум датчика и разница радиусов в повороте). */
const SLIP_MIN_KMH = 1;
const SLIP_REF_FLOOR_KMH = 5;
/** Колесо «буксовало недавно» для привязки подтормаживания. */
const SLIP_MEMORY_MS = 2000;
const SLIP_ATTRIBUTE_PCT = 5;
/** Давление системы IB, бар: выше — тормоз действует. Давление ГТЦ ниже — водитель не тормозит. */
const SYSTEM_ACTIVE_BAR = 3;
const DRIVER_RELEASED_BAR = 1.5;
/** HDC работает только до этой скорости (штатный диапазон HDC до ~35 км/ч). */
const HDC_MAX_KMH = 35;
/** Доля момента: при меньшем моменте двигателя доля не считается (ничего не передаётся). */
const SPLIT_MIN_ENGINE_NM = 40;
/** ZF 8HP (G07: 8HP75/8HP76): передаточные числа ступеней 1…8 и заднего хода. */
export const GEAR_RATIOS: readonly number[] = [5.0, 3.2, 2.143, 1.72, 1.313, 1.0, 0.823, 0.64];
export const REVERSE_RATIO = 3.456;

/** Калибровка «ровное место, уровень Норма, машина стоит». Сохраняется в настройках приложения. */
export interface Calibration {
  readonly at: number;
  /** Нуль наклона: углы датчика при калибровке, °. */
  readonly pitch0: number | null;
  readonly roll0: number | null;
  /** Ход датчиков высоты при калибровке, мм. */
  readonly heights: Readonly<Partial<Record<Wheel, number>>> | null;
}

export interface CalibStore {
  load(): unknown;
  save(c: Calibration | null): void;
}

export interface CalibResult {
  readonly ok: boolean;
  readonly text: string;
}

export function parseCalibration(v: unknown): Calibration | null {
  let o: unknown = v;
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const at = num(r.at);
  if (at === null) return null;
  let heights: Partial<Record<Wheel, number>> | null = null;
  if (r.heights && typeof r.heights === 'object') {
    heights = {};
    for (const w of WHEELS) {
      const h = num((r.heights as Record<string, unknown>)[w]);
      if (h !== null) heights[w] = h;
    }
    if (!Object.keys(heights).length) heights = null;
  }
  const pitch0 = num(r.pitch0);
  const roll0 = num(r.roll0);
  if (pitch0 === null && heights === null) return null;
  return { at, pitch0, roll0: pitch0 === null ? null : roll0, heights };
}

/** Состояние оценок для экрана «Системы»: калибровка и последнее сообщение. */
export interface EstimateStatus {
  readonly calibration: Calibration | null;
  readonly message: CalibResult | null;
}

const usableExtra = (e: ExtraSignal | undefined, nowMs: number, maxAge = EST_STALE_MS): number | null =>
  e && e.quality === 'valid' && e.value !== null && Number.isFinite(e.value) && e.updatedAt !== null && nowMs - e.updatedAt <= maxAge ? e.value : null;

/** Сигнал-оценка: свежесть по EST_STALE_MS (а не по каталогу: UDS медленнее SOME/IP). */
function est<K extends SignalId>(id: K, value: SignalValueMap[K] | null, at: number | null, nowMs: number, staleMs = EST_STALE_MS): Signal<SignalValueMap[K]> {
  const spec = SIGNAL_CATALOG[id];
  const base = { unit: spec.unit, runtimeSource: 'estimated' as const, evidenceStatus: spec.evidence };
  if (value === null || at === null) return { ...base, value: null, updatedAt: null, quality: 'unavailable' };
  return { ...base, value, updatedAt: at, quality: nowMs - at <= staleMs ? 'valid' : 'stale' };
}

/** Сырые углы датчика по вектору тяжести: тангаж + нос вверх (X вперёд), крен + вправо (Y влево, Z вверх). */
export function gravityAngles(ax: number, ay: number, az: number): { pitch: number; roll: number } | null {
  const g = Math.sqrt(ax * ax + ay * ay + az * az);
  if (!(g > G_MIN && g < G_MAX)) return null;
  return { pitch: Math.atan2(ax, Math.sqrt(ay * ay + az * az)) * DEG, roll: Math.atan2(ay, az) * DEG };
}

export const levelFromHeight = (meanMm: number): SuspensionLevel =>
  meanMm > 30 ? 'offroad' : meanMm > 10 ? 'high' : meanMm >= -10 ? 'normal' : meanMm >= -30 ? 'sport' : 'loading';
const EHC_TO_LEVEL: Readonly<Record<number, SuspensionLevel>> = { 2: 'sport', 8: 'normal', 16: 'high' };

/** Передаточное число по передаче; null — нейтраль/стоянка/неизвестно. */
export function gearRatio(sig: Signal<SignalValueMap['gear']>): number | null {
  const g = usableValue(sig);
  if (!g) return null;
  if (g.selector === 'R') return REVERSE_RATIO;
  if ((g.selector === 'D' || g.selector === 'M') && g.gear !== null && g.gear >= 1 && g.gear <= GEAR_RATIOS.length) return GEAR_RATIOS[g.gear - 1];
  return null;
}

export class OffroadEstimator {
  private calib: Calibration | null;
  private message: CalibResult | null = null;
  private speedHist: { t: number; v: number }[] = [];
  private tilt: { pitch: number; roll: number; at: number; imuAt: number } | null = null;
  private lastSlipAt: Record<Wheel, number> = { FL: -Infinity, FR: -Infinity, RL: -Infinity, RR: -Infinity };
  private lastImuAt: number | null = null;
  /** Последние сырые углы датчика (до калибровки) — для калибровки. */
  private rawAngles: { pitch: number; roll: number; at: number }[] = [];

  constructor(private readonly store: CalibStore | null = null) {
    this.calib = store ? parseCalibration(store.load()) : null;
  }

  status(): EstimateStatus {
    return { calibration: this.calib, message: this.message };
  }

  /** Добавить оценки к карте сигналов. Измеренные пригодные значения не трогаются. */
  apply(s: SignalMap, x: Extras, nowMs: number): SignalMap {
    const out: Record<string, Signal<unknown>> = { ...(s as unknown as Record<string, Signal<unknown>>) };
    // пригодный сигнал адаптера (измеренный или его собственная производная, напр. передняя доля = 100 − задняя BDS) главнее
    const keep = (id: SignalId) => s[id].quality === 'valid';
    const put = <K extends SignalId>(id: K, sig: Signal<SignalValueMap[K]>) => {
      if (!keep(id)) out[id] = sig;
    };
    const speedKmh = usableNumber(s.vehicleSpeedKmh);
    this.trackSpeed(speedKmh, s.vehicleSpeedKmh.updatedAt, nowMs);

    // наклон
    this.updateTilt(s, x, nowMs, speedKmh);
    const tilt = this.tilt && nowMs - this.tilt.imuAt <= TILT_HOLD_MS ? this.tilt : null;
    put('attitude.pitchDeg', est('attitude.pitchDeg', tilt ? tilt.pitch - (this.calib?.pitch0 ?? 0) : null, tilt ? tilt.imuAt : null, nowMs));
    put('attitude.rollDeg', est('attitude.rollDeg', tilt ? tilt.roll - (this.calib?.roll0 ?? 0) : null, tilt ? tilt.imuAt : null, nowMs));

    // буксование
    const speeds = WHEELS.map((w) => usableNumber(s[`wheelSpeed.${w}`]));
    const slip: Record<Wheel, number | null> = { FL: null, FR: null, RL: null, RR: null };
    if (speeds.every((v) => v !== null)) {
      const abs = (speeds as number[]).map(Math.abs);
      const ref = Math.min(...abs);
      WHEELS.forEach((w, i) => {
        const over = abs[i] - ref;
        const pct = over < SLIP_MIN_KMH ? 0 : Math.min(100, (over / Math.max(ref, SLIP_REF_FLOOR_KMH)) * 100);
        slip[w] = Math.round(pct);
        if (pct >= SLIP_ATTRIBUTE_PCT) this.lastSlipAt[w] = nowMs;
      });
    }
    for (const w of WHEELS) put(`wheelSlip.${w}`, est(`wheelSlip.${w}`, slip[w], slip[w] === null ? null : s[`wheelSpeed.${w}`].updatedAt, nowMs));

    // подтормаживание электроникой
    const tmc = usableExtra(x['brakePressure.tmc'], nowMs);
    const sys = usableExtra(x['brakePressure.system'], nowMs);
    const pressureAt = x['brakePressure.system'].updatedAt;
    let brake: Record<Wheel, boolean | null> = { FL: null, FR: null, RL: null, RR: null };
    let electronicBraking = false;
    if (tmc !== null && sys !== null) {
      if (tmc >= DRIVER_RELEASED_BAR) brake = { FL: null, FR: null, RL: null, RR: null }; // тормозит водитель: чьё давление — неизвестно
      else if (sys >= SYSTEM_ACTIVE_BAR) {
        electronicBraking = true;
        const recent = WHEELS.filter((w) => nowMs - this.lastSlipAt[w] <= SLIP_MEMORY_MS);
        for (const w of WHEELS) brake[w] = recent.length ? recent.indexOf(w) >= 0 : true;
      } else brake = { FL: false, FR: false, RL: false, RR: false };
    }
    for (const w of WHEELS) put(`brakeIntervention.${w}`, est(`brakeIntervention.${w}`, brake[w], brake[w] === null ? null : pressureAt, nowMs));

    // высоты от нормы и уровень
    const heights: Record<Wheel, number | null> = { FL: null, FR: null, RL: null, RR: null };
    let heightAt: number | null = null;
    const base = this.calib?.heights ?? null;
    for (const w of WHEELS) {
      const e = x[`rideHeightSensor.${w}`];
      const v = usableExtra(e, nowMs, 6000);
      const b = base ? base[w] : undefined;
      if (v !== null && b !== undefined) {
        heights[w] = v - b;
        heightAt = e.updatedAt;
      }
      put(`suspensionHeight.${w}`, est(`suspensionHeight.${w}`, heights[w], heights[w] === null ? null : e.updatedAt, nowMs, 6000));
    }
    const ehc = usableExtra(x.ehcLevel, nowMs, 20000);
    if (ehc !== null && EHC_TO_LEVEL[ehc]) {
      out['suspension.level'] = { ...est('suspension.level', EHC_TO_LEVEL[ehc], x.ehcLevel.updatedAt, nowMs), runtimeSource: 'measured', quality: 'valid' };
    } else {
      const known = WHEELS.map((w) => heights[w]).filter((v): v is number => v !== null);
      put('suspension.level', est('suspension.level', known.length === 4 ? levelFromHeight(known.reduce((a, b) => a + b, 0) / 4) : null, heightAt, nowMs, 6000));
    }

    // доля момента
    const lmv = usableExtra(x['lmv.frontNm'], nowMs);
    const engineNm = usableNumber(s['engine.torqueNm']);
    const ratio = gearRatio(s.gear);
    let front: number | null = null;
    if (lmv !== null && engineNm !== null && ratio !== null && engineNm >= SPLIT_MIN_ENGINE_NM) {
      front = Math.round(Math.max(0, Math.min(100, (Math.max(0, lmv) / (engineNm * ratio)) * 100)));
    }
    const splitAt = x['lmv.frontNm'].updatedAt;
    if (!keep('xdrive.frontPercent') && !keep('xdrive.rearPercent')) {
      put('xdrive.frontPercent', est('xdrive.frontPercent', front, splitAt, nowMs));
      put('xdrive.rearPercent', est('xdrive.rearPercent', front === null ? null : 100 - front, splitAt, nowMs));
    }

    // DSC / DTC / HDC
    const fdr = usableExtra(x['dsc.fdr'], nowMs, STATE_STALE_MS);
    const fdrAt = x['dsc.fdr'].updatedAt;
    put('dsc.status', est('dsc.status', fdr === null || [0, 1, 3].indexOf(fdr) < 0 ? null : fdr !== 0, fdrAt, nowMs, STATE_STALE_MS));
    put('dtc.status', est('dtc.status', fdr === null || [0, 1, 3].indexOf(fdr) < 0 ? null : fdr === 3, fdrAt, nowMs, STATE_STALE_MS));
    const hdc = usableExtra(x['hdc.available'], nowMs, STATE_STALE_MS);
    const anySlip = WHEELS.some((w) => nowMs - this.lastSlipAt[w] <= SLIP_MEMORY_MS);
    const moving = speedKmh !== null && speedKmh > 1 && speedKmh <= HDC_MAX_KMH;
    const hdcStatus: HdcStatus | null = hdc === null ? null : hdc === 0 ? 'off' : electronicBraking && moving && !anySlip ? 'active' : 'standby';
    put('hdc.status', est('hdc.status', hdcStatus, x['hdc.available'].updatedAt, nowMs, STATE_STALE_MS));
    return out as unknown as SignalMap;
  }

  private trackSpeed(kmh: number | null, at: number | null, nowMs: number): void {
    if (kmh === null || at === null) {
      this.speedHist = [];
      return;
    }
    const last = this.speedHist[this.speedHist.length - 1];
    if (!last || last.t !== at) this.speedHist.push({ t: at, v: kmh / 3.6 });
    while (this.speedHist.length && nowMs - this.speedHist[0].t > 1500) this.speedHist.shift();
  }

  /** Производная скорости, м/с², по окну до 1,5 с; null — мало отсчётов. */
  private accel(): number | null {
    const h = this.speedHist;
    if (h.length < 2) return null;
    const a = h[0];
    const b = h[h.length - 1];
    const dt = (b.t - a.t) / 1000;
    return dt >= 0.3 ? (b.v - a.v) / dt : null;
  }

  private updateTilt(s: SignalMap, x: Extras, nowMs: number, speedKmh: number | null): void {
    const ax = usableExtra(x['imu.accX'], nowMs);
    const ay = usableExtra(x['imu.accY'], nowMs);
    const az = usableExtra(x['imu.accZ'], nowMs);
    const at = x['imu.accX'].updatedAt;
    if (ax === null || ay === null || az === null || at === null) return;
    if (at === this.lastImuAt) return; // один ответ ACSM — один отсчёт
    this.lastImuAt = at;
    const raw = gravityAngles(ax, ay, az);
    if (raw) {
      this.rawAngles.push({ ...raw, at });
      while (this.rawAngles.length > 12 || (this.rawAngles.length && at - this.rawAngles[0].at > 4000)) this.rawAngles.shift();
    }
    if (speedKmh !== null && speedKmh > TILT_MAX_KMH) {
      this.tilt = null;
      return;
    }
    // поправки: продольная — разгон/торможение, поперечная — центростремительное ускорение в повороте
    const v = speedKmh === null ? 0 : speedKmh / 3.6;
    const rev = usableValue(s.gear)?.selector === 'R' ? -1 : 1;
    const dvdt = this.accel();
    const yaw = usableNumber(s.yawRateDegS);
    const fx = ax - (dvdt === null ? 0 : rev * dvdt);
    const fy = ay - (yaw === null ? 0 : rev * v * (yaw / DEG));
    const a = gravityAngles(fx, fy, az);
    if (!a) return;
    const prev = this.tilt;
    if (!prev || at - prev.imuAt > 3000 || at <= prev.imuAt) {
      this.tilt = { pitch: a.pitch, roll: a.roll, at: nowMs, imuAt: at };
      return;
    }
    const k = 1 - Math.exp(-(at - prev.imuAt) / 1000 / TILT_TAU_S);
    this.tilt = { pitch: prev.pitch + (a.pitch - prev.pitch) * k, roll: prev.roll + (a.roll - prev.roll) * k, at: nowMs, imuAt: at };
  }

  /**
   * Калибровка: машина стоит на ровном месте, уровень подвески «Норма». Записывает нуль наклона (среднее последних
   * отсчётов ACSM за ~3 с) и ход четырёх датчиков высоты. Что недоступно — не записывается (прежнее остаётся).
   */
  calibrate(s: SignalMap, x: Extras, nowMs: number): CalibResult {
    const speed = usableNumber(s.vehicleSpeedKmh);
    const wheels = WHEELS.map((w) => usableNumber(s[`wheelSpeed.${w}`]));
    const standing = speed !== null ? Math.abs(speed) < 0.5 : wheels.every((v) => v !== null && Math.abs(v) < 0.5);
    if (!standing) return this.done({ ok: false, text: 'Не выполнено: машина должна стоять (скорость неизвестна или больше 0)' });
    const recent = this.rawAngles.filter((r) => nowMs - r.at <= 4000);
    let pitch0: number | null = null;
    let roll0: number | null = null;
    if (recent.length >= 2) {
      const sp = recent.map((r) => r.pitch);
      const sr = recent.map((r) => r.roll);
      const spread = Math.max(Math.max(...sp) - Math.min(...sp), Math.max(...sr) - Math.min(...sr));
      if (spread > 1.5) return this.done({ ok: false, text: 'Не выполнено: машина качается — подождите пару секунд' });
      pitch0 = sp.reduce((a, b) => a + b, 0) / sp.length;
      roll0 = sr.reduce((a, b) => a + b, 0) / sr.length;
      if (Math.abs(pitch0) > 15 || Math.abs(roll0) > 15) return this.done({ ok: false, text: 'Не выполнено: наклон датчика больше 15° — нужна ровная площадка' });
    }
    const heights: Partial<Record<Wheel, number>> = {};
    for (const w of WHEELS) {
      const v = usableExtra(x[`rideHeightSensor.${w}`], nowMs, 6000);
      if (v !== null) heights[w] = v;
    }
    const hasHeights = Object.keys(heights).length === 4;
    if (pitch0 === null && !hasHeights) return this.done({ ok: false, text: 'Не выполнено: нет свежих данных датчика ускорений и датчиков высоты' });
    const prev = this.calib;
    this.calib = {
      at: Date.now(),
      pitch0: pitch0 ?? prev?.pitch0 ?? null,
      roll0: pitch0 === null ? (prev?.roll0 ?? null) : roll0,
      heights: hasHeights ? heights : (prev?.heights ?? null),
    };
    if (this.store) this.store.save(this.calib);
    const parts = [pitch0 !== null ? 'наклон' : null, hasHeights ? 'высоты' : null].filter(Boolean).join(' и ');
    const missing = [pitch0 === null ? 'наклон (нет данных ACSM)' : null, !hasHeights ? 'высоты (нет датчиков)' : null].filter(Boolean).join(', ');
    return this.done({ ok: true, text: `Откалибровано: ${parts}${missing ? `; не записано: ${missing}` : ''}` });
  }

  resetCalibration(): CalibResult {
    this.calib = null;
    if (this.store) this.store.save(null);
    return this.done({ ok: true, text: 'Калибровка сброшена' });
  }

  private done(r: CalibResult): CalibResult {
    this.message = r;
    return r;
  }
}
