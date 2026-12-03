// Четыре экрана 0.2.0 на логическом холсте 1600 × 520: «Бездорожье» (главный), «Колёса», «Системы», «Камеры».
// Недоступное — «—» и статус, не 0. Оценки (vehicle/estimate.ts) помечены «оценка»: они выведены из прочитанного, а не
// прочитаны готовыми. Инженерные величины (педаль, дроссель, давления тормоза, обороты, пики) — только в диагностике.

import { usableNumber, usableValue } from '../../../src/domain/signal';
import { WHEELS, type Signal, type SignalId, type Wheel } from '../../../src/domain/types';
import { gearText } from '../../../src/components/displayHelpers';
import { SLIP_VISIBLE_PCT } from '../../../src/components/motion';
import { cameraAvailability, type CameraId } from '../../../src/screens/cameraPresentation';
import type { Extremum } from '../../../src/domain/session';
import type { ImageRegistry, CameraKey } from '../assets/registry';
import { DIAL_K } from '../assets/spec';
import { formatNumber, NONE, presentSource, shownNumber, shownSignal, type Shown } from '../format';
import type { NativeState } from '../model/model';
import type { ExtraSignal } from '../vehicle/adapter';
import { FES_MODES } from '../vehicle/uds/records';
import type { Layer, Surface } from '../platform/kitTypes';
import { T } from '../strings';
import { BEZEL, drawDialLive, drawDialStatic, FACE, vehicleRotation, type DialKind, type DialTexture } from './dial';
import { drawDrivetrain, IMG_H, IMG_W, type Phases } from './drivetrain';
import { DIAL_R, GAP, M, TERRAIN, W, XRAY_H_TERRAIN, XRAY_H_WHEELS, Y0, Y1 } from './layout';
import { C, withA } from './palette';
import { DIAG } from './diagnostics';
import { bar, chip, panel, readout, text, width, wrapText } from './ui';

/**
 * Низ содержимого страницы: Y1 плюс место под страницей, которое даёт kit в полноэкранной раскладке (cv.extra). Чтение
 * cv.extra отмечает кадр как «доходящий донизу»: display.js тогда ставит ВСЕ вкладки одинаково (oyTop).
 */
export const pageBottom = (cv: Surface): number => Y1 + (cv.extra ?? 0);

export interface PageEnv {
  readonly cv: Surface;
  readonly state: NativeState;
  readonly phases: Phases;
  readonly images: ImageRegistry;
  readonly dials: { readonly pitch: DialTexture | null; readonly roll: DialTexture | null };
  /** G.layer: статичная часть рисуется один раз и кэшируется (на GPU — текстурой). */
  readonly layer: (key: string, w: number, h: number, draw: (c: Surface) => void) => Layer;
  readonly nowMs: number;
  readonly selectedCamera?: CameraId;
  readonly cameraExpanded?: boolean;
  readonly selectCamera?: (id: CameraId) => unknown;
  readonly toggleCamera?: () => unknown;
  /** Кнопка на странице (только когда kit сам ведёт экран); иначе null. */
  readonly button: ((x: number, y: number, w: number, h: number, label: string, run: () => unknown, key: string, primary?: boolean) => number) | null;
  /** Новая сессия (сброс пиков). */
  readonly newSession: () => void;
  /** Калибровка оценок и её сброс (вкладка «Системы»); null — недоступно. */
  readonly calibrate?: (() => unknown) | null;
  readonly resetCalibration?: (() => unknown) | null;
  /** Лист диагностики чтения — только доступ разработчика (XOP_DEV=diag); иначе null и кнопки нет. */
  readonly openDiagnostics: (() => unknown) | null;
  /**
   * Живой вид камеры в прямоугольнике (видео рендерера, op 19): true — нарисован (кадры идут прямо сейчас);
   * false — источника нет / кадры не свежие / рендерер без видео, тогда страница рисует «Недоступно».
   */
  readonly liveCamera: ((id: CameraId, x: number, y: number, w: number, h: number) => boolean) | null;
}

const t = T;
const n = T.native;
const deg = t.units.deg;

/** Величина вне домена (state.snapshot.extra) → показ: только свежая допустимая — числом. */
const shownExtra = (e: ExtraSignal, d: number, signed = false): Shown =>
  e.quality === 'valid' && e.value !== null && Number.isFinite(e.value) ? { text: formatNumber(e.value, d, signed), quality: 'valid', ok: true } : { text: '—', quality: e.quality === 'valid' ? 'invalid' : e.quality, ok: false };
/** Код состояния (UDS) → подпись по таблице; код вне таблицы — «—» как недопустимое. */
const shownCode = (e: ExtraSignal, table: Readonly<Record<number, string>>): Shown =>
  e.quality === 'valid' && e.value !== null && table[e.value] !== undefined ? { text: table[e.value], quality: 'valid', ok: true } : { text: '—', quality: e.quality === 'valid' ? 'invalid' : e.quality, ok: false };
const extremum = (e: Extremum | null, d: number): Shown => (e === null ? NONE : { text: formatNumber(e.value, d), quality: 'valid', ok: true });

/** Значение — оценка (выведено из прочитанного). */
const isEstimate = (s: Signal<unknown>) => presentSource(s) === 'estimated';
/** Метка «оценка» у правого края заголовка панели. */
function estChip(cv: Surface, xRight: number, baseY: number): void {
  const w = width(cv, n.estimate, 13) + 12;
  chip(cv, n.estimate, xRight - w, baseY, C.dim, w);
}

/** Уровень подвески: EHC (измерено) или оценка по средней высоте. */
export function suspensionReading(state: NativeState): Shown {
  return shownSignal(state.snapshot.signals['suspension.level'], (v) => n.levels[v] ?? t.suspensionLevel[v]);
}

/** DSC одной подписью: ВКЛ / DTC / ВЫКЛ. */
export function dscReading(state: NativeState): Shown {
  const s = state.snapshot.signals;
  const dsc = usableValue(s['dsc.status']);
  const dtc = usableValue(s['dtc.status']);
  if (dsc === null) return shownSignal(s['dsc.status'], () => '');
  return { text: dsc === false ? n.dscState.off : dtc ? n.dscState.dtc : n.dscState.on, quality: 'valid', ok: true };
}

/* ============================== Бездорожье ============================== */

function dialPanel(env: PageEnv, kind: DialKind, x: number, y: number, w: number, h: number): void {
  const { cv, state } = env;
  const sig = kind === 'pitch' ? state.snapshot.signals['attitude.pitchDeg'] : state.snapshot.signals['attitude.rollDeg'];
  const value = usableNumber(sig);
  panel(cv, x, y, w, h);
  const cx = x + 14 + DIAL_R;
  const cy = y + h / 2;
  const faceR = FACE * DIAL_K;
  const tex = env.dials[kind];
  if (tex) {
    tex.update(vehicleRotation(kind, value), value === null ? 0.25 : 1, env.nowMs);
    cv.image(tex.id, cx - faceR, cy - faceR, faceR * 2, faceR * 2);
  } else {
    cv.circle(cx, cy, faceR, '#0a0f15');
  }
  const size = Math.ceil(BEZEL * DIAL_K * 2 + 4);
  cv.blit(env.layer(`xop-dial-${kind}`, size, size, (c) => drawDialStatic(c, kind, size)), cx - size / 2, cy - size / 2);
  drawDialLive(cv, kind, cx, cy, value);
  const rx = x + 220;
  const rw = x + w - 14 - rx;
  const sign = kind === 'pitch' ? t.attitude.pitchHint : t.attitude.rollHint;
  readout(cv, rx, y + 24, { maxW: rw, label: kind === 'pitch' ? t.attitude.pitch : t.attitude.roll, shown: shownNumber(sig, 1, true), unit: deg, size: 'lg', hint: sign, statusBelow: true });
  if (state.mode === 'vehicle') {
    const calibrated = !!(state.estimate && state.estimate.calibration && state.estimate.calibration.pitch0 !== null);
    text(cv, n.estimate, rx, y + h - (calibrated ? 16 : 36), 13, C.dim, { maxW: rw });
    if (!calibrated) text(cv, n.notCalibrated, rx, y + h - 16, 13, C.warn, { maxW: rw });
  }
}

function suspensionPanel(env: PageEnv, x: number, y: number, w: number, h: number): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  panel(cv, x, y, w, h, { title: n.offroad.suspension });
  if (isEstimate(s['suspension.level']) || WHEELS.some((wh) => isEstimate(s[`suspensionHeight.${wh}`]))) estChip(cv, x + w - 16, y + 29);
  const inner = w - 32;
  readout(cv, x + 16, y + 42, { label: n.offroad.level, shown: suspensionReading(state), size: 'md', maxW: inner });
  const gy = y + 118;
  const anyHeight = WHEELS.some((wh) => usableNumber(s[`suspensionHeight.${wh}`]) !== null);
  if (!anyHeight && state.mode === 'vehicle') {
    wrapText(cv, n.offroad.needCalib, 13, inner, {}, 2).forEach((ln, i) => text(cv, ln, x + 16, gy + i * 20, 13, C.dim, { maxW: inner }));
    return;
  }
  text(cv, n.offroad.fromNormal, x + 16, gy, 12, C.dim, { maxW: inner });
  const colW = (inner - 24) / 2;
  WHEELS.forEach((wh, i) => {
    const cx = x + 16 + (i % 2) * (colW + 24);
    const cy = gy + 26 + Math.floor(i / 2) * 28;
    const v = shownNumber(s[`suspensionHeight.${wh}`], 0, true);
    const lw = text(cv, t.wheels[wh].short, cx, cy, 15, C.ice, { maxW: colW / 3 });
    text(cv, v.text, cx + lw + 10, cy, 17, v.ok ? C.text : C.dim, { font: v.ok ? 'num' : 'label', maxW: colW - lw - 10, ellipsis: false, attach: true });
  });
}

function splitPanel(env: PageEnv, x: number, y: number, w: number, h: number): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  panel(cv, x, y, w, h, { title: n.offroad.split });
  if (isEstimate(s['xdrive.frontPercent'])) estChip(cv, x + w - 16, y + 29);
  const half = (w - 48) / 2;
  readout(cv, x + 16, y + 40, { label: n.offroad.front, shown: shownNumber(s['xdrive.frontPercent'], 0), unit: t.units.percent, size: 'sm', maxW: half });
  readout(cv, x + w - 16, y + 40, { label: n.offroad.rear, shown: shownNumber(s['xdrive.rearPercent'], 0), unit: t.units.percent, size: 'sm', align: 'right', maxW: half });
  const fv = usableNumber(s['xdrive.frontPercent']);
  const by = y + h - 16;
  cv.fillRect(x + 16, by, w - 32, 6, C.track);
  if (fv !== null) {
    const fw = ((w - 32) * Math.max(0, Math.min(100, fv))) / 100;
    if (fw > 2) cv.fillRect(x + 16, by, fw - 2, 6, C.ice);
    if (w - 32 - fw > 1) cv.fillRect(x + 16 + fw + 1, by, w - 32 - fw - 1, 6, C.mBlue);
  }
}

function assistsPanel(env: PageEnv, x: number, y: number, w: number, h: number): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  panel(cv, x, y, w, h, { title: n.offroad.assists });
  if (isEstimate(s['dsc.status']) || isEstimate(s['hdc.status'])) estChip(cv, x + w - 16, y + 29);
  const colW = (w - 32 - 24) / 2;
  const hdc = shownSignal(s['hdc.status'], (v) => n.hdcState[v]);
  const hdcActive = usableValue(s['hdc.status']) === 'active';
  const dscOff = usableValue(s['dsc.status']) === false || usableValue(s['dtc.status']) === true;
  readout(cv, x + 16, y + 42, { label: n.offroad.dsc, shown: dscReading(state), size: 'sm', maxW: colW, statusBelow: true, valueColor: dscOff ? C.warn : undefined });
  readout(cv, x + 16 + colW + 24, y + 42, { label: n.offroad.hdc, shown: hdc, size: 'sm', maxW: colW, statusBelow: true, valueColor: hdcActive ? C.cold : undefined });
  // Режим движения — строкой внизу: подписи FES длинные («PHEV Electric Individual»).
  const mode = driveModeShown(state);
  const my = y + h - 14;
  const lw = text(cv, n.offroad.mode, x + 16, my, 13, C.dim, { maxW: 80 });
  text(cv, mode.ok ? mode.text : `— ${t.quality[mode.quality]}`, x + 16 + lw + 12, my, 15, mode.ok ? C.text : C.dim, { maxW: w - 32 - lw - 12, attach: true });
}

const driveModeShown = (state: NativeState): Shown => (state.mode === 'vehicle' ? shownCode(state.snapshot.extra.driveMode, FES_MODES) : { text: 'Offroad', quality: 'valid', ok: true });

export function offroadPage(env: PageEnv): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  const L = TERRAIN;
  const B = pageBottom(cv);
  const dh = (B - Y0 - GAP) / 2;
  dialPanel(env, 'pitch', L.dials.x, Y0, L.dials.w, dh);
  dialPanel(env, 'roll', L.dials.x, Y0 + dh + GAP, L.dials.w, dh);

  env.images.image('xray'); // загрузка растра до cv.image(IMAGE_ID.xray) в drawDrivetrain
  drawDrivetrain(cv, s, env.phases, { x: L.stage.x, y: L.stage.y, w: L.stage.w, h: XRAY_H_TERRAIN, full: true });

  const sx = L.side.x;
  const sw = L.side.w;
  const h1 = 184;
  const h2 = 108;
  suspensionPanel(env, sx, Y0, sw, h1);
  splitPanel(env, sx, Y0 + h1 + GAP, sw, h2);
  const y3 = Y0 + h1 + h2 + 2 * GAP;
  assistsPanel(env, sx, y3, sw, B - y3);
}

/* ============================== Колёса ============================== */

function wheelHead(cv: Surface, w: Wheel, x: number, y: number, maxW: number): void {
  const sw = text(cv, t.wheels[w].short, x, y, 24, C.text, { font: 'bold', maxW: maxW / 3 });
  text(cv, `${t.wheels[w].code} · ${t.wheels[w].long}`, x + sw + 10, y - 2, 13, C.dim, { maxW: maxW - sw - 10, attach: true });
}

function wheelCard(env: PageEnv, w: Wheel, x: number, y: number, cw: number, ch: number): void {
  const { cv } = env;
  const s = env.state.snapshot.signals;
  const brakeSig = s[`brakeIntervention.${w}`];
  const braking = usableValue(brakeSig) === true;
  const slip = usableNumber(s[`wheelSlip.${w}`]);
  const slipping = slip !== null && slip >= SLIP_VISIBLE_PCT;
  panel(cv, x, y, cw, ch, braking ? { topLine: C.red } : slipping ? { topLine: C.warn } : {});
  const inner = cw - 32;
  wheelHead(cv, w, x + 16, y + 32, inner);
  const colW = (inner - 16) / 2;
  readout(cv, x + 16, y + 46, { label: t.traction.wheelSpeed, shown: shownNumber(s[`wheelSpeed.${w}`], 1), unit: t.units.km_h, size: 'md', statusBelow: true, maxW: colW });
  const rx = x + 16 + colW + 16;
  const est = isEstimate(s[`wheelSlip.${w}`]);
  readout(cv, rx, y + 46, { label: est ? `${n.wheels.slip} · ${n.estimate}` : n.wheels.slip, statusBelow: true, shown: shownNumber(s[`wheelSlip.${w}`], 0), unit: t.units.percent, size: 'md', maxW: colW, valueColor: slipping ? C.warn : undefined });
  bar(cv, rx, y + 140, colW, slip, 0, 100, slipping ? C.warn : C.ice);
  const by = y + ch - 14;
  const label = isEstimate(brakeSig) ? `${n.wheels.brake} · ${n.estimate}` : n.wheels.brake;
  text(cv, label, x + 16, by - 26, 13, C.dim, { maxW: inner });
  const b = shownSignal(brakeSig, (v) => (v ? n.wheels.brakeOn : n.wheels.brakeOff));
  if (b.ok) {
    if (braking) cv.circle(x + 21, by - 6, 5, C.red);
    else cv.arc(x + 21, by - 6, 3.5, 5, 0, 360, C.dim);
    text(cv, b.text, x + 32, by, 14, braking ? C.red : C.text, { maxW: inner - 16 });
  } else {
    text(cv, '—', x + 16, by, 14, C.dim, { maxW: inner });
  }
}

export function wheelsPage(env: PageEnv): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  const B = pageBottom(cv);
  const h = B - Y0;
  const cw = 400;
  const ch = (h - GAP) / 2;
  const xl = M;
  const cx = xl + cw + GAP;
  const cWidth = 200;
  const xr = cx + cWidth + GAP;
  wheelCard(env, 'FL', xl, Y0, cw, ch);
  wheelCard(env, 'RL', xl, Y0 + ch + GAP, cw, ch);
  wheelCard(env, 'FR', xr, Y0, cw, ch);
  wheelCard(env, 'RR', xr, Y0 + ch + GAP, cw, ch);
  const sh = Math.min(XRAY_H_WHEELS, Math.floor((cWidth * IMG_H) / IMG_W));
  env.images.image('xray');
  drawDrivetrain(cv, s, env.phases, { x: cx, y: Y0 + (h - sh) / 2, w: cWidth, h: sh, full: false });

  // Шины и задний дифференциал.
  const x3 = xr + cw + GAP;
  const w3 = W - M - x3;
  const th = 236;
  panel(cv, x3, Y0, w3, th, { title: n.wheels.tyres });
  const colW = (w3 - 32 - 24) / 2;
  WHEELS.forEach((wh, i) => {
    const px = x3 + 16 + (i % 2) * (colW + 24);
    const py = Y0 + 50 + Math.floor(i / 2) * 92;
    readout(cv, px, py, { label: `${t.wheels[wh].short} · ${t.wheels[wh].long}`, shown: shownNumber(s[`tyrePressure.${wh}`], 1), unit: t.units.bar, size: 'md', maxW: colW });
  });
  const dy = Y0 + th + GAP;
  panel(cv, x3, dy, w3, B - dy, { title: n.wheels.diff });
  const half = (w3 - 32 - 24) / 2;
  const ex = state.snapshot.extra;
  const vehicle = state.mode === 'vehicle';
  const lock = vehicle ? shownExtra(ex['rearLock.torqueNm'], 0) : shownNumber(s['rearDiff.lockPercent'], 0);
  readout(cv, x3 + 16, dy + 42, { label: n.wheels.lock, shown: lock, unit: vehicle ? t.units.nm : t.units.percent, size: 'md', maxW: half, statusBelow: true });
  const oil = vehicle ? shownExtra(ex['rearLock.oilC'], 0) : NONE;
  readout(cv, x3 + w3 - 16, dy + 42, { label: n.wheels.lockOil, shown: oil, unit: t.units.celsius, size: 'md', align: 'right', maxW: half, statusBelow: true });
}

/* ============================== Системы ============================== */

function tempRow(cv: Surface, x: number, y: number, w: number, label: string, shown: Shown, value: number | null, max: Extremum | null | undefined): void {
  const lw = Math.min(width(cv, label, 14), w * 0.5);
  text(cv, label, x, y + 36, 14, C.dim, { maxW: w * 0.5 });
  readout(cv, x + w, y - 18, { label: '', shown, unit: t.units.celsius, size: 'md', align: 'right', maxW: w - lw - 16 });
  if (max !== undefined) {
    const m = extremum(max, 0);
    text(cv, `${t.systems.sessionMax} ${m.text}${m.ok ? ` ${t.units.celsius}` : ''}`, x + w, y + 54, 13, C.dim, { align: 'right', maxW: w - lw - 16 });
  }
  bar(cv, x, y + 62, w, value, 20, 140, value !== null && value >= 115 ? C.warn : C.ice);
}

function calibrationPanel(env: PageEnv, x: number, y: number, w: number, h: number): void {
  const { cv, state } = env;
  panel(cv, x, y, w, h, { title: n.systems.calib });
  const inner = w - 32;
  let ty = y + 60;
  wrapText(cv, n.systems.calibHow, 13, inner, {}, 4).forEach((ln) => {
    text(cv, ln, x + 16, ty, 13, C.dim, { maxW: inner });
    ty += 21;
  });
  ty += 10;
  const est = state.estimate;
  const c = est ? est.calibration : null;
  let status: string;
  if (state.mode !== 'vehicle') status = 'Демо: калибровка только с данными автомобиля';
  else if (!c) status = n.systems.calibNone;
  else {
    const d = new Date(c.at);
    const pad = (v: number) => (v < 10 ? '0' : '') + v;
    const what = [c.pitch0 !== null ? n.systems.tilt : null, c.heights ? n.systems.heights : null].filter(Boolean).join(', ');
    status = `${n.systems.calibAt}: ${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())} · ${what}`;
  }
  wrapText(cv, status, 14, inner, {}, 3).forEach((ln) => {
    text(cv, ln, x + 16, ty, 14, c ? C.text : C.warn, { maxW: inner });
    ty += 22;
  });
  const msg = est ? est.message : null;
  if (msg) {
    wrapText(cv, msg.text, 13, inner, {}, 3).forEach((ln) => {
      text(cv, ln, x + 16, ty, 13, msg.ok ? C.cold : C.warn, { maxW: inner });
      ty += 20;
    });
  }
  const by = y + h - 60;
  if (env.button && env.calibrate && state.mode === 'vehicle') {
    const bw = (inner - 16) / 2;
    env.button(x + 16, by, bw, 44, n.systems.calibDo, env.calibrate, 'calibrate', true);
    if (env.resetCalibration && c) env.button(x + 16 + bw + 16, by, bw, 44, n.systems.calibReset, env.resetCalibration, 'calibrate-reset');
  } else if (state.mode === 'vehicle') {
    text(cv, n.systems.calibNoTouch, x + 16, by + 28, 13, C.dim, { maxW: inner });
  }
}

export function systemsPage(env: PageEnv): void {
  const { cv, state } = env;
  const s = state.snapshot.signals;
  const ses = state.session;
  const B = pageBottom(cv);
  const h = B - Y0;
  const cw = (W - 2 * M - 2 * GAP) / 3;
  // Трансмиссия и ассистенты.
  const x1 = M;
  const th = 200;
  panel(cv, x1, Y0, cw, th, { title: n.systems.drive });
  readout(cv, x1 + 16, Y0 + 42, { label: t.systems.gear, shown: shownSignal(s.gear, gearText), size: 'xl', statusBelow: true, maxW: 150 });
  readout(cv, x1 + 190, Y0 + 42, { label: t.native.extra.driveMode, shown: driveModeShown(state), size: 'md', statusBelow: true, maxW: cw - 190 - 16 });
  const ay = Y0 + th + GAP;
  const ah = B - ay;
  panel(cv, x1, ay, cw, ah, { title: n.offroad.assists });
  if (isEstimate(s['dsc.status']) || isEstimate(s['hdc.status'])) estChip(cv, x1 + cw - 16, ay + 29);
  const half = (cw - 32 - 24) / 2;
  readout(cv, x1 + 16, ay + 42, { label: n.offroad.dsc, shown: dscReading(state), size: 'md', statusBelow: true, maxW: half });
  readout(cv, x1 + 16 + half + 24, ay + 42, { label: n.offroad.hdc, shown: shownSignal(s['hdc.status'], (v) => n.hdcState[v]), size: 'md', statusBelow: true, maxW: half });
  // Только доступ разработчика: лист снимка чтения (в обычном запуске кнопки нет).
  if (env.button && env.openDiagnostics) env.button(x1 + 16, B - 56, cw - 32, 40, DIAG.open, env.openDiagnostics, 'dev-diagnostics');

  // Температуры.
  const x2 = x1 + cw + GAP;
  panel(cv, x2, Y0, cw, h, { title: n.systems.temps });
  const rowH = Math.max(86, (h - 48) / 4);
  const ex = state.snapshot.extra;
  const diffOil = state.mode === 'vehicle' ? shownExtra(ex['rearLock.oilC'], 0) : NONE;
  const diffOilV = diffOil.ok && ex['rearLock.oilC'].value !== null ? ex['rearLock.oilC'].value : null;
  tempRow(cv, x2 + 16, Y0 + 66, cw - 32, t.systems.gearbox, shownNumber(s['temperature.gearboxC'], 0), usableNumber(s['temperature.gearboxC']), ses.maxGearboxTemp);
  tempRow(cv, x2 + 16, Y0 + 66 + rowH, cw - 32, t.systems.coolant, shownNumber(s['temperature.coolantC'], 0), usableNumber(s['temperature.coolantC']), ses.maxCoolantTemp);
  tempRow(cv, x2 + 16, Y0 + 66 + 2 * rowH, cw - 32, t.systems.oil, shownNumber(s['temperature.engineOilC'], 0), usableNumber(s['temperature.engineOilC']), ses.maxOilTemp);
  tempRow(cv, x2 + 16, Y0 + 66 + 3 * rowH, cw - 32, n.systems.diffOil, diffOil, diffOilV, undefined);

  // Калибровка оценок.
  calibrationPanel(env, x2 + cw + GAP, Y0, W - M - (x2 + cw + GAP), h);
}

/* ============================== Камеры ============================== */

const CAM_KEY: Record<CameraId, CameraKey> = { front: 'cameraFront', left: 'cameraLeft', right: 'cameraRight' };
/** Порядок как на машине: левая — передняя (крупно) — правая. */
const CAM_ROW: readonly CameraId[] = ['left', 'front', 'right'];

/** Заглушка вместо кадра: одна короткая подпись; никакой демо-картинки как «живой» камеры. */
function cameraPlaceholder(cv: Surface, x: number, y: number, w: number, h: number, label: string, color: string): void {
  cv.fillRect(x, y, w, h, '#07090d');
  cv.strokeRoundRect(x, y, w, h, 2, 1, withA('#8a95a6', 0.35));
  text(cv, label, x + w / 2, y + h / 2 + 6, 15, color, { align: 'center', maxW: w - 16 });
}

/**
 * Кадр одной камеры. Данные автомобиля: живого изображения нет — заглушка «Недоступно» (без демо-снимков).
 * Демо разработчика: локальный снимок с пометкой ДЕМО или смоделированная потеря.
 */
function cameraFrame(env: PageEnv, id: CameraId, x: number, y: number, w: number, h: number, large: boolean): void {
  const { cv, state } = env;
  if (state.mode !== 'demo') {
    // тёмная подложка под видео (op 19 рисует кадр с сохранением пропорций по центру прямоугольника)
    if (env.liveCamera) {
      cv.fillRect(x, y, w, h, '#000000');
      if (env.liveCamera(id, x, y, w, h)) return;
    }
    cameraPlaceholder(cv, x, y, w, h, t.native.cameras.noFeed, C.dim);
    return;
  }
  if (cameraAvailability(state.scenarioId, id) === 'simulatedLoss') {
    cameraPlaceholder(cv, x, y, w, h, t.cameras.unavailable, C.warn);
    return;
  }
  const img = large ? env.images.image(CAM_KEY[id]) : env.images.thumb(CAM_KEY[id]);
  if (!img) {
    cameraPlaceholder(cv, x, y, w, h, t.cameras.loadError, C.red);
    return;
  }
  const scale = Math.min(w / img.w, h / img.h);
  const iw = img.w * scale, ih = img.h * scale;
  cv.fillRect(x, y, w, h, '#000000');
  cv.image(img.id, x + (w - iw) / 2, y + (h - ih) / 2, iw, ih);
}

export function camerasPage(env: PageEnv): void {
  const { cv, state } = env;
  const selected = env.selectedCamera ?? 'front';
  const expanded = !!env.cameraExpanded;
  const demo = state.mode === 'demo';
  const fullW = W - 2 * M;
  const top = expanded ? 38 : Y0;
  const h = pageBottom(cv) - top;
  const draw = (id: CameraId, x: number, y: number, w: number, ph: number, primary: boolean) => {
    const pad = 8, labelH = primary ? 34 : 30;
    cv.fillRect(x, y, w, ph, C.panel);
    const nw = text(cv, t.native.cameras.names[id], x + pad, y + 24, primary ? 17 : 15, C.text, { maxW: (w - 3 * pad) * 0.45 });
    const restW = w - 3 * pad - nw;
    if (demo) text(cv, t.native.cameras.demo, x + w - pad, y + 24, 13, C.warn, { align: 'right', maxW: restW });
    else if (primary) text(cv, expanded ? t.native.cameras.collapse : t.native.cameras.expand, x + w - pad, y + 24, 13, C.dim, { align: 'right', maxW: restW });
    cameraFrame(env, id, x + pad, y + labelH, w - pad * 2, ph - labelH - pad, primary);
    if (cv.own) {
      cv.target(x, y, w, ph, () => primary ? env.toggleCamera?.() : env.selectCamera?.(id), `camera:${id}`, 3);
    }
  };
  if (expanded) {
    draw(selected, M, top, fullW, h, true);
    return;
  }
  const mainW = Math.floor((fullW - GAP) * 0.64);
  draw(selected, M, top, mainW, h, true);
  const sideX = M + mainW + GAP;
  const sideW = fullW - mainW - GAP;
  const sideH = (h - GAP) / 2;
  CAM_ROW.filter((id) => id !== selected).forEach((id, i) => draw(id, sideX, top + i * (sideH + GAP), sideW, sideH, false));
}

export type PageFn = (env: PageEnv) => void;
export const PAGES: readonly PageFn[] = [offroadPage, wheelsPage, systemsPage, camerasPage];

/** Используется тестами: все страницы и их число совпадают с вкладками. */
export const PAGE_COUNT = PAGES.length;

/** Сигналы, которые экраны показывают (для тестов полноты). */
export const SHOWN_SIGNALS: readonly SignalId[] = [
  'attitude.pitchDeg', 'attitude.rollDeg', 'suspension.level', 'xdrive.frontPercent', 'xdrive.rearPercent', 'dsc.status', 'dtc.status', 'hdc.status', 'gear',
  'temperature.gearboxC', 'temperature.coolantC', 'temperature.engineOilC',
  ...WHEELS.map((w) => `wheelSpeed.${w}` as SignalId), ...WHEELS.map((w) => `wheelSlip.${w}` as SignalId), ...WHEELS.map((w) => `brakeIntervention.${w}` as SignalId),
  ...WHEELS.map((w) => `suspensionHeight.${w}` as SignalId), ...WHEELS.map((w) => `tyrePressure.${w}` as SignalId),
];
