// Оценки 0.2.0 (vehicle/estimate.ts): наклон по вектору тяжести ACSM, буксование, подтормаживание электроникой,
// высоты от нормы, уровень, доля момента по осям, DSC/DTC/HDC и калибровка. Всё помечено runtimeSource 'estimated'.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSignal } from '../../src/domain/signal';
import { SIGNAL_IDS } from '../../src/domain/signalCatalog';
import type { SignalId, SignalMap, SignalValueMap } from '../../src/domain/types';
import type { ExtraSignal } from '../src/vehicle/adapter';
import { EXTRA_IDS, type ExtraId } from '../src/vehicle/uds/ecus';
import { gearRatio, gravityAngles, levelFromHeight, OffroadEstimator, parseCalibration, type Calibration, type CalibStore } from '../src/vehicle/estimate';

const G = 9.81;
const rad = (d: number) => (d * Math.PI) / 180;

function signals(now: number, set: Partial<{ [K in SignalId]: SignalValueMap[K] }> = {}): SignalMap {
  const out: Record<string, unknown> = {};
  for (const id of SIGNAL_IDS) out[id] = buildSignal(id, (set as Record<string, never>)[id], now, now, 'measured');
  return out as unknown as SignalMap;
}

function extras(now: number, set: Partial<Record<ExtraId, number>> = {}): Record<ExtraId, ExtraSignal> {
  const out = {} as Record<ExtraId, ExtraSignal>;
  for (const id of EXTRA_IDS) {
    const v = set[id];
    out[id] = v === undefined ? { value: null, quality: 'unavailable', updatedAt: null } : { value: v, quality: 'valid', updatedAt: now };
  }
  return out;
}

/** Ускорения ACSM на склоне: тангаж p (+ нос вверх), крен r (+ вправо), без движения. */
const tiltImu = (p: number, r: number) => ({
  'imu.accX': G * Math.sin(rad(p)),
  'imu.accY': G * Math.cos(rad(p)) * Math.sin(rad(r)),
  'imu.accZ': G * Math.cos(rad(p)) * Math.cos(rad(r)),
});

const memStore = (init: unknown = null): CalibStore & { saved: Calibration | null | undefined } => {
  const s = { saved: undefined as Calibration | null | undefined, load: () => init, save: (c: Calibration | null) => void (s.saved = c) };
  return s;
};

describe('оценки: наклон по вектору тяжести', () => {
  it('углы по ускорениям: тангаж, крен, отбраковка ударов', () => {
    const a = gravityAngles(...(Object.values(tiltImu(12, -7)) as [number, number, number]))!;
    assert.ok(Math.abs(a.pitch - 12) < 0.01 && Math.abs(a.roll + 7) < 0.01, JSON.stringify(a));
    assert.equal(gravityAngles(0, 0, 20), null, 'удар: |a| больше 12 м/с²');
    assert.equal(gravityAngles(0, 0, 3), null);
  });

  it('стоя на склоне: тангаж и крен — оценка; калибровка вычитает нуль', () => {
    const store = memStore();
    const e = new OffroadEstimator(store);
    let t = 1000;
    const step = (p: number, r: number) => {
      t += 250;
      return e.apply(signals(t, { vehicleSpeedKmh: 0 }), extras(t, tiltImu(p, r)), t);
    };
    let s = step(2, -1);
    for (let i = 0; i < 6; i++) s = step(2, -1);
    assert.equal(s['attitude.pitchDeg'].runtimeSource, 'estimated');
    assert.ok(Math.abs((s['attitude.pitchDeg'].value as number) - 2) < 0.05);
    const r = e.calibrate(signals(t, { vehicleSpeedKmh: 0 }), extras(t), t);
    assert.ok(r.ok, r.text);
    assert.ok(store.saved && Math.abs((store.saved.pitch0 as number) - 2) < 0.05, 'нуль записан в настройки');
    for (let i = 0; i < 12; i++) s = step(17, 4);
    assert.ok(Math.abs((s['attitude.pitchDeg'].value as number) - 15) < 0.3, `склон 17° минус нуль 2°: ${s['attitude.pitchDeg'].value}`);
    assert.ok(Math.abs((s['attitude.rollDeg'].value as number) - 5) < 0.3);
    // новый экземпляр читает калибровку из настроек
    const e2 = new OffroadEstimator(memStore(JSON.stringify(store.saved)));
    assert.ok(e2.status().calibration && Math.abs((e2.status().calibration!.pitch0 as number) - 2) < 0.05);
  });

  it('разгон не выдаётся за подъём: поправка на dv/dt', () => {
    const e = new OffroadEstimator();
    let s: SignalMap | null = null;
    const accel = 2; // м/с², ровная дорога
    for (let i = 0; i <= 12; i++) {
      const t = 1000 + i * 250;
      const v = (accel * (i * 0.25)) * 3.6;
      s = e.apply(signals(t, { vehicleSpeedKmh: v }), extras(t, { 'imu.accX': accel, 'imu.accY': 0, 'imu.accZ': G }), t);
    }
    assert.ok(Math.abs(s!['attitude.pitchDeg'].value as number) < 1.5, `без поправки было бы ≈ 11,5°: ${s!['attitude.pitchDeg'].value}`);
  });

  it('быстрее 40 км/ч наклон не оценивается; измеренный сигнал главнее оценки', () => {
    const e = new OffroadEstimator();
    const s = e.apply(signals(1000, { vehicleSpeedKmh: 80 }), extras(1000, tiltImu(5, 0)), 1000);
    assert.equal(s['attitude.pitchDeg'].quality, 'unavailable');
    const m = e.apply(signals(2000, { vehicleSpeedKmh: 0, 'attitude.pitchDeg': 3.3 }), extras(2000, tiltImu(5, 0)), 2000);
    assert.equal(m['attitude.pitchDeg'].runtimeSource, 'measured');
    assert.equal(m['attitude.pitchDeg'].value, 3.3);
  });
});

describe('оценки: колёса', () => {
  const wheels = (fl: number, fr: number, rl: number, rr: number) => ({ 'wheelSpeed.FL': fl, 'wheelSpeed.FR': fr, 'wheelSpeed.RL': rl, 'wheelSpeed.RR': rr });

  it('буксование — превышение над самым медленным колесом', () => {
    const e = new OffroadEstimator();
    const s = e.apply(signals(1000, wheels(10, 10, 10, 15)), extras(1000), 1000);
    assert.equal(s['wheelSlip.RR'].value, 50);
    assert.equal(s['wheelSlip.FL'].value, 0);
    assert.equal(s['wheelSlip.RR'].runtimeSource, 'estimated');
    // стоя: колесо крутится, машина нет — 100 %
    assert.equal(e.apply(signals(1100, wheels(0, 0, 0, 12)), extras(1100), 1100)['wheelSlip.RR'].value, 100);
    // шум меньше 1 км/ч — не буксование
    assert.equal(e.apply(signals(1200, wheels(20, 20.6, 20, 20)), extras(1200), 1200)['wheelSlip.FR'].value, 0);
  });

  it('подтормаживание: давление системы без педали — колёса, что буксовали; без буксования — все; педаль — неизвестно', () => {
    const e = new OffroadEstimator();
    e.apply(signals(1000, wheels(5, 5, 5, 9)), extras(1000), 1000); // ЗП буксует
    const s = e.apply(signals(1500, wheels(5, 5, 5, 5)), extras(1500, { 'brakePressure.tmc': 0.2, 'brakePressure.system': 18 }), 1500);
    assert.deepEqual(['FL', 'FR', 'RL', 'RR'].map((w) => s[`brakeIntervention.${w}` as SignalId].value), [false, false, false, true]);
    const all = e.apply(signals(5000, wheels(5, 5, 5, 5)), extras(5000, { 'brakePressure.tmc': 0, 'brakePressure.system': 12 }), 5000);
    assert.ok(['FL', 'FR', 'RL', 'RR'].every((w) => all[`brakeIntervention.${w}` as SignalId].value === true), 'HDC/удержание: все четыре');
    const driver = e.apply(signals(6000), extras(6000, { 'brakePressure.tmc': 30, 'brakePressure.system': 30 }), 6000);
    assert.equal(driver['brakeIntervention.FL'].quality, 'unavailable', 'тормозит водитель: чьё давление — неизвестно');
    const none = e.apply(signals(7000), extras(7000, { 'brakePressure.tmc': 0, 'brakePressure.system': 0.5 }), 7000);
    assert.equal(none['brakeIntervention.FL'].value, false);
  });
});

describe('оценки: подвеска, момент, ассистенты', () => {
  it('высота от нормы — после калибровки; уровень — EHC (измерено) или по средней высоте', () => {
    const store = memStore();
    const e = new OffroadEstimator(store);
    const h = (v: number) => ({ 'rideHeightSensor.FL': v, 'rideHeightSensor.FR': v + 2, 'rideHeightSensor.RL': v, 'rideHeightSensor.RR': v });
    let s = e.apply(signals(1000, { vehicleSpeedKmh: 0 }), extras(1000, h(-5)), 1000);
    assert.equal(s['suspensionHeight.FL'].quality, 'unavailable', 'без калибровки высоты от нормы нет');
    assert.ok(e.calibrate(signals(1000, { vehicleSpeedKmh: 0 }), extras(1000, h(-5)), 1000).ok);
    s = e.apply(signals(2000), extras(2000, h(35)), 2000);
    assert.equal(s['suspensionHeight.FL'].value, 40);
    assert.equal(s['suspensionHeight.FR'].value, 40);
    assert.equal(s['suspension.level'].value, 'offroad');
    assert.equal(s['suspension.level'].runtimeSource, 'estimated');
    s = e.apply(signals(3000), extras(3000, { ...h(-5), ehcLevel: 16 }), 3000);
    assert.equal(s['suspension.level'].value, 'high');
    assert.equal(s['suspension.level'].runtimeSource, 'measured');
    assert.equal(levelFromHeight(0), 'normal');
    assert.equal(levelFromHeight(-20), 'sport');
    assert.equal(levelFromHeight(-45), 'loading');
  });

  it('доля момента: передняя ось LMV / (двигатель × передаточное число)', () => {
    const e = new OffroadEstimator();
    const s = e.apply(signals(1000, { 'engine.torqueNm': 200, gear: { selector: 'D', gear: 1 } }), extras(1000, { 'lmv.frontNm': 400 }), 1000);
    assert.equal(s['xdrive.frontPercent'].value, 40);
    assert.equal(s['xdrive.rearPercent'].value, 60);
    assert.equal(s['xdrive.frontPercent'].runtimeSource, 'estimated');
    const idle = e.apply(signals(1100, { 'engine.torqueNm': 10, gear: { selector: 'D', gear: 1 } }), extras(1100, { 'lmv.frontNm': 5 }), 1100);
    assert.equal(idle['xdrive.frontPercent'].quality, 'unavailable', 'на холостых доля не считается');
    // доля из BasicDataSet (задняя измерена, передняя выведена адаптером) не затирается оценкой LMV
    const bds = signals(1200, { 'engine.torqueNm': 200, gear: { selector: 'D', gear: 1 }, 'xdrive.rearPercent': 70 });
    const withBds = e.apply({ ...bds, 'xdrive.frontPercent': buildSignal('xdrive.frontPercent', 30, 1200, 1200, 'estimated') }, extras(1200, { 'lmv.frontNm': 400 }), 1200);
    assert.deepEqual([withBds['xdrive.frontPercent'].value, withBds['xdrive.rearPercent'].value], [30, 70]);
    assert.equal(gearRatio(buildSignal('gear', { selector: 'R', gear: null }, 0, 0)), 3.456);
    assert.equal(gearRatio(buildSignal('gear', { selector: 'N', gear: null }, 0, 0)), null);
  });

  it('DSC/DTC по коду FDR; HDC: недоступен / доступен / работает', () => {
    const e = new OffroadEstimator();
    const at = (fdr: number, hdc: number, extra: Partial<Record<ExtraId, number>> = {}, speed = 0, t = 1000) =>
      e.apply(signals(t, { vehicleSpeedKmh: speed, 'wheelSpeed.FL': speed, 'wheelSpeed.FR': speed, 'wheelSpeed.RL': speed, 'wheelSpeed.RR': speed }), extras(t, { 'dsc.fdr': fdr, 'hdc.available': hdc, ...extra }), t);
    let s = at(1, 0);
    assert.deepEqual([s['dsc.status'].value, s['dtc.status'].value, s['hdc.status'].value], [true, false, 'off']);
    s = at(3, 1);
    assert.deepEqual([s['dsc.status'].value, s['dtc.status'].value, s['hdc.status'].value], [true, true, 'standby']);
    s = at(0, 1);
    assert.equal(s['dsc.status'].value, false);
    s = at(1, 1, { 'brakePressure.tmc': 0, 'brakePressure.system': 10 }, 8, 9000);
    assert.equal(s['hdc.status'].value, 'active');
    assert.equal(at(7, 1)['dsc.status'].quality, 'unavailable', 'неизвестный код — не показывается');
  });

  it('калибровка: только стоя; разбор сохранённого значения устойчив к мусору', () => {
    const e = new OffroadEstimator();
    assert.equal(e.calibrate(signals(1000, { vehicleSpeedKmh: 12 }), extras(1000), 1000).ok, false);
    assert.equal(e.calibrate(signals(1000, { vehicleSpeedKmh: 0 }), extras(1000), 1000).ok, false, 'нет данных — не выполнено');
    assert.equal(parseCalibration('{'), null);
    assert.equal(parseCalibration({ at: 1 }), null);
    assert.deepEqual(parseCalibration({ at: 1, pitch0: 1.5, roll0: -0.5, heights: { FL: 3, XX: 9 } }), { at: 1, pitch0: 1.5, roll0: -0.5, heights: { FL: 3 } });
    const store = memStore({ at: 1, pitch0: 1, roll0: 1, heights: null });
    const e2 = new OffroadEstimator(store);
    assert.ok(e2.resetCalibration().ok);
    assert.equal(store.saved, null);
    assert.equal(e2.status().calibration, null);
  });
});

describe('0.2.1: свежесть оценок при паузах опроса', () => {
  it('DSC/HDC — свежие до 10 с; наклон после паузы — последнее значение «устарело», а не «нет данных»', () => {
    const e = new OffroadEstimator();
    let t = 1000;
    let s = e.apply(signals(t, { vehicleSpeedKmh: 0 }), extras(t, { ...tiltImu(5, 2), 'dsc.fdr': 1, 'hdc.available': 1 }), t);
    for (let i = 0; i < 6; i++) {
      t += 200;
      s = e.apply(signals(t, { vehicleSpeedKmh: 0 }), extras(t, { ...tiltImu(5, 2), 'dsc.fdr': 1, 'hdc.available': 1 }), t);
    }
    assert.equal(s['dsc.status'].quality, 'valid');
    const last = extras(t, { ...tiltImu(5, 2), 'dsc.fdr': 1, 'hdc.available': 1 });
    // опрос стоит 6 с: значения величин те же (адаптер держит их пригодными по сроку записи)
    const later = t + 6000;
    s = e.apply(signals(later, { vehicleSpeedKmh: 0 }), last, later);
    assert.equal(s['dsc.status'].quality, 'valid', 'DSC через 6 с — ещё не «устарело»');
    assert.equal(s['dsc.status'].value, true);
    assert.equal(s['hdc.status'].quality, 'valid');
    assert.equal(s['attitude.pitchDeg'].quality, 'stale', 'наклон через 6 с — «устарело»');
    assert.ok(Math.abs((s['attitude.pitchDeg'].value as number) - 5) < 0.2, 'последнее значение показано');
    const gone = t + 16000;
    s = e.apply(signals(gone, { vehicleSpeedKmh: 0 }), extras(gone), gone);
    assert.equal(s['attitude.pitchDeg'].quality, 'unavailable', 'через 15 с без данных — «нет данных»');
  });

  it('колёса 3 с назад — буксование ещё пригодно (опрос растянут), 4 с — «устарело»', () => {
    const e = new OffroadEstimator();
    const wheels = { 'wheelSpeed.FL': 10, 'wheelSpeed.FR': 10, 'wheelSpeed.RL': 10, 'wheelSpeed.RR': 14 };
    const sig = signals(1000, { vehicleSpeedKmh: 10, ...wheels });
    let s = e.apply(sig, extras(1000), 4000);
    assert.equal(s['wheelSlip.RR'].quality, 'valid');
    assert.equal(s['wheelSlip.RR'].value, 40);
    s = e.apply(sig, extras(1000), 5000);
    assert.equal(s['wheelSlip.RR'].quality, 'stale');
  });
});
