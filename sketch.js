// キーストローク → 音（p5.js + p5.sound のみ。Pd・MIDI不要）
// Pdパッチ keystr2midi_4ch.pd の内容を Web Audio で再構成したもの
//
// [キー入力] ─┬─ rand.i → スケール補正 → mtof → sine（4ms / 100ms のエンベロープ）─┐
//             └─ サウンドファイル再生（3ms / 1000ms のエンベロープ）───────────┤
//                                                                    ランダムパン
//                                         ┌──────────────────────────────┤
//                                       dry      delay send(150ms, fb)   reverb send
//                                         └──────────── limiter → 出力 ──────┘

// ===== 設定 =====
const SOUND_FILES = [
  'sounds/sound1.wav',
  'sounds/sound2.wav',
  'sounds/sound3.wav',
  'sounds/sound4.wav',
  'sounds/sound5.wav',
];
const DELAY_TIME = 0.15; // 秒（Pdの sig~ 150）
const KEY_RANGE = 40;    // キーモードの音域：最低音 〜 最低音 + KEY_RANGE

// 12音 → スケール音への置き換え表（Pdの pd scale_xxx と同じ対応）
const SCALES = {
  'ヨナ抜き長音階': [0, 0, 2, 2, 4, 4, 7, 7, 7, 9, 9, 9],
  'ヨナ抜き短音階': [0, 0, 2, 2, 3, 3, 7, 7, 7, 8, 8, 8],
  '長音階':         [0, 0, 2, 2, 4, 4, 5, 7, 7, 9, 9, 11],
  '短音階':         [0, 0, 2, 2, 3, 3, 5, 7, 7, 8, 8, 10],
};

// ===== 状態 =====
let ctx, bus, delaySend, delayFb, revSend;
let buffers = [];          // 読み込んだ AudioBuffer（SOUND_FILES と同じ順）
let statusL, logInfo, editorArea, modeSel, scaleSel, sampleSel, recBtn, playBtn;
let rmin, rmax, dsend, dfb, pan, rev, toneVol, smpVol;

// 記録・再生
// log = { initText, duration, events }
//   events: { type:'key',  t, kv, r, pr }           … 打鍵（キーの値と乱数。音は鳴らす時点のUIで決まる）
//           { type:'text', t, pos, del, ins }      … テキストの変化（差分）
let log = null;
let rec = null;      // 記録中 { t0, initText, prevText, events }
let playing = null;  // 再生中 { start, i, savedText }
const LOOKAHEAD = 0.1; // 再生時に音を先読みでスケジュールする幅（秒）

function setup() {
  noCanvas();
  const app = createDiv().id('app');
  statusL = createP('サウンド読み込み中...').parent(app).class('status');

  buildAudioGraph();
  loadSounds();

  // ノートの決め方：ランダム（rand.i min〜max）／キー（キーの値 % (KEY_RANGE+1) + 最低音）
  modeSel = selectRow(app, 'note mode', ['ランダム', 'キー']);
  modeSel.changed(updateModeUI);

  // sliderRow(親, 名前, min, max, 初期値, step, 変更時の処理)
  rmin    = sliderRow(app, 'rand.i min',  40, 80,  46, 1);
  rmax    = sliderRow(app, 'rand.i max',  50, 90,  78, 1);
  updateModeUI();
  toneVol = sliderRow(app, 'tone vol',     0, 1, 0.5, 0.01);
  smpVol  = sliderRow(app, 'sample vol',   0, 1, 0.5, 0.01);
  dsend   = sliderRow(app, 'delay send',   0, 0.9, 0.35, 0.01, v => setGain(delaySend, v));
  dfb     = sliderRow(app, 'delay fb',     0, 0.9, 0.3,  0.01, v => setGain(delayFb, v));
  pan     = sliderRow(app, 'pan rand',     0, 1, 0.6, 0.01);
  rev     = sliderRow(app, 'reverb send',  0, 1, 0.45, 0.01, v => setGain(revSend, v));

  scaleSel = selectRow(app, 'scale', Object.keys(SCALES));
  sampleSel = selectRow(app, 'sample', SOUND_FILES.map(f => f.split('/').pop()));

  editorArea = createElement('textarea').parent(app);
  editorArea.elt.addEventListener('keydown', onKey);
  // iOSでは入力欄をタップした時点で音声を有効化しておく
  editorArea.elt.addEventListener('pointerdown', () => ctx.resume());
  editorArea.elt.addEventListener('input', onTextInput);

  // ログ読込用（非表示のファイル選択）
  const fileIn = createElement('input').parent(app)
    .attribute('type', 'file').attribute('accept', '.json,application/json')
    .style('display', 'none');
  fileIn.elt.addEventListener('change', () => loadLog(fileIn.elt));

  const btns = createDiv().parent(app).class('buttons');
  recBtn  = button(btns, '● 記録', toggleRec);
  playBtn = button(btns, '▶ 再生', togglePlay);
  button(btns, 'ログ保存', saveLog);
  button(btns, 'ログ読込', () => fileIn.elt.click());
  button(btns, 'テキスト保存', saveText);

  logInfo = createP('').parent(app).class('status');
  updateLogInfo();
}

// 再生中は毎フレーム、時刻が来たイベントを処理する
function draw() {
  if (!playing) return;
  const now = ctx.currentTime;
  const evs = log.events;

  while (playing.i < evs.length) {
    const ev = evs[playing.i];
    const when = playing.start + ev.t;
    if (ev.type === 'key') {
      if (when > now + LOOKAHEAD) break;
      trigger(Math.max(when, now), ev); // 音は先読みして正確な時刻に鳴らす
    } else {
      if (when > now) break;
      applyText(ev);
    }
    playing.i++;
  }
  if (playing.i >= evs.length && now >= playing.start + log.duration) stopPlayback();
}

// ===== オーディオ経路（Pdの delwrite~/delread4~、hv.reverb~ 部分） =====
function buildAudioGraph() {
  ctx = getAudioContext();

  // 出力段：クリップ防止のリミッター
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.ratio.value = 20;
  limiter.knee.value = 1;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.1;
  limiter.connect(ctx.destination);

  // 各ボイスはパン後にこの bus に入る
  bus = ctx.createGain();
  bus.connect(limiter); // dry

  // ディレイ（send → delay ⇄ feedback）
  delaySend = ctx.createGain();
  const delay = ctx.createDelay(1.0);
  delay.delayTime.value = DELAY_TIME;
  delayFb = ctx.createGain();
  bus.connect(delaySend);
  delaySend.connect(delay);
  delay.connect(delayFb);
  delayFb.connect(delay);
  delay.connect(limiter);

  // リバーブ（ノイズを減衰させたインパルス応答で畳み込み）
  revSend = ctx.createGain();
  const conv = ctx.createConvolver();
  conv.buffer = makeImpulse(3, 2);
  bus.connect(revSend);
  revSend.connect(conv);
  conv.connect(limiter);
}

function makeImpulse(seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const ir = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
  }
  return ir;
}

function setGain(node, v) {
  node.gain.setTargetAtTime(v, ctx.currentTime, 0.02);
}

// ===== サウンドファイル読み込み（Pdの soundfiler） =====
function loadSounds() {
  let done = 0, failed = [];
  SOUND_FILES.forEach((path, i) => {
    fetch(path)
      .then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
      .then(ab => ctx.decodeAudioData(ab))
      .then(buf => { buffers[i] = buf; })
      .catch(() => failed.push(path))
      .finally(() => {
        done++;
        if (done < SOUND_FILES.length) return;
        const ok = buffers.filter(b => b).length;
        statusL.html(failed.length
          ? `サウンド ${ok}/${SOUND_FILES.length} 読み込み（失敗: ${failed.join(', ')}）`
          : `サウンド ${ok} 個読み込み完了`);
      });
  });
}

// ===== キー入力 → 発音 =====
function onKey(e) {
  if (e.repeat || playing) return;
  if (ctx.state !== 'running') ctx.resume(); // 最初のキー入力で音声を有効化

  const ev = makeKeyEvent(e);
  if (rec) {
    ev.t = elapsed();
    rec.events.push(ev);
    updateLogInfo();
  }
  trigger(ctx.currentTime, ev);
}

// 1打鍵分の「元の値」だけを記録する（キーの値と乱数）
// 音高・パン・音源は鳴らす時点のUIから決めるので、再生中にUIを変えると音も変わる
function makeKeyEvent(e) {
  return {
    type: 'key',
    kv: keyValue(e),          // キーの値
    r: Math.random(),         // ランダムモードのノート用（0〜1）
    pr: Math.random() * 2 - 1 // パン用（-1〜1）
  };
}

// 元の値 + 現在のUI → 音高・パン・音源
function resolveSound(ev) {
  if (ev.kv === undefined) return ev; // 以前の形式のログ（決定済みの値をそのまま使う）

  let raw;
  if (modeSel.value() === 'キー') {
    raw = rmin.value() + ev.kv % (KEY_RANGE + 1);
  } else {
    let lo = rmin.value(), hi = rmax.value();
    if (lo > hi) [lo, hi] = [hi, lo];
    raw = lo + Math.min(floor(ev.r * (hi - lo + 1)), hi - lo);
  }
  return {
    note: quantize(raw, SCALES[scaleSel.value()]),
    pan: ev.pr * pan.value(),
    sample: sampleSel.value(),
  };
}

// キーの値（Pdの [key] と同じく文字コード）
function keyValue(e) {
  if (e.key.length === 1) return e.key.charCodeAt(0);  // 半角英数・記号・スペース
  const m = e.code.match(/^(Key|Digit|Numpad)(.)$/);   // 日本語入力中は e.key が 'Process' になるので
  if (m) return m[2].toLowerCase().charCodeAt(0);      // 物理キーから文字コードを求める
  return e.keyCode;                                    // Enter・Backspace など
}

// キーモードでは rand.i max を使わないので薄く表示して無効にする
function updateModeUI() {
  if (!rmax) return;
  const keyMode = modeSel.value() === 'キー';
  rmax.elt.disabled = keyMode;
  rmax.elt.parentElement.classList.toggle('disabled', keyMode);
}

// 時刻 t に1打鍵分を鳴らす（入力時・再生時の共通処理）
function trigger(t, ev) {
  const s = resolveSound(ev);
  const p = ctx.createStereoPanner();
  p.pan.value = s.pan;
  p.connect(bus);

  playTone(t, s.note, p);
  playSample(t, s.sample, p);
  const wait = (t - ctx.currentTime) * 1000 + 1200;
  setTimeout(() => p.disconnect(), wait); // 鳴り終わったら外す
}

// mtof → osc~ × vline~（1 4, 0 100 3）
function playTone(t, note, out) {
  const vol = toneVol.value();
  if (vol <= 0) return;

  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = 440 * Math.pow(2, (note - 69) / 12);

  const env = ctx.createGain();
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(vol, t + 0.004);
  env.gain.linearRampToValueAtTime(0, t + 0.104);

  osc.connect(env);
  env.connect(out);
  osc.start(t);
  osc.stop(t + 0.12);
  osc.onended = () => env.disconnect();
}

// tabplay~ × vline~（1 3, 0 1000 3）
function playSample(t, sample, out) {
  const vol = smpVol.value();
  if (vol <= 0) return;

  const buf = buffers[SOUND_FILES.findIndex(f => f.endsWith(sample))];
  if (!buf) return; // 未読み込み・読み込み失敗時は鳴らさない

  const src = ctx.createBufferSource();
  src.buffer = buf;

  const env = ctx.createGain();
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(vol, t + 0.003);
  env.gain.linearRampToValueAtTime(0, t + 1.003);

  src.connect(env);
  env.connect(out);
  src.start(t);
  src.stop(t + 1.01);
  src.onended = () => env.disconnect();
}

// 12音をスケール音に置き換え（Pdの pd scale：%12 と /12 に分けて足し直す）
function quantize(n, scale) {
  return floor(n / 12) * 12 + scale[n % 12];
}

// ===== 記録 =====
function elapsed() {
  return (performance.now() - rec.t0) / 1000;
}

function toggleRec() {
  if (rec) {
    log = { initText: rec.initText, duration: elapsed(), events: rec.events };
    rec = null;
  } else {
    if (playing) stopPlayback();
    const text = editorArea.value();
    rec = { t0: performance.now(), initText: text, prevText: text, events: [] };
  }
  updateButtons();
  updateLogInfo();
}

// テキストの変化を差分で記録（日本語入力の変換途中も含む）
function onTextInput() {
  if (!rec) return;
  const text = editorArea.value();
  rec.events.push({ type: 'text', t: elapsed(), ...diffText(rec.prevText, text) });
  rec.prevText = text;
}

// 前後の一致部分を除いた「pos から del 文字消して ins を入れる」形にする
function diffText(a, b) {
  const min = Math.min(a.length, b.length);
  let s = 0;
  while (s < min && a[s] === b[s]) s++;
  let e = 0;
  while (e < min - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return { pos: s, del: a.length - s - e, ins: b.slice(s, b.length - e) };
}

// ===== 再生 =====
function togglePlay() {
  if (playing) { stopPlayback(); return; }
  if (!log || log.events.length === 0) return;
  if (rec) toggleRec();

  ctx.resume();
  playing = { start: ctx.currentTime + LOOKAHEAD, i: 0, savedText: editorArea.value() };
  editorArea.value(log.initText);
  editorArea.elt.readOnly = true; // 再生中は入力不可
  updateButtons();
}

// 再生終了・停止時は、再生前のテキストに戻す
function stopPlayback() {
  editorArea.value(playing.savedText);
  editorArea.elt.readOnly = false;
  playing = null;
  updateButtons();
}

function applyText(ev) {
  const s = editorArea.value();
  const next = s.slice(0, ev.pos) + ev.ins + s.slice(ev.pos + ev.del);
  editorArea.value(next);
  const caret = ev.pos + ev.ins.length;
  editorArea.elt.setSelectionRange(caret, caret);
}

// ===== ログの保存・読込 =====
function saveLog() {
  if (!log) return;
  saveJSON(log, 'typing-log.json');
}

function loadLog(input) {
  const f = input.files[0];
  input.value = ''; // 同じファイルを続けて選べるように
  if (!f) return;
  f.text()
    .then(s => {
      const l = JSON.parse(s);
      if (typeof l.initText !== 'string' || !Array.isArray(l.events)) throw new Error();
      if (playing) stopPlayback();
      log = l;
      updateLogInfo();
    })
    .catch(() => logInfo.html('ログを読み込めませんでした'));
}

// ===== UI =====
function updateButtons() {
  recBtn.html(rec ? '■ 記録停止' : '● 記録');
  recBtn.elt.classList.toggle('active', !!rec);
  playBtn.html(playing ? '■ 停止' : '▶ 再生');
  playBtn.elt.classList.toggle('active', !!playing);
}

function updateLogInfo() {
  if (rec) {
    const n = rec.events.filter(e => e.type === 'key').length;
    logInfo.html(`記録中… ${n} 打鍵`);
  } else if (log) {
    const n = log.events.filter(e => e.type === 'key').length;
    logInfo.html(`ログ：${n} 打鍵 / ${log.duration.toFixed(1)} 秒`);
  } else {
    logInfo.html('ログなし');
  }
}

function button(parent, label, fn) {
  const b = createButton(label).parent(parent);
  b.elt.addEventListener('click', fn);
  return b;
}

function sliderRow(parent, name, min, max, init, step, onChange) {
  const row = createDiv().parent(parent).class('row');
  const label = createSpan().parent(row).class('label');
  const s = createSlider(min, max, init, step).parent(row);
  const digits = step < 1 ? 2 : 0;

  const update = () => {
    label.html(name + ' ' + s.value().toFixed(digits));
    if (onChange) onChange(s.value());
  };
  s.input(update);
  update();
  return s;
}

function selectRow(parent, name, items) {
  const row = createDiv().parent(parent).class('row');
  createSpan(name).parent(row).class('label');
  const sel = createSelect().parent(row);
  items.forEach(it => sel.option(it));
  return sel;
}

// テキスト＋各パラメータ値を保存
function saveText() {
  const header =
`# note mode  : ${modeSel.value()}
# rand.i min : ${rmin.value()}
# rand.i max : ${rmax.value()}
# tone vol   : ${toneVol.value().toFixed(2)}
# sample vol : ${smpVol.value().toFixed(2)}
# delay send : ${dsend.value().toFixed(2)}
# delay fb   : ${dfb.value().toFixed(2)}
# pan rand   : ${pan.value().toFixed(2)}
# rev send   : ${rev.value().toFixed(2)}
# scale      : ${scaleSel.value()}
# sample     : ${sampleSel.value()}
`;
  saveStrings((header + editorArea.value()).split('\n'), 'typing', 'txt');
}