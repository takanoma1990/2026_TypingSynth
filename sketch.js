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
let statusL, editorArea, scaleSel, sampleSel;
let rmin, rmax, dsend, dfb, pan, rev, toneVol, smpVol;

function setup() {
  noCanvas();
  const app = createDiv().id('app');
  statusL = createP('サウンド読み込み中...').parent(app).class('status');

  buildAudioGraph();
  loadSounds();

  // sliderRow(親, 名前, min, max, 初期値, step, 変更時の処理)
  rmin    = sliderRow(app, 'rand.i min',  40, 80,  46, 1);
  rmax    = sliderRow(app, 'rand.i max',  50, 90,  78, 1);
  toneVol = sliderRow(app, 'tone vol',     0, 1, 0.5, 0.01);
  smpVol  = sliderRow(app, 'sample vol',   0, 1, 0.5, 0.01);
  dsend   = sliderRow(app, 'delay send',   0, 0.9, 0.35, 0.01, v => setGain(delaySend, v));
  dfb     = sliderRow(app, 'delay fb',     0, 0.9, 0.3,  0.01, v => setGain(delayFb, v));
  pan     = sliderRow(app, 'pan rand',     0, 1, 0.6, 0.01);
  rev     = sliderRow(app, 'reverb send',  0, 1, 0.45, 0.01, v => setGain(revSend, v));

  scaleSel = selectRow(app, 'scale', Object.keys(SCALES));
  sampleSel = selectRow(app, 'sample', ['ランダム', ...SOUND_FILES.map(f => f.split('/').pop())]);

  editorArea = createElement('textarea').parent(app);
  editorArea.elt.addEventListener('keydown', onKey);
  // iOSでは入力欄をタップした時点で音声を有効化しておく
  editorArea.elt.addEventListener('pointerdown', () => ctx.resume());

  createButton('保存').parent(app).mousePressed(saveText);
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
  if (e.repeat) return;
  if (ctx.state !== 'running') ctx.resume(); // 最初のキー入力で音声を有効化

  const t = ctx.currentTime;
  const w = pan.value();
  const p = ctx.createStereoPanner();
  p.pan.value = random(-w, w);
  p.connect(bus);

  playTone(t, p);
  playSample(t, p);
  setTimeout(() => p.disconnect(), 1200); // 鳴り終わったら外す
}

// rand.i → スケール補正 → mtof → osc~ × vline~（1 4, 0 100 3）
function playTone(t, out) {
  const vol = toneVol.value();
  if (vol <= 0) return;

  let lo = rmin.value(), hi = rmax.value();
  if (lo > hi) [lo, hi] = [hi, lo];
  const note = quantize(floor(random(lo, hi + 1)), SCALES[scaleSel.value()]);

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
function playSample(t, out) {
  const vol = smpVol.value();
  const loaded = buffers.filter(b => b);
  if (vol <= 0 || loaded.length === 0) return;

  const choice = sampleSel.value();
  const buf = choice === 'ランダム'
    ? random(loaded)
    : buffers[SOUND_FILES.findIndex(f => f.endsWith(choice))];
  if (!buf) return;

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

// ===== UI =====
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
`# rand.i min : ${rmin.value()}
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