// CarbLens Now widget: the Libre reading and its age, and one day chart with meals, doses, insulin still working, sleep and sport.
// It reads the files that CarbLens and libre/Code.gs keep in Google Drive, shows them, and never suggests a dose.
const LIBRE = "CarbLens Libre feed.json", WHOOP = "CarbLens WHOOP feed.json";
const MIN = 60000, HOUR = 3600000, FRESH = 10 * MIN, OLD = 30 * MIN;   // CarbLens never offers a reading over 10 minutes old for a dose
const M = Modifier, { Normal, SemiBold, Bold } = FontWeight, middle = Alignment.CenterVertically, P = ColorProvider;
const K = { ground: P("#2046B4", "#132D77"), ink: P("#FFFFFF", "#FFFFFF"), soft: P("#CED6EF", "#BDC5D9"), muted: P("#C7D1EC", "#A5AFCB"), box: P("#173796", "#0B1F5B"), line: P("#758CD0", "#6D7DAB"), accent: P("#F6DA6F", "#F6DA6F"), track: P("#4665C1", "#495D96"), mate2: P("#99EBAA", "#99EBAA"), onMate: P("#132D77", "#132D77") };
const say = (text, size, weight, color, m = M, more) => Text(String(text), m, { fontSize: size, fontWeight: weight, color, letterSpacing: 0, maxLines: 1, overflow: TextOverflow.Ellipsis, ...more });
const TREND = { "falling-fast": ["arrowDown", "falling fast"], falling: ["arrowDownRight", "falling"], steady: ["arrowRight", "steady"], rising: ["arrowUpRight", "rising"], "rising-fast": ["arrowUp", "rising fast"] };

// ── Reading Drive ──
const seen = r => { if (!r.text) return r.data; try { return JSON.parse(r.text); } catch { return r.data; } };
// Drive returns a file's text with Markdown escapes such as \[ in it. Those that JSON knows stay.
const plain = s => JSON.parse(s.replace(/\\([\s\S])/g, (all, c) => ('"\\/bfnrtu'.includes(c) ? all : c)));
async function file(id) {
  const d = seen(await connector.call("read_file_content", { fileId: id }));
  if (!d || typeof d.fileContent !== "string") throw new Error("Drive sent no file text");
  return plain(d.fileContent);
}
// The injections of one saved meal, as DoseMath.dosesOf in CarbLens has them.
function dosesOf(m) {
  const d = m.dose, at = Date.parse(m.timestamp);
  if (!d) return [];
  const logged = typeof d.taken === "number" && isFinite(d.taken), given = Math.max(0, (logged ? d.taken : d.total) || 0);
  if (!d.split && !d.parts) return [[at, given]];
  let first, second = 0;
  if (d.parts) { second = d.takenLater > 0 ? d.takenLater : 0; first = Math.max(0, given - second); }
  else { first = logged ? Math.min(d.taken, d.now) : d.now; if (m.splitTaken) second = logged ? Math.max(0, d.taken - first) : d.later; }
  return [[at, first], [Date.parse(m.splitTakenAt || m.splitDueAt || m.timestamp), second]];
}
// The share of a dose still to act after `min` minutes: DoseMath.activeFraction (6 hours, peak at 75 minutes).
function left(min) {
  if (min < 0 || min >= 360) return 0;
  const tau = 75 * (1 - 75 / 360) / (1 - 150 / 360), a = 2 * tau / 360, S = 1 / (1 - a + (1 + a) * Math.exp(-360 / tau));
  return 1 - S * (1 - a) * ((min * min / (tau * 360 * (1 - a)) - min / tau - 1) * Math.exp(-min / tau) + 1);
}
const sportName = s => (s === "ultimate" ? "Cricket" : s === "activity" || !s ? "Sport" : (s[0].toUpperCase() + s.slice(1)).replace(/[-_]/g, " "));
const long = ms => { const m = Math.round(ms / MIN); return m < 60 ? m + " min" : Math.floor(m / 60) + " h" + (m % 60 ? " " + m % 60 : ""); };

// ── Drawing ──
// room: the height that is left for all of it. What does not fit in it stays out, the glucose line never.
function chart(ctx, W, hours, room) {
  const fs = ctx.fontScale, o = { times: room >= 76 * fs, labels: room >= 104 * fs && W >= 90, axis: room >= 130 * fs && W >= 90, lanes: room >= 200 * fs };
  const s = ctx.state, to = ctx.now, from = to - hours * HOUR, gut = o.axis ? 30 : 0, PW = W - gut, x = t => (t - from) / (to - from) * PW, r1 = n => Math.round(n * 10) / 10;
  // One point for each stretch of time. A low in it is kept, never averaged away.
  const step = Math.max(5, hours * 60 / 150) * MIN, by = new Map();
  for (const [t, v] of s.readings) if (t >= from && t <= to) { const k = Math.floor(t / step), was = by.get(k); if (!was || !(was[1] < 80 && was[1] < v)) by.set(k, [t, v]); }
  const pts = [...by.values()], top = Math.max(220, ...pts.map(p => p[1] + 15)), foot = Math.min(50, ...pts.map(p => p[1] - 10)), y = v => (top - v) / (top - foot) * 100;
  const path = pts.map((p, i) => (!i || p[0] - pts[i - 1][0] > 45 * MIN ? "M" : "L") + r1(x(p[0])) + " " + r1(y(p[1]))).join("");   // broken where readings are missing
  const marks = s.meals.flatMap(m => [{ t: m.at, g: m.carbs, u: 0 }, ...m.doses.map(([t, u]) => ({ t, g: 0, u }))]).filter(k => (k.g || k.u) && k.t >= from && k.t <= to).sort((a, b) => a.t - b.t);
  const words = g => [g.g ? Math.round(g.g) + " g" : "", g.u ? r1(g.u) + " u" : ""].filter(Boolean).join(" · "), LABEL = Math.min(PW, 84 * fs);
  const start = t => (x(t) > PW / 2 ? x(t) - LABEL : x(t)), groups = [];
  for (const k of marks) { const g = groups[groups.length - 1]; if (g && start(k.t) < start(g.t) + LABEL + 4) { g.g += k.g; g.u += k.u; } else groups.push({ ...k }); }
  const last = pts[pts.length - 1], blind = last ? to - last[0] > FRESH : true, sayTime = t => new Intl.DateTimeFormat(ctx.locale, { hour: "numeric", minute: "2-digit", hourCycle: ctx.units.hours === 12 ? "h12" : "h23", timeZone: ctx.timeZone }).format(new Date(t));
  const plot = Canvas(M.weight(1).fillMaxHeight().semantics({ contentDescription: "Glucose, last " + hours + " hours" + (last ? ", from " + pts[0][1] + " to " + last[1] : "") }), { viewport: [PW, 100], contentScale: ContentScale.FillBounds }, d => {
    if (blind) d.drawRect({ color: K.box, topLeft: Offset(last ? x(last[0]) : 0, 0), size: Size(PW - (last ? x(last[0]) : 0), 100) });   // no reading for this time
    for (const v of [180, 70]) d.drawLine({ color: K.line, start: Offset(0, y(v)), end: Offset(PW, y(v)), strokeWidth: 1 });
    for (const k of marks) d.drawLine({ color: K.soft, start: Offset(x(k.t), 0), end: Offset(x(k.t), 100), strokeWidth: 1.5 });
    if (pts.length > 1) d.drawPath({ path: Path(path), color: K.accent, style: Stroke({ width: 3, cap: StrokeCap.Round, join: StrokeJoin.Round }) });
    if (last) d.drawLine({ color: K.accent, start: Offset(x(last[0]) - 0.1, y(last[1])), end: Offset(x(last[0]), y(last[1])), strokeWidth: 10, cap: StrokeCap.Round });
  });
  const tick = (v, share) => Box(M.weight(share).fillMaxWidth(), { contentAlignment: Alignment.BottomStart }, say(v, 13, Normal, K.muted));
  const strip = (high, ...kids) => Row(M.fillMaxWidth().height(high), gut ? Spacer(M.width(gut)) : null, Box(M.weight(1).fillMaxHeight(), kids));

  // Insulin still working: only when every meal of the last day was read, so that it is never shown too low.
  const doses = s.meals.flatMap(m => m.doses), N = 72, act = Array.from({ length: N + 1 }, (_, i) => { const t = from + (to - from) * i / N; return doses.reduce((a, [at, u]) => a + u * left((t - at) / MIN), 0); }), most = Math.max(...act);
  const insulin = o.lanes && !s.partial && most >= 0.05 ? [Spacer(M.height(6)), say(PW < 100 ? "Insulin" : PW < 170 ? "Insulin working" : "Insulin still working", 13, Normal, K.soft, M.padding({ start: gut })), Spacer(M.height(2)),
    strip(22, Canvas(M.fillMaxSize().semantics({ contentDescription: "Insulin still working over time" }), { viewport: [N, 100], contentScale: ContentScale.FillBounds }, d => d.drawPath({ path: Path("M0 100" + act.map((u, i) => "L" + i + " " + r1(100 - u / most * 96)).join("") + "L" + N + " 100Z"), color: K.track })))] : null;

  const blocks = [...s.sleeps.map(b => ({ ...b, name: "Sleep", fill: K.box, ink: K.ink })), ...s.sports.map(b => ({ ...b, fill: K.mate2, ink: K.onMate }))].filter(b => b.b > from && b.a < to);
  const lane = o.lanes && blocks.length ? [Spacer(M.height(6)), strip(22 * Math.min(ctx.fontScale, 1.3), blocks.map(b => { const l = Math.max(0, x(b.a)), w = Math.max(6, Math.min(PW, x(b.b)) - l);
    return Box(M.absoluteOffset(Math.min(l, PW - w), 0).width(w).fillMaxHeight().background(b.fill, RoundedCornerShape(6)).semantics({ contentDescription: b.name + ", " + long(b.b - b.a) }), { contentAlignment: Alignment.Center }, w > (b.name.length * 8 + 10) * ctx.fontScale ? say(b.name, 13, Normal, b.ink) : null); }))] : null;

  return CompositionLocalProvider(LocalLayoutDirection.provides(LayoutDirection.Ltr), Column(M.weight(1).fillMaxWidth(),
    o.labels && groups.length && PW >= 80 * fs ? strip(18 * ctx.fontScale, groups.map(g => Box(M.absoluteOffset(Math.max(0, Math.min(PW - LABEL, start(g.t))), 0).width(LABEL), { contentAlignment: x(g.t) > PW / 2 ? Alignment.CenterEnd : Alignment.CenterStart }, say(words(g), 13, SemiBold, K.ink)))) : null,
    Row(M.weight(1).fillMaxWidth(), gut ? Column(M.width(gut).fillMaxHeight(), tick("180", y(180)), tick("70", y(70) - y(180)), Spacer(M.weight(100 - y(70)))) : null, plot),
    insulin, lane,
    o.times ? Row(M.fillMaxWidth().padding({ start: gut, top: 4 }), { horizontalArrangement: Arrangement.SpaceBetween }, say(hours + " h ago", 13, Normal, K.muted), PW > 150 * fs ? say(sayTime(to), 13, Normal, K.muted) : null) : null));
}

widget = {
  initialState: { latest: null, readings: [], meals: [], sleeps: [], sports: [], day: null, partial: true, trouble: false },
  refreshMinutes: 5,
  actions: { async refresh(ctx) { await widget.load(ctx); } },
  async load(ctx) {
    const s = ctx.state, now = Date.now(), since = new Date(Math.floor(now / HOUR) * HOUR - 30 * HOUR).toISOString();
    const found = seen(await connector.call("search_files", { query: "(title = '" + LIBRE + "' or title = '" + WHOOP + "' or (title contains 'meal' and createdTime > '" + since + "')) and mimeType = 'application/json' and owner = 'me' and trashed = false", orderBy: "modifiedTime desc", excludeContentSnippets: true, pageSize: 30 }));
    if (!found || typeof found !== "object" || (found.files && !Array.isArray(found.files))) throw new Error("Drive search failed");
    const files = found.files ?? [], one = title => files.find(f => f.title === title);
    if (!one(LIBRE)) throw new Error("No Libre file in Drive");
    // A changed meal is a new file, and its old one can stay for a while: the newest of each meal counts.
    const names = new Set(), mealFiles = files.filter(f => /^meal \d{4}-\d\d-\d\d .*\.json$/.test(f.title ?? "") && !names.has(f.title.slice(-13)) && names.add(f.title.slice(-13)));
    const known = mealFiles.map(f => s.meals.find(m => m.id === f.id)), fresh = mealFiles.filter((f, i) => !known[i]).slice(0, 5);
    const [libre, whoop, ...meals] = await Promise.all([file(one(LIBRE).id), one(WHOOP) ? file(one(WHOOP).id).catch(() => null) : null, ...fresh.map(f => file(f.id).catch(() => null))]);

    const okTime = t => typeof t === "number" && isFinite(t) && t <= now + 2 * MIN, okValue = v => typeof v === "number" && v >= 20 && v <= 600;
    if (!libre || libre.v !== 1 || !Array.isArray(libre.readings)) throw new Error("The Libre file has another form");
    const l = libre.latest;
    s.latest = l && okTime(l.at) && okValue(l.value) ? { value: l.value, at: l.at, trend: TREND[l.trend] ? l.trend : null } : null;
    s.readings = libre.readings.filter(r => Array.isArray(r) && okTime(r[0]) && okValue(r[1]) && r[0] > now - 25 * HOUR).sort((a, b) => a[0] - b[0]).slice(-600);
    s.trouble = !!libre.problem;

    const read = meals.map((m, i) => (m && isFinite(Date.parse(m.timestamp)) ? { id: fresh[i].id, at: Date.parse(m.timestamp), carbs: Number(m.nutrition?.carbs) || 0, doses: dosesOf(m).filter(([t, u]) => u > 0 && isFinite(t)) } : null)).filter(Boolean);
    s.meals = [...known.filter(Boolean), ...read];
    s.partial = !!found.nextPageToken || s.meals.length < mealFiles.length;

    if (whoop && Array.isArray(whoop.days) && Array.isArray(whoop.workouts)) {
      s.sleeps = whoop.days.filter(d => d.sleepMin > 0 && d.at > now - 48 * HOUR).map(d => { const a = d.sleepFrom || d.at; return { a, b: d.sleepTo || a + d.sleepMin * MIN }; });
      s.sports = whoop.workouts.filter(w => w.end > now - 25 * HOUR).slice(0, 12).map(w => ({ a: w.start, b: w.end, name: sportName(w.sport) }));
      const d = whoop.days.find(e => e.recovery != null && e.at > now - 36 * HOUR);
      s.day = d ? { recovery: d.recovery, sleep: d.sleepMin, strain: d.strain, at: d.at } : null;
    }
  },
  // The reading ages with no new load: the picture changes at 10 and 30 minutes, and the chart shows the growing gap.
  timeline(ctx) {
    const at = ctx.state.latest?.at ?? ctx.now, ages = [10, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];
    return ages.map(m => ({ at: at + m * MIN + 1000, state: {} })).filter(e => e.at > ctx.now);
  },
  render(ctx) {
    const s = ctx.state, l = s.latest, f = ctx.size, W0 = ctx.width, H = ctx.height, fs = ctx.fontScale, E = W0 < 150 || H < 130 ? 16 : 20, W = W0 - 2 * E, small = f === "small", flat = H < 160, wide = f === "wide" || f === "large";
    const age = l ? ctx.now - l.at : Infinity, dim = age > FRESH, old = age > OLD, tiny = W < 130;
    const again = IconButton(M.size(20).requiredSize(32), { onClick: action("refresh") }, Icon("arrowClockwise", M.size(20), { bold: true, tint: K.soft, contentDescription: "Refresh" }));
    const name = !l ? "Glucose" : old ? (tiny ? "Old" : s.trouble && wide ? "Libre feed stopped" : "Old reading") : "Glucose";
    const arrow = l && !dim && l.trend ? Icon(TREND[l.trend][0], M.size(20), { bold: true, tint: K.ink, contentDescription: TREND[l.trend][1] }) : null;
    const title = Row(M, { verticalAlignment: middle, horizontalArrangement: Arrangement.spacedBy(4) }, old && l ? Icon("warning", M.size(20), { tint: K.accent, bold: true }) : null, say(name, tiny ? 13 : 15, old && l ? Bold : Normal, old && l ? K.accent : K.soft), f === "large" ? null : arrow);
    const value = l ? Row(M, { verticalAlignment: middle, horizontalArrangement: Arrangement.spacedBy(4) },
      say(l.value, 34, dim ? Normal : Bold, dim ? K.muted : K.ink), f === "large" ? arrow : null, tiny ? null : say("mg/dL", 13, Normal, K.soft))
      : say(ctx.loadError ? "No reading" : "One moment", tiny ? 15 : 20, Bold, K.ink, M, { maxLines: 2 });
    // The age ticks by itself, so it stays true when the phone holds back a load.
    const tint = dim ? K.accent : K.soft, since = l ? Row(M, Chronometer({ base: l.at, color: tint, fontSize: 13, fontWeight: dim ? Bold : Normal }), say(" ago", 13, dim ? Bold : Normal, tint)) : null;
    const root = (...kids) => Surface({ color: K.ground, contentColor: K.ink }, Column(M.fillMaxSize().padding({ horizontal: E, vertical: flat ? 12 : E }), kids));

    const high = H - 2 * (flat ? 12 : E), headHigh = 78 * fs, side = 116 * Math.min(fs, 1.25);
    if (f === "wide") return root(Row(M.fillMaxSize(), { horizontalArrangement: Arrangement.spacedBy(12) },
      Column(M.width(side).fillMaxHeight(), title, value, since, flat ? null : [Spacer(M.weight(1)), again]), Column(M.weight(1).fillMaxHeight(), chart(ctx, W - side - 12 - (flat ? 32 : 0), 12, high)), flat ? again : null));
    if (small) return root(Row(M.fillMaxWidth(), Column(M.weight(1), title, value), again), since, Spacer(M.height(8)), chart(ctx, W, 6, 0));
    const head = [Row(M.fillMaxWidth(), Column(M.weight(1), title, value), again), since];
    const facts = s.day && ctx.now - s.day.at < 36 * HOUR && high >= 340 * fs ? [["Recovery", s.day.recovery + "%"], ["Slept", s.day.sleep ? long(s.day.sleep * MIN) : null], ["Strain", s.day.strain]].filter(p => p[1] != null) : [];
    const fact = ([k, v]) => f === "tall" ? Row(M.fillMaxWidth(), say(k, 13, Normal, K.soft, M.weight(1)), say(v, 13, SemiBold, K.ink)) : Column(M.weight(1), { verticalArrangement: Arrangement.spacedBy(4) }, say(k, 13, Normal, K.soft), say(v, 15, SemiBold, K.ink));
    return root(head, Spacer(M.height(12)), chart(ctx, W, f === "large" ? 24 : 12, high - headHigh - 12 - (facts.length ? 12 + (f === "tall" ? 58 : 40) * fs : 0)),
      facts.length ? [Spacer(M.height(12)), f === "tall" ? Column(M.fillMaxWidth(), { verticalArrangement: Arrangement.spacedBy(4) }, facts.map(fact)) : Row(M.fillMaxWidth(), facts.map(fact))] : null);
  },
};
