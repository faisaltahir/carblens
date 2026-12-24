const test = require('node:test')
const assert = require('node:assert/strict')
const D = require('./load-dose-math')

const S = { icr: 5.5, isf: 40, targetGlucose: 100, maxBolus: 25, doseIncrement: 1 }
const calc = (o) => D.calculate({ settings: S, ...o, settings: { ...S, ...(o.settings || {}) } })

test('food only: carbs / ICR rounded to nearest unit', () => {
  assert.equal(calc({ carbs: 55 }).total, 10)          // 10.0
  assert.equal(calc({ carbs: 60 }).total, 11)          // 10.9
  assert.equal(calc({ carbs: 57 }).total, 10)          // 10.36
  assert.equal(calc({ carbs: 0 }).total, 0)
})

test('rounds ONCE after adding food + correction (old code rounded each part)', () => {
  // 92g / 5.5 = 16.73, (160-100)/40 = 1.5  → exact 18.23 → 18u. Old code: 17 + 2 = 19u.
  const d = calc({ carbs: 92, glucose: 160 })
  assert.equal(d.total, 18)
  assert.equal(d.foodDose, 16.7)
  assert.equal(d.correctionDose, 1.5)
  assert.equal(d.exactTotal, 18.23)
  // 8.5 + 0.5 = 9, not 9 + 1 = 10
  const e = D.calculate({ carbs: 85, glucose: 120, settings: { icr: 10, isf: 40, targetGlucose: 100, maxBolus: 25 } })
  assert.equal(e.total, 9)
})

test('below target reduces the dose; never negative', () => {
  const d = calc({ carbs: 55, glucose: 80 })        // 10 - 0.5 = 9.5 → 10
  assert.equal(d.correctionDose, -0.5)
  assert.equal(d.total, 10)
  const z = calc({ carbs: 5, glucose: 60 })         // 0.9 - 1 = -0.1 → 0
  assert.equal(z.total, 0)
  assert.ok(Object.is(z.total, 0) || z.total === 0)
})

test('half-unit pens round to 0.5', () => {
  const d = calc({ carbs: 50, settings: { doseIncrement: 0.5 } }) // 9.09 → 9
  assert.equal(d.total, 9)
  const e = calc({ carbs: 52, settings: { doseIncrement: 0.5 } }) // 9.45 → 9.5
  assert.equal(e.total, 9.5)
  const bad = calc({ carbs: 52, settings: { doseIncrement: 0.3 } }) // unsupported → whole units
  assert.equal(bad.total, 9)
})

test('glucose status bands', () => {
  assert.equal(calc({ carbs: 30, glucose: 65 }).glucoseStatus, 'hypo')
  assert.equal(calc({ carbs: 30, glucose: 80 }).glucoseStatus, 'low')
  assert.equal(calc({ carbs: 30, glucose: 110 }).glucoseStatus, 'normal')
  assert.equal(calc({ carbs: 30, glucose: 131 }).glucoseStatus, 'high')
  assert.equal(calc({ carbs: 30 }).glucoseStatus, 'normal')
  // Target below 90: 85 is above target, so not "low"
  assert.equal(calc({ carbs: 30, glucose: 85, settings: { targetGlucose: 80 } }).glucoseStatus, 'normal')
})

test('mmol/L-looking glucose is ignored with a warning', () => {
  const d = calc({ carbs: 55, glucose: 6.5 })
  assert.equal(d.correctionDose, 0)
  assert.equal(d.total, 10)
  assert.equal(d.glucoseStatus, 'normal')
  assert.match(d.warnings.join(' '), /mmol\/L/)
  assert.equal(D.readGlucose('5.4').problem, 'mmol')
  assert.equal(D.readGlucose(700).problem, 'range')
  assert.equal(D.readGlucose('').value, null)
  assert.equal(D.readGlucose('abc').value, null)
  assert.equal(D.readGlucose(145).value, 145)
})

test('max-bolus cap keeps the breakdown honest', () => {
  const d = calc({ carbs: 200, glucose: 250 }) // 36.4 + 3.75 = 40.1 → 40 → capped 25
  assert.equal(d.capped, true)
  assert.equal(d.total, 25)
  assert.equal(d.uncappedTotal, 40)
  assert.equal(d.foodDose, 36.4)          // not rewritten
  assert.equal(d.correctionDose, 3.8)
  assert.match(d.warnings.join(' '), /capped at 25u/)
  // Half-unit cap with an odd max never exceeds the max
  const h = calc({ carbs: 300, settings: { maxBolus: 12.3, doseIncrement: 0.5 } })
  assert.equal(h.total, 12)
})

test('carb ceiling at 300 g', () => {
  const d = calc({ carbs: 450 })
  assert.equal(d.foodDose, 54.5)
  assert.match(d.warnings.join(' '), /capped at 300g/)
})

test('bad inputs never produce NaN', () => {
  for (const carbs of [null, undefined, 'x', -20, NaN, Infinity]) {
    const d = calc({ carbs, glucose: 'abc' })
    assert.equal(d.total, 0)
    assert.ok(Number.isFinite(d.total))
  }
  assert.equal(calc({ carbs: '55' }).total, 10) // numeric strings accepted
})

test('invalid ICR blocks the dose instead of guessing', () => {
  for (const icr of [0, 0.5, -3, 'abc', null, 80]) {
    const d = calc({ carbs: 60, settings: { icr } })
    assert.equal(d.blocked, true)
    assert.equal(d.total, 0)
    assert.match(d.warnings[0], /ICR/)
  }
})

test('invalid ISF/target: no correction, with a warning', () => {
  const d = calc({ carbs: 55, glucose: 200, settings: { isf: 0 } })
  assert.equal(d.correctionDose, 0)
  assert.equal(d.total, 10)
  assert.match(d.warnings.join(' '), /ISF or target/)
  const e = calc({ carbs: 55, glucose: 200, settings: { targetGlucose: 40 } })
  assert.equal(e.correctionDose, 0)
})

test('split: parts always add up to the total', () => {
  for (let carbs = 0; carbs <= 300; carbs += 7) {
    for (const glucose of [null, 75, 100, 140, 220, 380]) {
      for (const inc of [1, 0.5]) {
        const d = calc({ carbs, glucose, isSplit: true, settings: { doseIncrement: inc } })
        if (d.split) {
          assert.ok(d.now >= 0 && d.later > 0, JSON.stringify(d))
          assert.equal(Math.round((d.now + d.later) * 10) / 10, d.total, JSON.stringify(d))
          assert.ok(!d.capped)
        }
        assert.ok(d.total >= 0)
      }
    }
  }
})

test('split: correction goes up front, 60% of food now', () => {
  // food 16.73, corr 1.5: now = 10.04 + 1.5 = 11.5 → 12, later = 18 - 12 = 6
  const d = calc({ carbs: 92, glucose: 160, isSplit: true })
  assert.equal(d.split, true)
  assert.equal(d.total, 18)
  assert.equal(d.now, 12)
  assert.equal(d.later, 6)
  assert.equal(d.delay, 120)
})

test('split: second dose comes later for fattier, higher-protein meals', () => {
  const delay = (fat, protein) => calc({ carbs: 60, fat, protein, isSplit: true }).delay
  assert.equal(delay(15, 10), 120)   // never under 2 h
  assert.equal(delay(31, 25), 120)   // latte and croissant, 379
  assert.equal(delay(48, 45), 120)   // kebab and rice, 612
  assert.equal(delay(55, 50), 150)   // 695
  assert.equal(delay(70, 60), 180)   // 870
  assert.equal(delay(undefined, 30), 120)
  let last = 0
  for (let f = 0; f <= 150; f += 5) {
    const d = D.splitDelay(f, 30)
    assert.ok(d >= last && D.SPLIT_DELAYS.includes(d))
    last = d
  }
})

test('split skipped with a reason when it cannot work', () => {
  const small = calc({ carbs: 5, isSplit: true })
  assert.equal(small.split, false)
  assert.match(small.splitNote, /too small/)
  const capped = calc({ carbs: 250, isSplit: true })
  assert.equal(capped.split, false)
  assert.match(capped.splitNote, /cap/)
  const allNow = calc({ carbs: 10, glucose: 400, isSplit: true }) // food 1.8, corr 7.5 → now rounds to the whole 9u
  assert.equal(allNow.split, false)
  assert.match(allNow.splitNote, /nothing to give later/)
})

test('earlier insulin comes off a correction, never off food', () => {
  const at = o => calc({ carbs: 55, glucose: 200, ...o })      // food 10, correction 2.5
  assert.equal(at({}).total, 13)
  assert.equal(at({ active: 1.5 }).correctionDose, 1)
  assert.equal(at({ active: 1.5 }).correctionFull, 2.5)
  assert.equal(at({ active: 1.5 }).total, 11)
  assert.equal(at({ active: 9 }).correctionDose, 0)
  assert.equal(at({ active: 9 }).total, 10)
  assert.equal(at({ active: 9, glucose: 60 }).correctionDose, -1)     // a low reading still cuts the dose
  assert.equal(at({ active: NaN }).total, 13)
  for (let a = 0, last = 99; a <= 12; a += 0.25) { const t = at({ active: a }).total; assert.ok(t <= last && t >= 10); last = t }
})

test('warns about earlier insulin only when it matters', () => {
  const w = o => calc({ carbs: 55, ...o }).warnings.join(' ')
  assert.match(w({ active: 3 }), /Enter your glucose/)
  assert.equal(w({ active: 0.5 }), '')
  assert.equal(w({ active: 3, glucose: 110 }), '')
  assert.match(w({ active: 3, activeNoFood: 3, glucose: 110 }), /without food/)
  assert.equal(w({ active: 2, activeNoFood: 2, glucose: 200 }), '')
})

test('settings validation matches the calculator', () => {
  assert.equal(D.checkSetting('icr', '5.5').ok, true)
  assert.equal(D.checkSetting('icr', 0).ok, false)
  assert.equal(D.checkSetting('icr', 51).ok, false)
  assert.equal(D.checkSetting('targetGlucose', 60).ok, false)
  assert.equal(D.checkSetting('isf', 'x').ok, false)
  assert.equal(D.checkSetting('maxBolus', 0).ok, false)
})

test('insulin given prefers the confirmed dose; food insulin strips the correction', () => {
  assert.equal(D.insulinGiven({ total: 10 }), 10)
  assert.equal(D.insulinGiven({ total: 10, taken: 8 }), 8)
  assert.equal(D.insulinGiven({ total: 10, taken: 0 }), 0)
  assert.equal(D.insulinGiven(null), 0)
  assert.equal(D.foodInsulin({ total: 12, correctionDose: 2 }), 10)
  assert.equal(D.foodInsulin({ total: 8, correctionDose: -1 }), 9)
  assert.equal(D.foodInsulin({ total: 1, correctionDose: 3 }), 0)
})

test('correctionUnits is exact (unrounded)', () => {
  assert.equal(D.correctionUnits(160, S), 1.5)
  assert.equal(D.correctionUnits(90, S), -0.25)
  assert.equal(D.correctionUnits(null, S), 0)
  assert.equal(D.correctionUnits(5, S), 0)
})

test('splits only from 40 g of fat with some carbs', () => {
  assert.equal(D.shouldSplit({ carbs: 70, fat: 28, protein: 28 }), false)
  assert.equal(D.shouldSplit({ carbs: 70, fat: 39.9 }), false)
  assert.equal(D.shouldSplit({ carbs: 95, fat: 65 }), true)
  assert.equal(D.shouldSplit({ carbs: 20, fat: 40 }), true)
  assert.equal(D.shouldSplit({ carbs: 6, fat: 52 }), false)
  assert.equal(D.shouldSplit({ carbs: 60 }), false)
  assert.equal(D.shouldSplit(null), false)
})

test('active insulin falls from all to none over 6 h', () => {
  assert.equal(D.activeFraction(0), 1)
  assert.equal(D.activeFraction(-5), 1)
  assert.ok(Math.abs(D.activeFraction(90) - 0.609) < 0.001)
  assert.ok(D.activeFraction(359) < 0.001)
  assert.equal(D.activeFraction(360), 0)
  let last = 1
  for (let t = 5; t <= 360; t += 5) { const f = D.activeFraction(t); assert.ok(f <= last && f >= 0); last = f }
  const now = 1e12
  assert.equal(D.activeInsulin([{ units: 5, at: now }, { units: 3, at: now }, { units: 9, at: now - 7 * 3600e3 }], now), 8)
  assert.equal(D.activeInsulin([], now), 0)
})

const T = { icr: 7, isf: 43, targetGlucose: 120, doseIncrement: 1 }
const second = o => D.secondDose({ planned: 4, active: 8 * D.activeFraction(90), trend: null, settings: T, ...o })

test('second dose: active insulin cuts the planned amount', () => {
  const r = second({ glucose: 250 })   // 4 + 3.02 - 4.87 = 2.15
  assert.equal(r.units, 2)
  assert.equal(r.action, 'less')
  assert.equal(second({ glucose: 250, settings: { ...T, doseIncrement: 0.5 } }).units, 2)
  assert.equal(second({ glucose: 140 }).action, 'hold')
  assert.equal(second({ glucose: 100 }).units, 0)
})

test('second dose: lows, falling glucose and bad input never give units', () => {
  assert.equal(second({ glucose: 69 }).action, 'low')
  assert.equal(second({ glucose: 69, active: 0 }).units, 0)
  assert.equal(second({ glucose: 300, trend: 'falling' }).action, 'hold')
  for (const glucose of ['', null, 'x', 7.8, 700]) assert.equal(second({ glucose }).action, 'invalid')
  assert.equal(second({ glucose: 7.8 }).problem, 'mmol')
  assert.equal(second({ glucose: 250, settings: { ...T, isf: 0 } }).units, 0)
})

test('second dose never exceeds the plan, and rises with glucose', () => {
  let last = 0
  for (let g = 70; g <= 600; g += 5) {
    const u = second({ glucose: g }).units
    assert.ok(u >= last && u <= 4); last = u
  }
  assert.equal(last, 4)
  assert.equal(second({ glucose: 400, active: 0, trend: 'rising' }).action, 'planned')
})

test('injections are read from new, old and unconfirmed meals', () => {
  const ts = '2026-12-23T15:00:00Z', due = '2026-12-23T16:30:00Z', at = Date.parse(ts)
  const units = m => [...D.dosesOf({ timestamp: ts, splitDueAt: due, ...m })].map(d => d.units)
  const split = { split: true, now: 8, later: 4, total: 12 }
  assert.deepEqual(units({ dose: { total: 9 } }), [9])
  assert.deepEqual(units({ dose: split }), [8])
  assert.deepEqual(units({ dose: { ...split, taken: 12 } }), [8])                      // old: both parts logged up front
  assert.deepEqual(units({ dose: { ...split, taken: 12 }, splitTaken: true }), [8, 4])
  assert.deepEqual(units({ dose: { ...split, taken: 7, parts: true } }), [7])
  assert.deepEqual(units({ dose: { ...split, taken: 9, takenLater: 2, parts: true }, splitTaken: true }), [7, 2])
  assert.deepEqual(units({ dose: { ...split, taken: 7, takenLater: 0, parts: true }, splitTaken: true }), [7])
  const [a, b] = D.dosesOf({ timestamp: ts, splitDueAt: due, splitTakenAt: '2026-12-23T17:00:00Z', splitTaken: true, dose: { ...split, taken: 10, takenLater: 2, parts: true } })
  assert.equal(a.at, at); assert.equal(b.at, at + 7200e3)
  assert.equal(D.dosesOf(null).length, 0)
})

const now = { icr: 7.5, isf: 43, targetGlucose: 120, maxBolus: 18, doseIncrement: 1 }
test('setting changes: only touched values, with direction', () => {
  assert.equal(D.settingChanges(now, {}).changes.length, 0)
  assert.equal(D.settingChanges(now, { icr: '7.50', isf: 43, doseIncrement: 1 }).changes.length, 0)
  const { changes, errors } = D.settingChanges(now, { icr: '7', isf: '45', targetGlucose: '110', maxBolus: '20', doseIncrement: 0.5 })
  assert.equal(errors.length, 0)
  assert.equal(changes.map(c => `${c.key} ${c.from}>${c.to} ${c.more} ${c.big}`).join('|'),
    'icr 7.5>7 true false|isf 43>45 false false|targetGlucose 120>110 true false|maxBolus 18>20 true false|doseIncrement 1>0.5 null false')
})

test('setting changes: a slip is flagged as big, bad input is an error', () => {
  const one = d => D.settingChanges(now, d)
  for (const d of [{ icr: '1.5' }, { icr: '10' }, { isf: '4.3e1'.replace('4.3', '8') }, { targetGlucose: '141' }, { maxBolus: '38' }]) assert.equal(one(d).changes[0].big, true, JSON.stringify(d))
  for (const d of [{ icr: '6.5' }, { icr: '9' }, { targetGlucose: '140' }]) assert.equal(one(d).changes[0].big, false, JSON.stringify(d))
  for (const d of [{ icr: '' }, { icr: '75' }, { icr: '7abc' }, { isf: '4' }, { targetGlucose: 'x' }, { maxBolus: '0' }, { doseIncrement: 2 }]) {
    assert.equal(one(d).errors.length, 1, JSON.stringify(d)); assert.equal(one(d).changes.length, 0)
  }
  assert.equal(D.settingChanges({ icr: undefined }, { icr: '7' }).changes[0].big, true)
})

test('a dose worked out again keeps what was injected and leaves only the rest', () => {
  const settings = { icr: 7.5, isf: 45, targetGlucose: 120, maxBolus: 18, doseIncrement: 1 }
  const dose = (carbs, fat) => D.calculate({ carbs, fat, protein: 20, glucose: 120, isSplit: D.shouldSplit({ carbs, fat }), settings })
  const full = dose(60, 46), less = dose(45, 35), half = dose(30, 23)
  assert.deepEqual([full.now, full.later, less.total, less.split, half.total], [5, 3, 6, false, 4])
  const pick = d => [d.split, d.now, d.later, d.taken, d.parts, d.delay]
  const first = { ...full, taken: 5, parts: true }
  // First part logged, then less food with fat under the split limit: 1 u is still due
  const kept = D.carryLogged(less, first, false, 120)
  assert.deepEqual(pick(kept), [true, 5, 1, 5, true, 120])
  // Nothing left, then back to the full plate
  const none = D.carryLogged(half, kept, false, 120)
  assert.deepEqual(pick(none), [false, undefined, undefined, 5, true, undefined])
  assert.deepEqual(pick(D.carryLogged(full, none, false, 120)), [true, 5, 3, 5, true, 120])
  assert.deepEqual([...D.dosesOf({ timestamp: '2026-12-24T09:28:29Z', dose: kept }).map(d => d.units)], [5])
  // More food after one full dose: only the difference is due, and all 6 u count as active
  const more = D.carryLogged(full, { ...less, taken: 6 }, false, 120)
  assert.deepEqual(pick(more), [true, 6, 2, 6, true, 120])
  assert.deepEqual([...D.dosesOf({ timestamp: '2026-12-24T09:28:29Z', dose: more }).map(d => d.units)], [6])
  // Not logged, skipped, or already finished: the logged amounts are carried over as they are
  assert.deepEqual(pick(D.carryLogged(less, full, false, 120)), [false, undefined, undefined, undefined, undefined, undefined])
  assert.deepEqual(pick(D.carryLogged(less, { ...full, taken: 0, parts: true }, false, 120)), [false, undefined, undefined, 0, true, undefined])
  assert.deepEqual(pick(D.carryLogged(less, { ...full, taken: 8, takenLater: 3, parts: true }, true, 120)), [false, undefined, undefined, 8, true, undefined])
})
