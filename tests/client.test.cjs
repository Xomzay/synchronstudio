const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = path.join(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function app(t, exports = '', url = 'https://synchron-studio.github.io/synchronstudio/') {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
    url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole
  });
  const w = dom.window;
  t.after(() => { w.close(); assert.deepEqual(errors, [], 'no uncaught client startup errors'); });
  w.requestAnimationFrame = () => 0;
  w.cancelAnimationFrame = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get: (target, key) => target[key] ?? (() => {})
  });
  w.HTMLMediaElement.prototype.load = function () {};
  w.HTMLMediaElement.prototype.pause = function () {};
  w.HTMLMediaElement.prototype.play = async function () {};
  w.URL.createObjectURL = () => 'blob:test-video';
  w.URL.revokeObjectURL = () => {};
  w.Blob = Blob;
  w.TextEncoder = TextEncoder;
  w.fetch = async url => {
    if (String(url).includes('scenes-index')) return { ok: true, json: async () => [] };
    throw new Error('Unexpected test fetch: ' + url);
  };
  class Peer { on() {} destroy() {} }
  w.Peer = Peer;
  w.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'audio/mp4'; }
    constructor(stream) { if (!stream) throw Error('Missing stream'); this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.onstop?.(); }
  };
  w.AudioContext = class {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve({ duration: 1 }); }
  };
  w.eval(fs.readFileSync(path.join(root, 'i18n.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(root, 'reliability.js'), 'utf8') + '\n' +
    fs.readFileSync(path.join(root, 'client.js'), 'utf8') + '\n' + exports);
  return w;
}

test('whole client starts with Safari recording format support', t => {
  const w = app(t, 'window.testMime = pickMime(); window.testVersion = APP_VERSION; window.latestPatch = PATCH_NOTES[0].v;');
  assert.equal(w.testMime, 'audio/mp4');
  assert.ok(w.document.getElementById('patchnotes-btn').textContent.includes(w.testVersion));
  assert.equal(w.latestPatch, w.testVersion);
  assert.ok(w.document.querySelector('script[src^="client.js?"]').src.endsWith('v=' + w.testVersion));
  assert.ok(w.document.querySelector('script[src^="reliability.js?"]').src.endsWith('v=' + w.testVersion));
});

test('scene updates refresh dialogue timings and reuse them within the release', async t => {
  const w = app(t, `usingSceneIndex = true; sceneList = [];
    window.ensureLines = ensureSceneLines; window.release = APP_VERSION;`);
  const requests = [];
  const updatedLines = [{t:130.365,end:137.482,chars:[0],text:'Updated scene'}];
  w.fetch = async url => {
    requests.push(url);
    return new Response(JSON.stringify({id:'aottraitor',lines:updatedLines}));
  };
  const first = {id:'aottraitor'}, second = {id:'aottraitor'};
  await w.ensureLines(first);
  await w.ensureLines(second);
  assert.deepEqual(requests, ['scenedata/aottraitor.json?v=' + w.release]);
  assert.equal(JSON.stringify(first.lines), JSON.stringify(updatedLines));
  assert.equal(second.lines, first.lines);
});

test('a broken peer does not prevent broadcasting to other players', t => {
  const w = app(t, `window.run = () => {
    let received = 0;
    conns.set('broken', {open: true, send() {throw Error('closed during send');}});
    conns.set('healthy', {open: true, send() {received++;}});
    broadcast({t: 'state'}); return received;
  };`);
  assert.equal(w.run(), 1);
});

test('ended mobile microphone tracks trigger reacquisition', async t => {
  const w = app(t, `window.run = async () => {
    let calls = 0;
    micStream = {getAudioTracks: () => [{readyState:'ended'}]};
    buildMic = async () => { calls++; return true; };
    await ensureMic();
    micStream = {getAudioTracks: () => [{readyState:'live'}]};
    await ensureMic(); return calls;
  };`);
  assert.equal(await w.run(), 1);
});

test('continuous progress broadcasts at regular intervals', async t => {
  const w = app(t, `window.count = 0;
    renderPlayers = renderBoothPlayers = checkStartable = checkAllDone = () => {};
    broadcast = () => window.count++;
    window.tick = () => broadcastState({throttle:true});`);
  for (let i = 0; i < 9; i++) { w.tick(); await delay(60); }
  assert.ok(w.count >= 1, 'frequent events must not postpone the first broadcast forever');
});

test('scene switch aborts the old download without starting fallback', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    window.signals = [];
    fetchVideoAsBlob = (url, progress, signal) => new Promise((resolve, reject) => {
      window.signals.push(signal);
      signal.addEventListener('abort', () => reject(new DOMException('Cancelled','AbortError')));
    });
    window.start = beginSceneVideoLoad;
    window.clear = clearSceneVideoState;`);
  w.start('https://example.com/old.mp4');
  w.start('https://example.com/new.mp4');
  assert.equal(w.signals[0].aborted, true);
  assert.equal(w.signals[1].aborted, false);
  w.clear();
  await delay(0);
  assert.equal(w.signals[1].aborted, true);
  assert.equal(w.signals.length, 2);
});

test('mobile playback waits for an explicit tap after NotAllowedError', async t => {
  const w = app(t, 'window.playMediaForTest = playMedia;');
  const video = w.document.getElementById('booth-video');
  let attempts = 0;
  video.play = () => ++attempts === 1
    ? Promise.reject(new w.DOMException('Autoplay blocked', 'NotAllowedError')) : Promise.resolve();
  let completed = false;
  const waiting = w.playMediaForTest(video).then(() => { completed = true; });
  await delay(0);
  assert.equal(completed, false);
  const button = w.document.querySelector('.media-tap-overlay button');
  assert.ok(button);
  button.click();
  await waiting;
  assert.equal(attempts, 2);
  assert.equal(w.document.querySelector('.media-tap-overlay'), null);
});

test('local transfer yields under backpressure and snapshots its source', async t => {
  const w = app(t, `window.sent = [];
    scene = {title:'first'}; localVideoBuf = new Uint8Array(50000).fill(7).buffer;
    window.conn = {open:true, bufferSize:1, dataChannel:{bufferedAmount:0}, send:msg => window.sent.push(msg)};
    window.startTransfer = () => sendLocalVideo(window.conn);
    window.switchScene = () => {scene = {title:'second'}; localVideoBuf = new ArrayBuffer(90000);};`);
  w.startTransfer();
  await delay(10);
  assert.equal(w.sent.length, 1, 'only metadata while queue is full');
  w.switchScene();
  w.conn.bufferSize = 0;
  await delay(65);
  assert.equal(w.sent.length, 1, 'old transfer must not send the new file');
});

test('stale and invalid video packets cannot corrupt the active transfer', t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = renderRoles = checkStartable = () => {};
    window.startRx = startVideoReceive; window.chunk = receiveVideoChunk;
    window.rxState = () => ({offset:rxOff, active:!!rxBuf});`);
  w.startRx({ size: 10, scene: {title: 'test'}, transferId: 'new' });
  w.chunk(new ArrayBuffer(5), 'old', 0);
  assert.equal(w.rxState().offset, 0);
  w.chunk(new ArrayBuffer(5), 'new', 0);
  assert.equal(w.rxState().offset, 5);
  w.chunk(new ArrayBuffer(6), 'new', 5);
  assert.equal(w.rxState().active, false);
});

test('simultaneous original previews share a single download', async t => {
  const w = app(t, `window.calls = 0;
    StudioReliability.downloadBlob = async () => { window.calls++; return new Blob(['audio']); };
    window.original = getLineOrigBuffer;`);
  const [a, b] = await Promise.all([w.original({orig:'test.mp3'}), w.original({orig:'test.mp3'})]);
  assert.equal(w.calls, 1);
  assert.equal(a, b);
});

test('a downloaded blob is not ready until the browser can decode the video', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    StudioReliability.waitMedia = () => Promise.reject(Error('unsupported codec'));
    window.begin = beginSceneVideoLoad; window.ready = () => myVideoReady;`);
  w.begin('blob:unsupported');
  await delay(0);
  assert.equal(w.ready(), false);
  assert.ok(w.document.querySelector('#lobby-status button'), 'retry is visible');
});

test('premiere video failures do not send a ready acknowledgement', async t => {
  const w = app(t, `scene = {roles:[], lines:[], videoUrl:'test.mp4'};
    window.progress = [];
    reportPremLoad = (pct, ready) => window.progress.push({pct,ready});
    StudioReliability.waitMedia = () => Promise.reject(Error('unsupported codec'));
    window.load = () => loadMix([]);`);
  assert.equal(await w.load(), false);
  assert.ok(w.progress.length > 0);
  assert.ok(w.progress.every(p => !p.ready));
  assert.ok(w.document.querySelector('#play-status button'));
});

test('realtime recorder never starts if video playback fails', async t => {
  const w = app(t, `scene = {roles:[{id:1,name:'Tester'}],videoUrl:'test.mp4'};
    myId = 'guest'; players = [{id:'guest',role:1}];
    ensureMic = async () => true;
    recStream = () => ({});
    countdown = async () => {};
    StudioReliability.waitMedia = async () => {};
    playMedia = async () => {throw Error('unsupported playback');};
    window.started = 0;
    MediaRecorder.prototype.start = function() { window.started++; this.state='recording'; };
    window.record = startRealtime;`);
  await w.record();
  assert.equal(w.started, 0);
  assert.ok(w.document.querySelector('#rec-status button'));
  assert.equal(w.document.getElementById('onair').classList.contains('live'), false);
});

test('local video finishes intact after the peer queue drains', async t => {
  const w = app(t, `window.sent = [];
    scene = {title:'first'}; localVideoBuf = new Uint8Array(50000).fill(7).buffer;
    window.conn = {open:true, bufferSize:1, dataChannel:{bufferedAmount:0}, send:msg => window.sent.push(msg)};
    window.startTransfer = () => sendLocalVideo(window.conn);`);
  w.startTransfer();
  await delay(10);
  w.conn.bufferSize = 0;
  for (let i = 0; i < 100 && w.sent.length < 5; i++) await delay(10);
  const chunks = w.sent.filter(msg => msg.t === 'videoChunk');
  assert.equal(chunks.length, 4);
  assert.equal(chunks.reduce((n,msg)=>n+msg.buf.byteLength,0),50000);
  assert.ok(chunks.every(msg => new Uint8Array(msg.buf).every(b=>b===7)));
  assert.deepEqual(Array.from(chunks,msg=>msg.offset),[0,16384,32768,49152]);
});

test('reusing the cached scene video does not revoke its blob URL', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    fetchedVideoBlobUrl = videoBlobUrl = 'blob:cached';
    StudioReliability.waitMedia = async () => {};
    window.revoked = [];
    URL.revokeObjectURL = url => window.revoked.push(url);
    window.reuse = () => beginSceneVideoLoad('blob:cached');
    window.ready = () => myVideoReady;`);
  w.reuse();
  await delay(0);
  assert.equal(w.revoked.length, 0);
  assert.equal(w.ready(), true);
});

test('voice recording uses explicit speech bitrates for Opus and AAC', t => {
  const w = app(t, `recStream = () => ({});
    window.settings = [];
    window.preferred = 'audio/webm;codecs=opus';
    window.MediaRecorder = class {
      static isTypeSupported(m) {return m === window.preferred;}
      constructor(stream,options) {window.settings.push(options);}
    };
    window.record = voiceRecorder;`);
  w.record();
  w.preferred = 'audio/mp4';
  w.record();
  // Fork-Patch 68: war 64000/96000. Diese Pruefung hat die alten Bitraten
  // festgeschrieben und war gruen, waehrend jeder Take als 64-kbps-Opus
  // verloren ging. Gruen heisst nicht richtig -- nur "so war es gewollt,
  // als die Pruefung entstand". Dritter Fall dieser Art im Projekt.
  assert.equal(w.settings[0].audioBitsPerSecond, 128000);
  assert.equal(w.settings[1].audioBitsPerSecond, 160000);
});

test('direct video fallback discards an unusable downloaded blob', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    scene = {videoUrl:'https://example.com/video.mp4'};
    fetchVideoAsBlob = async () => 'blob:bad-download';
    let attempts = 0;
    StudioReliability.waitMedia = async () => { if (++attempts === 1) throw Error('bad blob'); };
    window.begin = () => beginSceneVideoLoad(scene.videoUrl);
    window.source = sceneVideoSrc;
    window.ready = () => myVideoReady;`);
  w.begin();
  await delay(0);
  assert.equal(w.ready(), true);
  assert.equal(w.source(), 'https://example.com/video.mp4');
});

test('shared original chorus gain is preserved in normal and duel mixes', async t => {
  const w = app(t, `scene = {videoUrl:'test.mp4',roles:[],lines: Array.from({length:5}, (_,i) => ({t:0,end:2,chars:[i+1],orig:'chorus.mp3',origGain:0.2}))};
    getLineOrigBuffer = async () => ({duration:2});
    StudioReliability.waitMedia = async () => {};
    window.load = () => loadMix([]);
    window.duel = () => decodeDuelData([]);
    window.items = () => mixItems;
    window.originalGain = originalLineGain;`);
  await w.load();
  const normal = w.items();
  const duel = await w.duel();
  for (const mix of [normal, duel]) {
    assert.equal(mix.length, 5);
    assert.ok(mix.every(item => item.isOrig && item.boost === 0.2));
    assert.equal(mix.reduce((sum,item)=>sum+item.boost,0),1);
  }
  assert.equal(w.originalGain({}),1);
  assert.equal(w.originalGain({origGain:Infinity}),1);
});

test('scene downloads are shared, invalid data is retryable, and newer selections win', async t => {
  const w = app(t, `usingSceneIndex=true; sceneList=[];
    window.loadLines=ensureSceneLines; window.choose=s=>prepareSceneSelection(s,'lobby-status',()=>true);`);
  let requests=0, complete;
  w.fetch=()=>{requests++;return new Promise(r=>complete=r);};
  const a={id:'old'}, b={id:'old'};
  const first=w.loadLines(a), duplicate=w.loadLines(b);
  assert.equal(requests,1);
  complete(new Response(JSON.stringify({id:'wrong',lines:[]})));
  assert.equal(await first,null);assert.equal(await duplicate,null);
  const pending=new Map();
  w.fetch=url=>new Promise(resolve=>pending.set(url.split('/')[1].split('.')[0],resolve));
  const old=w.choose({id:'old'}), latest=w.choose({id:'new'});
  const reply=id=>new Response(JSON.stringify({id,lines:[{t:0,end:1,chars:[1],text:id}]}));
  pending.get('new')(reply('new'));assert.equal(await latest,true);
  pending.get('old')(reply('old'));assert.equal(await old,false);
});

test('delegated host can load uncached scene and duel without undefined connection', async t => {
  const w=app(t, `isHost=true; usingSceneIndex=true; logicalHostKey='guest';
    players=[{id:'guest',key:'guest',name:'Guest'}];
    sceneList=[{id:'fresh',videoUrl:'test.mp4',roles:[{id:1,name:'Role'}]}];
    resetForNewRound=()=>{};showScene=()=>{};resetRoles=()=>{};
    broadcast=()=>{};broadcastState=()=>{};broadcastSettings=()=>{};queueOrStartBooth=()=>{};
    window.command=cmd=>handleHostCmd({cmd,sceneId:'fresh',roleId:1,aId:'guest',bId:'other'},players[0]);
    window.selected=()=>scene;`);
  w.fetch=async()=>new Response(JSON.stringify({id:'fresh',lines:[{t:0,end:1,chars:[1]}]}));
  await w.command('loadScene');assert.equal(w.selected().id,'fresh');
  await w.command('duelStart');assert.equal(w.selected().lines.length,1);
});

test('leaving clears decoded audio and aborts pending scene requests', t => {
  const w=app(t, `origCache.set('old',{});voiceTrackCache.set('old',{});
    window.oldSignal=sceneAudioController.signal;window.leave=leaveRoom;
    window.cacheSize=()=>origCache.size+voiceTrackCache.size;`);
  w.leave();assert.equal(w.oldSignal.aborted,true);assert.equal(w.cacheSize(),0);
});

test('failed recorded line receives its original replacement in the mix', async t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[{id:1,name:'Test'}],lines:[{t:0,end:2,chars:[1],orig:'original.mp3'}]};
    getCtx().decodeAudioData=async()=>{throw Error('broken recording');};
    getLineOrigBuffer=async()=>({duration:2});StudioReliability.waitMedia=async()=>{};
    window.load=()=>loadMix([{role:1,items:[{idx:0,startAt:0,buf:new ArrayBuffer(8)}]}]);
    window.items=()=>mixItems;`);
  await w.load();assert.equal(w.items().length,1);assert.equal(w.items()[0].isOrig,true);
});

test('full voice tracks fall back from CDN and share concurrent downloads', async t => {
  const w=app(t, `scene={voiceTrack:'scenes/voice.mp3'};window.voice=getVoiceTrack;`);
  const urls=[];
  w.fetch=async url=>{urls.push(url);return urls.length===1?new Response('',{status:503}):new Response(new Uint8Array([1,2,3]));};
  const [a,b]=await Promise.all([w.voice(),w.voice()]);
  assert.ok(a);assert.equal(a,b);assert.equal(urls.length,2);
  assert.ok(urls[1].startsWith('https://raw.githubusercontent.com/'));
});

test('duel originals use bounded concurrency and discard stale scene work', async t => {
  const w=app(t, `scene={roles:[],lines:Array.from({length:9},(_,i)=>({t:i,end:i+1,chars:[1],orig:'voice'+i}))};
    window.active=0;window.peak=0;
    getLineOrigBuffer=async()=>{window.active++;window.peak=Math.max(window.peak,window.active);
      await new Promise(r=>setTimeout(r,5));window.active--;return {duration:1};};
    window.decode=()=>decodeDuelData([]);window.cancel=clearSceneCaches;`);
  const items=await w.decode();assert.equal(items.length,9);assert.equal(w.peak,3);
  const stale=w.decode();w.cancel();assert.equal((await stale).length,0);
});

test('host handoff during loading prevents a stale scene command', async t => {
  const w=app(t, `isHost=true;usingSceneIndex=true;logicalHostKey='guest';scene=null;
    players=[{id:'guest',key:'guest'}];sceneList=[{id:'fresh',roles:[]}];
    window.command=()=>handleHostCmd({cmd:'loadScene',sceneId:'fresh'},players[0]);
    window.revoke=()=>{logicalHostKey='someone-else';};window.selected=()=>scene;`);
  let finish;w.fetch=()=>new Promise(r=>finish=r);
  const pending=w.command();w.revoke();
  finish(new Response(JSON.stringify({id:'fresh',lines:[{t:0,end:1,chars:[1]}]})));
  await pending;assert.equal(w.selected(),null);
});

test('a slow duel guest retains an early start command and starts only once', async t => {
  const w=app(t, `isHost=false;scene={videoUrl:'test.mp4',lines:[],roles:[]};
    window.started=0;playMix=()=>{window.started++;};waitCanPlay=async()=>{};
    decodeDuelData=()=>new Promise(r=>window.finishDecode=r);
    window.load=()=>loadDuelSequence([],[],{aId:'a',bId:'b'});
    window.go=()=>handleMsg({t:'duelPlayGo'},hostConn);
    window.cancel=clearSceneCaches;`);
  const pending=w.load();w.go();w.finishDecode([]);await delay(0);
  w.finishDecode([]);await pending;
  assert.equal(w.started,1);w.go();assert.equal(w.started,1);
  w.cancel();await delay(0);assert.equal(w.started,1);
});

test('scene self-check loads lazy dialogue references and reports missing original audio', async t => {
  const w=app(t, `usingSceneIndex=true;sceneList=[{id:'lazy',title:'Lazy',roles:[],videoUrl:'scenes/video.mp4'}];`);
  const requests=[];
  w.fetch=async(url,opts)=>{
    requests.push(url);
    if(opts.method==='HEAD')return new Response('',{status:url.includes('missing.mp3')?404:200});
    return new Response(JSON.stringify({id:'lazy',lines:[{t:0,end:1,chars:[1],orig:'scenes/missing.mp3'}]}));
  };
  await w.document.getElementById('btn-check-scenes').onclick();
  assert.ok(requests.some(url=>url.includes('scenes/missing.mp3')));
  assert.ok(w.document.getElementById('check-result').textContent.includes('missing.mp3'));
  assert.equal(w.document.getElementById('btn-check-scenes').disabled,false);
});

test('asset checks time out and accept a working raw fallback', async t => {
  const w=app(t, 'window.check=checkFileExists;');
  w.fetch=(url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted'))));
  assert.equal(await w.check('https://example.com/stalled',10),false);
  const urls=[];
  w.fetch=async url=>{urls.push(url);return new Response('',{status:urls.length===1?503:200});};
  assert.equal(await w.check('https://cdn.jsdelivr.net/gh/synchron-studio/synchronstudio@main/scenes/test.mp4'),true);
  assert.ok(urls[1].startsWith('https://raw.githubusercontent.com/'));
});

test('scene cancellation stops active recorders without submitting takes', t => {
  const w=app(t, `window.stopped=0;window.submitted=0;
    const fake=()=>({state:'recording',onstop:()=>window.submitted++,stop(){window.stopped++;this.onstop?.();this.state='inactive';}});
    lineRec=fake();rtRecorder=fake();window.cancel=clearSceneCaches;`);
  w.cancel();assert.equal(w.stopped,2);assert.equal(w.submitted,0);
});

test('leaving during realtime countdown cannot start recording afterwards', async t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[{id:1,name:'Test'}]};myId='me';players=[{id:'me',role:1}];
    ensureMic=async()=>true;waitCanPlay=async()=>{};
    countdown=()=>new Promise(r=>window.finishCountdown=r);
    window.started=0;voiceRecorder=()=>({start(){window.started++;},state:'inactive'});
    window.start=startRealtime;window.cancel=clearSceneCaches;`);
  const pending=w.start();await delay(0);w.cancel();w.finishCountdown();await pending;
  assert.equal(w.started,0);
});

test('scene favorites persist, history deduplicates and group filter excludes offline players', t => {
  const w=app(t, `sceneList=[{id:'one',title:'One',lines:[],roles:[{id:1,name:'A'}],videoBytes:1000000},{id:'two',title:'Two',lines:[],roles:[{id:1,name:'A'},{id:2,name:'B'}],videoBytes:2000000}];
    players=[{id:'me',name:'Me'},{id:'friend',name:'Friend'},{id:'gone',name:'Gone',offline:true}];
    $('scene-select').innerHTML='<option value="0">One</option><option value="1">Two</option>';
    window.render=renderSceneGrid;
    window.filter=k=>{sceneLibraryFilter=k;renderSceneGrid();};
    window.play=id=>{scene=sceneList.find(s=>s.id===id);rememberPlayedScene();};`);
  w.render();w.document.querySelector('.scene-favorite[data-scene="1"]').click();
  assert.deepEqual(JSON.parse(w.localStorage.getItem('ss_scene_favorites')),['two']);
  w.filter('favorites');assert.equal(w.document.querySelectorAll('.scene-tile').length,1);
  assert.equal(w.document.querySelector('.scene-tile').dataset.i,'1');
  w.filter('group');assert.equal(w.document.querySelectorAll('.scene-tile').length,1);
  w.play('one');w.play('two');w.play('one');
  assert.deepEqual(JSON.parse(w.localStorage.getItem('ss_scene_recent')),['one','two']);
  w.filter('recent');assert.equal(w.document.querySelector('.scene-tile').dataset.i,'0');
  assert.equal(w.document.getElementById('scene-preview-video').hasAttribute('src'),false);
});

test('library labels and player readiness switch between German and English', t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[]};
    window.readiness=playerReadiness;window.badge=sceneChangeLabel;window.filters=renderLibraryFilters;`);
  w.setLang('de');w.filters();
  assert.ok(w.document.getElementById('scene-library-filter').textContent.includes('Favoriten'));
  assert.match(w.readiness({id:'other',loadPct:68,micState:'blocked'}),/Video lädt, 68%.*blockiert/);
  w.setLang('en');w.filters();
  assert.ok(w.document.getElementById('scene-library-filter').textContent.includes('Recently played'));
  assert.match(w.readiness({id:'other',loadPct:68,micState:'blocked'}),/Video loading, 68%.*blocked/);
  assert.equal(w.badge({catalogChangedAt:new Date().toISOString(),catalogChange:'updated'}),'Updated');
  assert.equal(w.badge({catalogChangedAt:'2000-01-01',catalogChange:'new'}),'');
});

test('microphone status updates apply only to the sending player', t => {
  const w=app(t, `isHost=true;players=[{id:'a'},{id:'b'}];broadcastState=()=>{};
    window.update=s=>handleMsg({t:'micState',state:s,playerId:'b'},{peer:'a'});
    window.roster=()=>players;`);
  w.update('blocked');assert.equal(w.roster()[0].micState,'blocked');assert.equal(w.roster()[1].micState,undefined);
  w.update('invalid');assert.equal(w.roster()[0].micState,'blocked');
});

test('guest profile data is sanitized before it reaches other players', t => {
  const w = app(t, `isHost=true;myId='host';players=[{id:'host',name:'Host'}];
    window.hello = msg => handleMsg(Object.assign({t:'hello'}, msg), {peer:'evil', open:true, send(){}});
    window.roster = () => players;`);
  w.hello({ name: '<img src=x onerror=alert(1)>' + 'x'.repeat(60), key: 'k1',
    avatar: { type: 'emoji', value: '<img src=x onerror=alert(1)>' }, accessory: '__proto__' });
  const guest = w.roster().find(p => p.id === 'evil');
  assert.ok(guest.name.length <= 24);
  assert.equal(guest.avatar, null);
  assert.equal(guest.accessory, null);
  assert.equal(w.document.querySelector('#player-list img'), null, 'no injected markup');
  assert.ok(w.document.getElementById('player-list').textContent.includes('<img'), 'name shown as plain text');
});

test('ratings only count 1-5 stars for other players', t => {
  const w = app(t, `isHost=true;myId='host';ratingDone=true;
    players=[{id:'host',name:'Host'},{id:'a',name:'A'},{id:'b',name:'B'}];
    window.rate = (voter, scores, buddy) => collectRating(voter, scores, buddy);
    window.saved = id => allRatings.get(id);`);
  w.rate('a', { a: 5, b: 9999, host: 4, ghost: 5, bogus: 2.5 }, 'a');
  assert.deepEqual(JSON.parse(JSON.stringify(w.saved('a'))), { scores: { host: 4 }, buddy: null });
});

test('duel votes ignore invalid choices and non-voters', t => {
  const w = app(t, `isHost=true;myId='host';broadcast=()=>{};showDuelVoteLive=()=>{};finishDuelVote=()=>{};
    players=[{id:'host'},{id:'a'},{id:'b'}]; duelInfo={roleId:1,aId:'a',bId:'b'};
    window.vote = (id, c) => collectDuelVote(id, c); window.votes = () => Object.assign({}, duelVotes);`);
  w.vote('host', 'x'); w.vote('a', 'a'); w.vote('host', 'b');
  assert.deepEqual(JSON.parse(JSON.stringify(w.votes())), { host: 'b' });
});

test('player list is not rebuilt when nothing changed', t => {
  const w = app(t, `players=[{id:'p1',name:'One'}]; window.render = renderPlayers;`);
  w.render();
  const list = w.document.getElementById('player-list');
  const first = list.firstElementChild;
  w.render();
  assert.equal(list.firstElementChild, first, 'same DOM node kept');
});

test('effect oscillators stop together with their audio source', t => {
  const w = app(t, `window.stopped = 0;
    const node = () => ({ connect(){}, disconnect(){}, gain:{value:0}, frequency:{value:0}, Q:{value:0}, pan:{value:0},
      delayTime:{value:0}, threshold:{value:0}, knee:{value:0}, ratio:{value:0}, attack:{value:0}, release:{value:0} });
    window.fakeCtx = { createGain: node, createStereoPanner: node, createBiquadFilter: node, createDelay: node,
      createDynamicsCompressor: node, createWaveShaper: node,
      createOscillator: () => Object.assign(node(), { start(){}, stop(){ window.stopped++; } }) };
    window.link = (src, effect) => connectChain(src, fakeCtx, { effect }, {});`);
  const src = new w.EventTarget();
  src.connect = () => {};
  w.link(src, 'underwater');
  assert.equal(w.stopped, 0);
  src.dispatchEvent(new w.Event('ended'));
  assert.equal(w.stopped, 1);
});

test('leaving mid-premiere clears cinema mode and round leftovers', t => {
  const w = app(t, `window.enter = () => { enterCinemaMode(); premiereLocked = true; pendingRate = true; duelInfo = {aId:'a'}; };
    window.leave = () => leaveRoom();
    window.state = () => ({ locked: premiereLocked, rate: pendingRate, duel: duelInfo });`);
  w.enter();
  assert.ok(w.document.body.classList.contains('cinema'));
  w.leave();
  assert.equal(w.document.body.classList.contains('cinema'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(w.state())), { locked: false, rate: false, duel: null });
});

test('room buttons wait for the deferred connection library', async t => {
  const w = app(t, `window.runs = 0; window.wait = () => withPeerLib(() => window.runs++);`);
  const lib = w.Peer;
  delete w.Peer;
  w.wait();
  await delay(20);
  assert.equal(w.runs, 0);
  assert.match(w.document.getElementById('start-status').textContent, /connection module|Verbindungsmodul/);
  w.Peer = lib;
  await delay(300);
  assert.equal(w.runs, 1);
});

test('rapid duplicate clicks play a single click sound', t => {
  const w = app(t, `window.samples = 0; window.Audio = function () { window.samples++; return { play: () => Promise.resolve(), addEventListener(){} }; };
    window.click = () => SFX.click();`);
  w.click(); w.click();
  assert.equal(w.samples, 1);
});

test('local packs accept .ini clip metadata and <name>_avatar images from the scene editor', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  const enc = s => new TextEncoder().encode(s);
  const files = new Map([
    ['dub_video.mp4', new Uint8Array([1, 2, 3])],
    ['_pack_info.ini', enc('[data]\ntitle="Editor Pack"\n')],
    ['01_hero.ini', enc('[data]\n\ncaption="Say \\"hi\\""\nimage="default.png"\ndub_timestamps=[1.500]\ndub_characters=["Hero"]\n')],
    ['01_hero.wav', new Uint8Array([9, 9])],
    ['01_villain.txt', enc('caption="Nope"\ndub_timestamps=[3.0]\ndub_characters=["Villain"]\n')],
    ['hero_avatar.png', new Uint8Array([7])],
  ]);
  const built = await w.build(files, 'editor.zip');
  assert.equal(built.scene.lines.length, 2);
  assert.equal(built.scene.lines[0].text, 'Say "hi"');
  assert.equal(built.scene.lines[0].who, 'Hero');
  assert.ok(built.scene.lines[0].orig, 'clip audio attached');
  assert.ok(built.scene.avatars[1], 'avatar from hero_avatar.png');
  assert.equal(built.scene.title.startsWith('📦 Editor Pack'), true);
});

test('local packs with several dub_videos prefer the MP4 over the OGV', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  const types = [];
  const orig = w.URL.createObjectURL;
  w.URL.createObjectURL = (b) => { types.push(b.type); return orig ? orig.call(w.URL, b) : 'blob:x' + types.length; };
  const enc = s => new TextEncoder().encode(s);
  const files = new Map([
    ['dub_video.mp4', new Uint8Array([2])],
    ['dub_video.ogv', new Uint8Array([1])],
    ['01_hero.ini', enc('[data]\ncaption="Hi"\ndub_timestamps=[1.0]\ndub_characters=["Hero"]\n')],
  ]);
  await w.build(files, 'both.zip');
  assert.equal(types[0], 'video/mp4');
});

test('scene of the day is stable per day, rotates daily and never repeats back to back', t => {
  const w = app(t, `sceneList = Array.from({ length: 40 }, (_, i) => ({ id: 's' + String(i).padStart(2, '0'), lineCount: 3, roles: [{ id: 0 }] }))
    .concat([{ id: 'testplace', lineCount: 3, roles: [] }, { id: 'nolines', lineCount: 0, roles: [] }]);
    window.daily = (d) => sceneOfTheDay(d).id;`);
  const day = (n) => { const d = new Date(2026, 0, 1); d.setDate(d.getDate() + n); return d; };
  assert.equal(w.daily(day(0)), w.daily(day(0)));
  const picks = Array.from({ length: 90 }, (_, i) => w.daily(day(i)));
  for (let i = 1; i < picks.length; i++) assert.notEqual(picks[i], picks[i - 1], 'no repeat on day ' + i);
  assert.ok(new Set(picks).size > 25, 'rotates through many scenes');
  assert.ok(!picks.includes('testplace') && !picks.includes('nolines'));
});

test('team battle: both teams dub the same roles and nobody rates their own team', t => {
  const w = app(t, `isHost = true; myId = 'h'; match.mode = 'team';
    players = [{ id: 'h', name: 'H', team: 'a' }, { id: 'b1', name: 'B1', team: 'b' }, { id: 'a2', name: 'A2', team: 'a' }, { id: 'b2', name: 'B2', team: 'b' }, { id: 'b3', name: 'B3', team: 'b' }];
    window.assign = (sc) => { assignTeamRoles(sc); return players.map(p => ({ id: p.id, team: p.team, roles: rolesOfPlayer(p) })); };
    window.vote = (id, stars) => collectTeamVote(id, stars);
    window.votes = () => JSON.parse(JSON.stringify(teamVotes));
    window.setInfo = () => { teamInfo = { sceneId: 'x', a: ['h', 'a2'], b: ['b1', 'b2', 'b3'], names: {} }; };
    window.broadcast = () => {}; window.result = null;
    window.showTeamResult = (r) => { window.result = r; };`);
  const sc = { roles: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] };
  const out = w.assign(sc);
  const rolesOf = (team) => out.filter(p => p.team === team).flatMap(p => p.roles).sort();
  assert.deepEqual(rolesOf('a'), rolesOf('b'), 'same roles on both sides');
  assert.equal(rolesOf('a').length, 4, 'smaller team (2 players) speaks at most 2 roles each');
  assert.ok(out.filter(p => p.team === 'a').every(p => p.roles.length <= 2));
  w.setInfo();
  w.vote('b1', { a: 4, b: 5 });           // own team (b) must be ignored
  assert.equal(w.votes().b1.b, null);
  assert.equal(w.votes().b1.a, 4);
});

test('tic-tac-toe ignores moves after X has won and moves outside the board', t => {
  const w = app(t, `isHost = true; myId = 'x'; window.broadcast = () => {};
    window.play = (a, pid) => tttHandle(a, pid); window.state = () => JSON.parse(JSON.stringify(ttt));`);
  w.play({ k: 'join' }, 'x'); w.play({ k: 'join' }, 'o');
  for (const [i, p] of [[0, 'x'], [3, 'o'], [1, 'x'], [4, 'o'], [2, 'x']]) w.play({ k: 'move', i }, p);
  assert.equal(w.state().winner, 0);
  w.play({ k: 'move', i: 5 }, 'o');
  w.play({ k: 'move', i: 99 }, 'o');
  assert.equal(w.state().board.length, 9);
  assert.equal(w.state().board[5], null);
});

test('achievements count takes, persist, and a duel win is not an arena win', t => {
  const w = app(t, `myId = 'me'; window.showToast = () => {};
    window.take = () => achOnTake(); window.data = () => JSON.parse(localStorage.getItem(ACH_KEY));
    window.duel = () => { duelInfo = { aId: 'me', bId: 'x' }; achOnDuelResult({ winner: 'a' }); mgWins.me = 1; achOnWins(); };`);
  for (let i = 0; i < 50; i++) w.take();
  const d = w.data();
  assert.equal(d.stats.takes, 50);
  assert.ok(d.unlocked.first_take && d.unlocked.lines_50);
  w.duel();
  assert.ok(w.data().unlocked.duel_win);
  assert.equal(w.data().unlocked.arena, undefined);
});

test('premiere volume messages can be serialized by PeerJS (plain objects)', t => {
  const w = app(t, `isHost = true; window.sent = [];
    conns.set('g', { open: true, send: m => window.sent.push(m) });
    premPlayerGains = Object.create(null); premPlayerGains['1'] = 0.5;
    broadcastPremPlayerGains();`);
  const msg = w.sent.find(m => m.t === 'premPlayerVol');
  assert.ok(msg);
  assert.notEqual(Object.getPrototypeOf(msg.gains), null, 'binarypack needs a normal object');
});

// Fork-Patch 69: Ein gescheitertes Speichern darf NIE als „gespeichert“ gemeldet werden.
// jsdom hat kein IndexedDB — jeder Schreibversuch scheitert also, genau wie bei voller Platte.
test('a take that could not be stored is reported as unsaved, offers a retry and guards closing the tab', async t => {
  const w = app(t, `scene = { id: 'testszene', lines: [] };
    myLines = [{ idx: 0, chars: [0] }, { idx: 1, chars: [0] }];
    window.save = i => { takes[i] = new ArrayBuffer(16); takeSichern(i, takes[i]); };
    window.state = () => ({ offen: takeSchreibOffen.size, fehler: [...takeSchreibFehler] });
    window.hint = () => { updateTakeSpeicherHinweis(); return document.getElementById('take-save-note').textContent; };`);
  w.save(0);
  await delay(50);
  assert.equal(w.state().offen, 1, 'first failure is retried, not reported yet');
  assert.doesNotMatch(w.hint(), /1 line\(s\) saved|1 Line\(s\) auf diesem Gerät gespeichert/);
  await delay(2300);
  assert.deepEqual(JSON.parse(JSON.stringify(w.state())), { offen: 0, fehler: [0] });
  assert.match(w.hint(), /could NOT be saved|konnten NICHT gespeichert/);
  assert.notEqual(w.document.getElementById('fork-take-retry').style.display, 'none');
  const ev = new w.Event('beforeunload', { cancelable: true });
  w.dispatchEvent(ev);
  assert.ok(ev.defaultPrevented, 'closing the tab must warn while a take is unsaved');
});

// Fork-Patch 69: Effekt, Staerke, Lautstaerke und Richtung PRO ZEILE gehoeren in den Speicher,
// sonst sind sie nach „Fortsetzen“ weg und die Zeile geht ohne sie in den Film.
test('per-line effect, strength, volume and pan are stored with the take and restored on continue', t => {
  const w = app(t, `scene = { id: 'testszene', lines: [] };
    myLines = [{ idx: 3, chars: [0] }];
    window.saetze = []; takeSchreiben = satz => window.saetze.push(satz);
    window.go = () => {
      takes[3] = new ArrayBuffer(8);
      myEffectOverrides[3] = 'memory'; myEffectAmounts[3] = 0.6; myLineGains[3] = 1.4; myLinePans[3] = -0.5;
      takeSichern(3, takes[3]);
      const satz = window.saetze[0];
      takes = {}; myEffectOverrides = {}; myEffectAmounts = {}; myLineGains = {}; myLinePans = {};
      const n = takeStandUebernehmen({ 3: satz }, [3]);
      return { satz: { ov: satz.ov, ovAmt: satz.ovAmt, gain: satz.gain, pan: satz.pan }, n,
               zurueck: { ov: myEffectOverrides[3], ovAmt: myEffectAmounts[3], gain: myLineGains[3], pan: myLinePans[3] } };
    };`);
  const r = JSON.parse(JSON.stringify(w.go()));
  assert.deepEqual(r.satz, { ov: 'memory', ovAmt: 0.6, gain: 1.4, pan: -0.5 });
  assert.equal(r.n, 1);
  assert.deepEqual(r.zurueck, r.satz);
});

test('memory filter is its own effect: no pitch change, not in the chaos pool, film chapters keep a year', t => {
  const w = app(t, `window.r = { pitch: effectPitch('memory'), chaos: CHAOS_EFFECTS.includes('memory'), label: !!EFFECTS.memory,
    packTtl: takeTtlFuer('localpack:abc') / 86400000, szeneTtl: takeTtlFuer('aottraitor') / 86400000,
    gruppe: takeGruppe('aottraitor|0,1'), pack: takeIstPack('localpack|0'), keinPack: takeIstPack('aottraitor') };`);
  assert.deepEqual({ ...w.r }, { pitch: 1, chaos: false, label: true, packTtl: 365, szeneTtl: 30, gruppe: 'aottraitor', pack: true, keinPack: false });
});

// Fork-Patch 70: Ein stummer Take (Mikro weg) darf einen guten Take nicht ersetzen.
test('a silent take (dead microphone) never replaces a good take', async t => {
  const w = app(t, `scene = { id: 'testszene', title: 'Test', roles: [{ id: 0, name: 'A' }], lines: [] };
    myLines = [{ idx: 0, chars: [0], t: 0, end: 2 }]; curLine = 0;
    window.pegel = 0.2;
    getCtx = () => ({ decodeAudioData: async () => ({ duration: 2, numberOfChannels: 1,
      getChannelData: () => { const d = new Float32Array(4000); d[100] = window.pegel; return d; } }) });
    window.take = async laut => { window.pegel = laut ? 0.2 : 0; lineChunks = [new Blob([new Uint8Array(20000)], { type: 'audio/webm' })]; recAbortOuttake = false; await onLineRecorded(); };
    window.state = () => ({ len: takes[0] ? takes[0].byteLength : 0, st: document.getElementById('booth-status').textContent });
    window.setzen = n => { takes[0] = new Uint8Array(n).buffer; };`);
  await w.take(true);
  assert.equal(w.state().len, 20000);
  w.setzen(30000);
  await w.take(false);
  const s = w.state();
  assert.equal(s.len, 30000, 'old take must stay');
  assert.match(s.st, /Nothing came through|nichts angekommen/);
});

// Fork-Patch 70: „Überspringen" auf einer aufgenommenen Line fragt nach.
test('skip on a recorded line asks first and keeps the take when cancelled', t => {
  const w = app(t, `scene = { id: 'testszene', title: 'Test', roles: [{ id: 0, name: 'A' }], lines: [] };
    myLines = [{ idx: 0, chars: [0], t: 0, end: 2 }, { idx: 1, chars: [0], t: 3, end: 4 }]; curLine = 0;
    takes[0] = new Uint8Array(20000).buffer;
    window.wert = () => takes[0] === 'SKIP' ? 'SKIP' : takes[0].byteLength;`);
  let fragen = 0;
  w.confirm = () => { fragen++; return false; };
  w.document.getElementById('btn-line-skip').onclick();
  assert.equal(fragen, 1);
  assert.equal(w.wert(), 20000);
  w.confirm = () => { fragen++; return true; };
  w.document.getElementById('btn-line-skip').onclick();
  assert.equal(w.wert(), 'SKIP');
});

test('backup folder names are Windows-safe and drop the pack decoration', t => {
  const w = app(t, `window.r = () => { scene = { id: 'localpack', title: '📦 Part 3: Demon Slayer? (5 Rollen)' };
    return { titel: ordnerSzenenTitel(), name: ordnerName('Tanjiro / Nezuko*: "Test". ', 24), ohne: (() => { scene = null; return ordnerSzenenTitel(); })() }; };`);
  assert.deepEqual(JSON.parse(JSON.stringify(w.r())), { titel: 'Part 3 Demon Slayer', name: 'Tanjiro Nezuko Test', ohne: 'Szene' });
});

test('first visit follows the browser language', t => {
  const w = app(t, '');
  w.localStorage.removeItem('ss-lang');
  Object.defineProperty(w.navigator, 'languages', { value: ['de-DE', 'en'], configurable: true });
  w.document.dispatchEvent(new w.CustomEvent('ss-langchange'));
  assert.equal(w.getLang(), 'de');
  w.localStorage.setItem('ss-lang', 'en');
  w.document.dispatchEvent(new w.CustomEvent('ss-langchange'));
  assert.equal(w.getLang(), 'en', 'a stored choice always wins');
});

// Fork-Patch 71: WAV-Kodierung muss ein gueltiges 16-Bit-PCM-WAV liefern (Kopf, Werte, Begrenzung).
test('lossless takes are valid 16-bit PCM WAV files and are recognised by their header', t => {
  const w = app(t, `window.r = () => {
    const ab = wavKodieren([new Float32Array([0, 0.5, -0.5, 1.5, -2])], 48000);
    const dv = new DataView(ab);
    const s = o => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
    return { riff: s(0), wave: s(8), fmt: s(12), data: s(36), groesse: ab.byteLength, format: dv.getUint16(20, true), kanaele: dv.getUint16(22, true),
             rate: dv.getUint32(24, true), bits: dv.getUint16(34, true), daten: dv.getUint32(40, true),
             werte: [0, 1, 2, 3, 4].map(i => dv.getInt16(44 + i * 2, true)), mime: takeMimeVon(ab),
             webm: takeMimeVon(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]).buffer) };
  };`);
  assert.deepEqual(JSON.parse(JSON.stringify(w.r())), { riff: 'RIFF', wave: 'WAVE', fmt: 'fmt ', data: 'data', groesse: 54, format: 1, kanaele: 1,
    rate: 48000, bits: 16, daten: 10, werte: [0, 16383, -16384, 32767, -32768], mime: 'audio/wav', webm: 'audio/webm' });
});

// Fork-Patch 71: Die ZIP-Sicherung muss sich mit dem eigenen Leser (Packs) und jedem
// normalen Entpacker oeffnen lassen — CRC wie zlib, Umlaute in Dateinamen.
test('backup ZIPs round-trip through the pack reader with correct CRCs and umlauts', async t => {
  const zlib = require('node:zlib');
  const w = app(t, `window.bau = () => zipBauen([{ name: 'Kapitel ä/0001 - Take.wav', daten: new Uint8Array([1, 2, 3, 250]) }, { name: 'Kapitel ä/stand.json', daten: new TextEncoder().encode('{"a":1}') }]);
    window.lies = async b => { const m = await readZipEntries(await b.arrayBuffer()); return [...m].map(([n, d]) => [n, [...d]]); };
    window.crc = u => zipCrc32(u);`);
  w.TextDecoder = TextDecoder;
  const blob = w.bau();
  const zurueck = JSON.parse(JSON.stringify(await w.lies(blob)));
  assert.deepEqual(zurueck, [['Kapitel ä/0001 - Take.wav', [1, 2, 3, 250]], ['Kapitel ä/stand.json', [...Buffer.from('{"a":1}')]]]);
  const probe = new Uint8Array([...Buffer.from('Synchronstudio')]);
  if (typeof zlib.crc32 === 'function') assert.equal(w.crc(probe), zlib.crc32(Buffer.from(probe)));
});

// Fork-Patch 74: „Neue Runde (gleiche Szene)" setzte bei allen videoReady auf false,
// ohne dass sich jemand neu meldete — der Host konnte die Runde nie starten.
test('a new round with the same scene reports the already loaded video again', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1';
    players = [{ id: myId, key: 'k1', name: 'Jonas', role: 0, ready: true, done: 2, total: 2, loadPct: 100, videoReady: true }];
    scene = { id: 'testszene', title: 'Test', videoUrl: 'scenes/test.mp4', roles: [{ id: 0, name: 'A' }], lines: [] };
    myVideoReady = true; myLoadPct = 100;
    window.runde = () => { resetForNewRound(); const me = players.find(p => p.id === myId); return { bereit: me.ready, video: me.videoReady, pct: me.loadPct }; };`);
  assert.deepEqual(JSON.parse(JSON.stringify(w.runde())), { bereit: false, video: true, pct: 100 });
});

// Fork-Patch 74: „Nochmal aufnehmen" nur auf Zeilen, die einen Take haben.
test('record button says record again only on lines that have a take', t => {
  const w = app(t, `myLines = [{ idx: 0, chars: [0], t: 0, end: 2 }, { idx: 1, chars: [0], t: 3, end: 4 }, { idx: 2, chars: [0], t: 5, end: 6 }];
    takes = { 0: new Uint8Array(10).buffer, 2: 'SKIP' };
    window.label = i => { boothZeilenZustand(myLines[i]); return document.getElementById('btn-line-rec').textContent; };`);
  assert.match(w.label(0), /again|Nochmal/);
  assert.doesNotMatch(w.label(1), /again|Nochmal/);
  assert.doesNotMatch(w.label(2), /again|Nochmal/);
});

// Fork-Patch 74: Nach dem Start kam „Premiere für alle starten" mit dem nächsten Zustand zurück.
test('premiere start button stays hidden once the premiere has started', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1';
    players = [{ id: myId, key: 'k1', name: 'Jonas', prem: true }, { id: 'p2', name: 'Max', prem: true }];
    window.zustand = (laeuft) => { premiereLocked = laeuft; myPremLocalReady = true; renderPremState();
      return { knopf: document.getElementById('btn-prem-start').style.display, text: document.getElementById('prem-status').textContent }; };`);
  const vor = w.zustand(false);
  assert.equal(vor.knopf, '');
  assert.match(vor.text, /start/i);
  const nach = w.zustand(true);
  assert.equal(nach.knopf, 'none');
  assert.equal(nach.text, '');
});

// Fork-Patch 74: Im Warteraum vor dem Mix keine Nachbessern-Liste — der Host würde die Korrektur verwerfen.
test('no re-record list in the waiting room before the mix exists', t => {
  const w = app(t, `myKey = 'k1'; players = [{ id: myId, key: 'k1', name: 'Jonas', role: 0 }];
    scene = { id: 'testszene', title: 'Test', roles: [{ id: 0, name: 'A' }], lines: [{ t: 0, end: 1, chars: [0], text: 'Hallo' }] };
    window.liste = (mix) => { mixItems = mix ? [{}] : []; renderRedoPanel('redo-panel-wait'); return document.getElementById('redo-panel-wait').querySelectorAll('.redo-btn').length; };`);
  assert.equal(w.liste(false), 0);
  assert.equal(w.liste(true), 1);
});

// Synchronstudio 2.0: Schritt-Anzeige folgt dem Stand der Runde
test('2.0 step bar shows the current step and the next thing to do', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1';
    players = [{ id: myId, key: 'k1', name: 'Jonas (Host)', role: null, ready: false }];
    window.stand = () => { s2Schritte('scr-lobby'); const n = document.getElementById('s2-steps');
      return { jetzt: (n.querySelector('.s2-step.now') || {}).textContent, next: (n.querySelector('.s2-next') || {}).textContent, fertig: n.querySelectorAll('.s2-step.done').length, hidden: n.hidden }; };
    window.szene = () => { scene = { id: 's', title: 'T', roles: [{ id: 1, name: 'A' }], lines: [] }; };
    window.rolle = () => { players[0].role = 1; };
    window.bereit = () => { players[0].ready = true; };`);
  let s = w.stand();
  assert.equal(s.hidden, false);
  assert.match(s.jetzt, /Scene|Szene/);
  assert.match(s.next, /scene|Szene/i);
  w.szene(); s = w.stand();
  assert.match(s.jetzt, /Role|Rolle/); assert.equal(s.fertig, 1);
  assert.match(s.next, /role|Rolle/i);
  w.rolle(); s = w.stand();
  assert.match(s.next, /ready|bereit/i);
  w.bereit(); s = w.stand();
  assert.match(s.next, /start/i);
});

test('2.0 guests see a waiting card until the host has picked a scene', t => {
  const w = app(t, `myKey = 'k2'; logicalHostKey = 'k1';
    players = [{ id: 'h', key: 'k1', name: 'Jonas (Host)' }, { id: myId, key: 'k2', name: 'Max' }];
    window.sicht = () => { s2GastWarten('scr-lobby'); const c = document.getElementById('s2-guest-wait');
      return { an: c.style.display !== 'none', titel: document.getElementById('s2-gw-title').textContent, tipps: document.querySelectorAll('#s2-gw-tips li').length }; };
    window.szene = () => { scene = { id: 's', title: 'T', roles: [], lines: [] }; };`);
  const a = w.sicht();
  assert.equal(a.an, true);
  assert.match(a.titel, /Jonas/);
  assert.equal(a.tipps, 3);
  w.szene();
  assert.equal(w.sicht().an, false);
});

test('2.0 roles show the character picture, or an initial when there is none', t => {
  const w = app(t, `scene = { id: 's', title: 'T', avatars: { 1: 'scenes/x/a.png' }, roles: [{ id: 1, name: 'Tanjiro' }, { id: 2, name: 'nezuko' }], lines: [] };
    window.bild = i => s2RollenBild(scene.roles[i]);`);
  assert.match(w.bild(0), /<img class="s2-rav" src="[^"]*scenes\/x\/a\.png"/);
  assert.match(w.bild(1), /s2-rav-leer[^>]*>N</);
});

test('2.0 booth timeline marks recorded, skipped and current lines and jumps on click', t => {
  const w = app(t, `scene = { id: 's', title: 'T', roles: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      lines: [{ t: 0, end: 2, chars: [1], text: 'a' }, { t: 2, end: 4, chars: [2], text: 'b' }, { t: 4, end: 6, chars: [1], text: 'c' }, { t: 6, end: 8, chars: [1], text: 'd' }] };
    myLines = [0, 2, 3].map(i => ({ ...scene.lines[i], idx: i })); curLine = 1;
    takes = { 0: new Uint8Array(4).buffer, 3: 'SKIP' };
    window.zl = () => { s2Zeitleiste(myLines[curLine]); const tl = document.getElementById('s2-tl');
      return { klassen: [...tl.querySelectorAll('b')].map(b => b.dataset.idx + ':' + b.className).join(','), andere: tl.querySelectorAll('i.s2-other').length }; };
    window.klick = idx => { document.querySelector('#s2-tl b[data-idx="' + idx + '"]').click(); return curLine; };`);
  const z = w.zl();
  assert.equal(z.klassen, '0:ok,2:now,3:skip');
  assert.equal(z.andere, 1);
  assert.equal(w.klick(0), 0);
});

test('2.0 scene tiles get a duration badge and never break without IntersectionObserver', t => {
  const w = app(t, `sceneList = [{ id: 'a', title: 'A (2 Rollen)', approxDur: 81, previewUrl: 'previews/a.mp4', roles: [{ id: 1, name: 'X' }, { id: 2, name: 'Y' }], lineCount: 3 }];
    window.raster = () => { renderSceneGrid(''); const g = document.getElementById('scene-grid');
      return { dauer: (g.querySelector('.s2-dur') || {}).textContent, titel: (g.querySelector('.st-title') || {}).textContent }; };`);
  const r = w.raster();
  assert.equal(r.dauer, '1:21');
  assert.equal(r.titel, 'A');
});

// 2.1: Host bricht die Runde fuer alle ab — nur der Host sieht den Knopf, der erste Klick fragt nur.
test('2.1 only the host can cancel the round, and only on the second click', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1'; redoMode = null;
    players = [{ id: myId, key: 'k1', name: 'Jonas', role: 0, ready: true }, { id: 'g', key: 'k2', name: 'Max', role: 1, ready: true }];
    scene = { id: 'testszene', title: 'Test', videoUrl: 'scenes/test.mp4', roles: [{ id: 0, name: 'A' }, { id: 1, name: 'B' }], lines: [] };
    window.gesendet = []; broadcast = m => { window.gesendet.push(JSON.stringify(m)); };
    window.knopf = scr => { s2AbbruchKnoepfe(scr); const b = document.getElementById('s2-abbruch'); return b ? b.style.display !== 'none' : false; };
    window.gast = () => { logicalHostKey = 'k2'; };
    window.redo = () => { redoMode = 3; };
    window.klick = () => { const b = document.getElementById('s2-abbruch'); b.click(); return { scharf: b.dataset.scharf === '1', text: b.textContent, gesendet: window.gesendet.slice() }; };`);
  assert.equal(w.knopf('scr-booth'), true);
  assert.equal(w.knopf('scr-lobby'), false);
  assert.equal(w.knopf('scr-booth'), true);
  const erst = w.klick();
  assert.equal(erst.scharf, true);
  assert.match(erst.text, /again|Nochmal/);
  assert.equal(erst.gesendet.length, 0, 'the first click must not cancel anything');
  const zweit = w.klick();
  assert.equal(zweit.scharf, false);
  assert.deepEqual([...zweit.gesendet].filter(m => m.includes('"again"')), ['{"t":"again","grund":"abbruch"}']);
  w.redo();
  assert.equal(w.knopf('scr-booth'), false, 'hidden while re-recording a single line');
  w.gast();
  assert.equal(w.knopf('scr-booth'), false, 'guests never see the button');
});

// ─── Synchronstudio 2.2 ───────────────────────────────────────────────
const S22_PUFFER = `window.puffer = (dauer, stuecke) => {
    const sr = 8000, n = Math.round(sr * dauer), d = new Float32Array(n);
    let seed = 7;
    for (let i = 0; i < n; i++) { seed = (seed * 16807) % 2147483647; d[i] = ((seed / 2147483647) - 0.5) * 0.002; }
    for (const [a, b, amp] of stuecke) for (let i = Math.round(a * sr); i < Math.min(n, Math.round(b * sr)); i++) d[i] += amp * Math.sin(i * 0.3);
    return { numberOfChannels: 1, sampleRate: sr, length: n, duration: dauer, getChannelData: () => d };
  };`;

test('2.2 timing: start and end are measured against the original, a breath click does not count', t => {
  const w = app(t, S22_PUFFER + `
    window.mess = (o, k) => JSON.stringify(s2TimingAus(puffer(2, o), puffer(2, k)));`);
  const r = JSON.parse(w.mess([[0.30, 1.20, 0.3]], [[0.10, 0.11, 0.3], [0.42, 1.25, 0.3]]));
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.einsatzMs - 120) <= 10, 'start ' + r.einsatzMs);
  assert.ok(Math.abs(r.endeMs - 50) <= 10, 'end ' + r.endeMs);
  const frueh = JSON.parse(w.mess([[0.50, 1.20, 0.3]], [[0.40, 1.20, 0.05]]));
  assert.ok(Math.abs(frueh.einsatzMs + 100) <= 10, 'a quieter take is measured the same way: ' + frueh.einsatzMs);
  assert.equal(JSON.parse(w.mess([[0.30, 1.20, 0.3]], [])).ok, false, 'silence gives no number');
  assert.equal(JSON.parse(w.mess([[0.05, 0.40, 0.3]], [[1.80, 1.95, 0.3]])).ok, false, 'more than 1.5 s apart is not timing');
});

test('2.2 one click aligns the take, it is stored with the line and undo brings it back', t => {
  const w = app(t, `scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'A' }], lines: [{ t: 10, end: 12, chars: [0], text: 'x', orig: 'o.mp3' }] };
    myLines = [{ ...scene.lines[0], idx: 0, who: 'A' }]; curLine = 0;
    takes = { 0: new Uint8Array(400).buffer };
    takeTiming[0] = { ok: true, einsatzMs: 130, endeMs: 40, origOn: 0.3, takeOn: 0.43, origOff: 1.2, takeOff: 1.24 };
    s2TimingFuer[0] = takes[0];
    window.zeig = () => { s2TimingZeigen(myLines[0]); const el = document.getElementById('s2-timing'); return { text: el.textContent, hidden: el.hidden, knopf: (el.querySelector('[data-s2t]') || {}).dataset?.s2t || '' }; };
    window.klick = () => document.querySelector('#s2-timing [data-s2t]').click();
    window.stand = () => JSON.stringify({ v: takeVersatz[0], sek: versatzSek(0), e: takeEinstellungenVon(0).shift });
    window.zurueckholen = () => { const s = takeEinstellungenVon(0); takes = {}; takeVersatz = {}; takeStandUebernehmen({ 0: { wert: new Uint8Array(400).buffer, ...s } }, [0]); return takeVersatz[0]; };`);
  let z = w.zeig();
  assert.equal(z.hidden, false);
  assert.match(z.text, /130 ms/);
  assert.match(z.text, /late|zu spät/);
  assert.equal(z.knopf, 'angleichen');
  w.eval("document.getElementById('scr-booth').classList.add('active')");
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'a', bubbles: true }));   // Taste A = Angleichen
  const s = JSON.parse(w.stand());
  assert.equal(s.v, -0.13);
  assert.equal(s.sek, -0.13, 'the mix starts the take 130 ms earlier');
  assert.equal(s.e, -0.13, 'saved with the line settings');
  z = w.zeig();
  assert.match(z.text, /earlier|nach vorne/);
  assert.equal(z.knopf, 'zurueck');
  assert.equal(w.zurueckholen(), -0.13, 'restored after closing and continuing');
  w.klick();
  assert.equal(JSON.parse(w.stand()).v, undefined);
});

test('2.2 sync band spreads the words over the spoken parts of the original', t => {
  const w = app(t, `window.band = (text, segs, dauer) => JSON.stringify(s2BandWoerter(text, segs, dauer));
    window.abschnitte = () => { const env = new Float32Array(200).fill(-70);
      for (let i = 20; i < 60; i++) env[i] = -20; for (let i = 70; i < 120; i++) env[i] = -20; for (let i = 150; i < 180; i++) env[i] = -20;
      return JSON.stringify(s2Sprechabschnitte(env)); };`);
  const ws = JSON.parse(w.band("Hallo, wie geht's dir?", [[0, 0.5], [0.9, 1.6]], 2));
  assert.deepEqual(ws.map(x => x.text), ['Hallo,', 'wie', "geht's", 'dir?']);
  assert.equal(ws[0].t0, 0);
  assert.ok(Math.abs(ws[3].t1 - 1.6) < 1e-6);
  for (let i = 1; i < ws.length; i++) assert.ok(ws[i].t0 >= ws[i - 1].t1 - 1e-9, 'words in order');
  for (const x of ws) assert.ok(!(x.t0 > 0.5 + 1e-6 && x.t0 < 0.9 - 1e-6), 'no word starts in the pause of the original: ' + x.text + ' ' + x.t0);
  assert.deepEqual(JSON.parse(w.band('Kein Was — wenn', null, 2)).map(x => x.text), ['Kein', 'Was —', 'wenn'], 'a lone dash is a pause, not a word');
  const gleich = JSON.parse(w.band('wenn ich', null, 2)).map(x => (x.t1 - x.t0) / x.text.length);
  assert.ok(Math.abs(gleich[0] - gleich[1]) < 1e-9, 'every letter gets the same time, so words are stretched evenly');
  const ohne = JSON.parse(w.band('eins zwei', null, 3));
  assert.equal(ohne[0].t0, 0);
  assert.ok(Math.abs(ohne[1].t1 - 3) < 1e-6);
  assert.deepEqual(JSON.parse(w.abschnitte()), [[0.2, 1.2], [1.5, 1.8]], 'gaps under 180 ms are merged');
});

test('2.2 director mode: host relays takes to the director and verdicts back, only to chosen players', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1';
    players = [{ id: myId, key: 'k1', name: 'Jonas (Host)' }, { id: 'pa', key: 'k2', name: 'Anna' }, { id: 'pb', key: 'k3', name: 'Ben', role: 0 }];
    window.post = { pa: [], pb: [] };
    conns.set('pa', { open: true, peer: 'pa', send: m => window.post.pa.push(m) });
    conns.set('pb', { open: true, peer: 'pb', send: m => window.post.pb.push(m) });
    broadcast = () => {};
    window.flaggen = () => JSON.stringify(players.map(p => (p.regie ? 'R' : '') + (p.regieAus ? 'x' : '') || '-'));
    window.take = (von, bytes) => handleMsg({ t: 'regieTake', idx: 2, versuch: 1, buf: new ArrayBuffer(bytes || 100), effect: 'none',
      timing: { ok: true, einsatzMs: 130, endeMs: 20, junk: 'x' }, rolle: 'Rolle' }, { peer: von });
    window.urteil = (von, extra) => handleMsg(Object.assign({ t: 'regieUrteil', an: 'k3', idx: 2, versuch: 1, ok: false, chips: ['lauter', 'bogus', 'lauter'], notiz: 'a'.repeat(200) }, extra || {}), { peer: von });
    window.ziele = aus => handleMsg({ t: 'regieZiele', aus }, { peer: 'pa' });
    window.letzte = k => { const m = window.post[k][window.post[k].length - 1]; if (!m) return null;
      return JSON.stringify(Object.assign({}, m, { buf: m.buf ? m.buf.byteLength : null, meta: m.meta ? Object.keys(m.meta).sort() : null })); };
    window.anzahl = k => window.post[k].length;`);
  w.eval("regieWaehlen('k2')");
  assert.equal(w.flaggen(), '["-","R","-"]');
  w.take('pb');
  const fwd = JSON.parse(w.letzte('pa'));
  assert.equal(fwd.t, 'regieTake');
  assert.equal(fwd.von, 'k3');
  assert.equal(fwd.name, 'Ben');
  assert.equal(fwd.idx, 2);
  assert.equal(fwd.buf, 100);
  assert.deepEqual(fwd.timing, { ok: true, einsatzMs: 130, endeMs: 20 }, 'only clean numbers are passed on');
  assert.ok(fwd.meta.includes('von'));
  w.urteil('pa');
  const u = JSON.parse(w.letzte('pb'));
  assert.equal(u.t, 'regieUrteil');
  assert.equal(u.ok, false);
  assert.deepEqual(u.chips, ['lauter']);
  assert.equal(u.notiz.length, 80);
  const vorher = w.anzahl('pb');
  w.urteil('pb', { an: 'k3' });
  assert.equal(w.anzahl('pb'), vorher, 'only the director can give a verdict');
  w.take('pb', 13 * 1024 * 1024);
  assert.equal(JSON.parse(w.letzte('pb')).frei, true, 'oversized takes are not forwarded, the player is released');
  w.ziele(['k3']);
  assert.equal(w.flaggen(), '["-","R","x"]');
  const bisher = w.anzahl('pa');
  w.take('pb');
  assert.equal(w.anzahl('pa'), bisher, 'players the director left out are not directed');
  assert.equal(JSON.parse(w.letzte('pb')).frei, true);
  w.eval("regieWaehlen('k2')");
  assert.equal(w.flaggen(), '["-","-","-"]', 'second click removes the director');
});

test('2.2 directed player waits for the verdict, is held on the line and released by it', async t => {
  const w = app(t, `isHost = false; myKey = 'k3'; myId = 'pb'; logicalHostKey = 'k1';
    players = [{ id: 'host', key: 'k1', name: 'Jonas (Host)' }, { id: 'pa', key: 'k2', name: 'Anna', regie: true }, { id: 'pb', key: 'k3', name: 'Ben', role: 0 }];
    scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'A' }], lines: [{ t: 0, end: 2, chars: [0], text: 'eins' }, { t: 3, end: 4, chars: [0], text: 'zwei' }] };
    myLines = scene.lines.map((l, i) => ({ ...l, idx: i, who: 'A' })); curLine = 0; redoMode = null;
    window.gesendet = []; sendHost = m => window.gesendet.push(m);
    window.aufnehmen = async () => { takes[0] = new Uint8Array(4000).buffer; await s2NachTake(myLines[0], takes[0]); };
    window.zustand = () => { regieKabineZeigen(); regieKnoepfeSperren(); const b = document.getElementById('s2-regie-warte');
      return { cls: b.className, text: b.textContent, next: document.getElementById('btn-line-next').disabled, rec: document.getElementById('btn-line-rec').disabled, cur: curLine }; };
    window.weiterVersuchen = () => { curLine = 1; renderLine(); return curLine; };
    window.gesendetKurz = () => JSON.stringify(window.gesendet.map(m => m.t + ':' + m.idx + ':' + m.versuch + ':' + (m.meta ? m.meta.versuch : '')));
    window.regieWeg = () => { players[1].offline = true; regieZustandPruefen(); return regieWarte; };`);
  await w.aufnehmen();
  assert.equal(w.gesendetKurz(), '["regieTake:0:1:1"]');
  let z = w.zustand();
  assert.match(z.cls, /s2-rw-warte/);
  assert.match(z.text, /Anna/);
  assert.equal(z.next, true, 'no “next” while the director listens');
  assert.equal(z.rec, true);
  assert.equal(w.weiterVersuchen(), 0, 'held on the line');
  w.eval("regieUrteilDa({ idx: 0, versuch: 1, ok: false, chips: ['frueher'] })");
  z = w.zustand();
  assert.match(z.cls, /s2-rw-no/);
  assert.match(z.text, /Come in earlier|Früher rein/);
  assert.equal(z.next, true, 'again means again');
  assert.equal(z.rec, false, 'but recording is allowed');
  await w.aufnehmen();
  assert.equal(JSON.parse(w.gesendetKurz())[1], 'regieTake:0:2:2');
  w.eval("regieUrteilDa({ idx: 0, versuch: 1, ok: true })");
  assert.match(w.zustand().cls, /s2-rw-warte/, 'a verdict on the older take is ignored');
  w.eval("regieUrteilDa({ idx: 0, versuch: 2, ok: true })");
  w.eval('renderLine()');
  z = w.zustand();
  assert.match(z.cls, /s2-rw-ok/);
  assert.equal(z.next, false, 'good → next is free');
  await w.aufnehmen();
  assert.equal(w.regieWeg(), null, 'director gone → nobody waits');
});

test('2.2 only the logical host gets the director button, and a match gives the director a role only if one is left', t => {
  const w = app(t, `isHost = true; myKey = 'k1'; logicalHostKey = 'k1'; broadcast = () => {};
    players = [{ id: myId, key: 'k1', name: 'Jonas (Host)' }, { id: 'pa', key: 'k2', name: 'Anna' }, { id: 'pb', key: 'k3', name: 'Ben' }];
    window.karte = i => playerCard(players[i]);
    window.gast = () => { logicalHostKey = 'k2'; };
    window.match3 = () => { scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'A' }, { id: 1, name: 'B' }], lines: [] };
      const r = []; for (let n = 0; n < 20; n++) { rouletteRoles(); r.push(players[1].role); } return JSON.stringify(r); };`);
  assert.match(w.karte(0), /data-regie="k1"/, 'the host can make himself director');
  assert.match(w.karte(2), /data-regie="k3"/);
  w.eval("regieWaehlen('k2')");
  assert.match(w.karte(1), /s2-regie-tag/);
  assert.deepEqual(JSON.parse(w.match3()), Array(20).fill(null), 'two roles, two other players: the director only directs');
  w.gast();
  assert.doesNotMatch(w.karte(2), /data-regie=/, 'guests never see the button');
});

test('2.2 a new room host takes over the director from the player flags; blind mode shows no timing', t => {
  const w = app(t, `isHost = true; myKey = 'k2';
    players = [{ id: myId, key: 'k2', name: 'Anna' }, { id: 'pb', key: 'k3', name: 'Ben', regie: true }, { id: 'pc', key: 'k4', name: 'Cem', regieAus: true }];
    window.uebernehmen = () => { regieFlagsAnwenden(); return JSON.stringify({ key: regieHost.key, aus: regieHost.aus, flags: players.map(p => (p.regie ? 'R' : '') + (p.regieAus ? 'x' : '') || '-') }); };
    window.blind = () => { scene = { id: 's', title: 'T', blind: true, roles: [{ id: 0, name: 'A' }], lines: [{ t: 0, end: 2, chars: [0], text: 'geheim', orig: 'o.mp3' }] };
      myLines = [{ ...scene.lines[0], idx: 0, who: 'A' }]; curLine = 0; takes = { 0: new Uint8Array(40).buffer };
      s2TimingZeigen(myLines[0]); return { timing: document.getElementById('s2-timing').hidden, woerter: s2BandLayout(myLines[0]).woerter.length }; };`);
  assert.equal(w.uebernehmen(), JSON.stringify({ key: 'k3', aus: ['k4'], flags: ['-', 'R', 'x'] }), 'after a host change the director and the left-out players stay');
  const b = w.blind();
  assert.equal(b.timing, true, 'no timing number in blind mode');
  assert.equal(b.woerter, 0, 'the band shows no text in blind mode');
});

test('2.2 script column shows the lines around the current one and own lines jump on click', t => {
  const w = app(t, `scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'Kazuma' }, { id: 1, name: 'Aqua' }],
      lines: [{ t: 0, end: 1, chars: [0], who: 'Kazuma', text: 'eins' }, { t: 1, end: 2, chars: [1], who: 'Aqua', text: 'zwei' },
              { t: 2, end: 3, chars: [1], who: 'Aqua', text: 'drei' }, { t: 3, end: 4, chars: [0], who: 'Kazuma', text: 'vier' }] };
    myLines = [1, 2].map(i => ({ ...scene.lines[i], idx: i })); curLine = 1; redoMode = null;
    window.skript = () => { s2Skript(myLines[curLine]); return { vor: document.getElementById('s2-ctx-vor').textContent, nach: document.getElementById('s2-ctx-nach').textContent,
      klickbar: [...document.querySelectorAll('#scr-booth [data-s2-zeile]')].map(e => e.dataset.s2Zeile).join(','), jetzt: !!document.querySelector('#scr-booth .s2-jetzt #line-text') }; };
    window.klick = i => { document.querySelector('#scr-booth [data-s2-zeile="' + i + '"]').click(); return curLine; };`);
  const s = w.skript();
  assert.match(s.vor, /Kazuma.*eins/);
  assert.match(s.vor, /Aqua · (du|you)zwei/);
  assert.match(s.nach, /Kazuma.*vier/);
  assert.equal(s.klickbar, '1', 'only own lines are clickable');
  assert.equal(s.jetzt, true, 'the old line fields live on inside the current block');
  assert.equal(w.klick(1), 0, 'clicking an own line jumps there');
});

test('patch 87 script column: the line right before and after never disappear, also when redoing one line', t => {
  const w = app(t, `scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'Sae' }, { id: 1, name: 'Rin' }],
      lines: [{ t: 0, end: 1, chars: [0], who: 'Sae', text: 'eins' }, { t: 1, end: 2, chars: [1], who: 'Rin', text: 'zwei' },
              { t: 2, end: 3, chars: [1], who: 'Rin', text: 'drei' }, { t: 3, end: 4, chars: [0], who: 'Sae', text: 'vier' }] };
    myLines = [1, 2].map(i => ({ ...scene.lines[i], idx: i })); curLine = 1;
    window.skript = r => { redoMode = r; s2Skript(myLines[curLine]); return { vor: document.getElementById('s2-ctx-vor').textContent, nach: document.getElementById('s2-ctx-nach').textContent,
      klickbar: [...document.querySelectorAll('#scr-booth [data-s2-zeile]')].map(e => e.dataset.s2Zeile).join(',') }; };`);
  const nachbessern = w.skript(2);
  assert.match(nachbessern.vor, /Rin.*zwei/, 'when redoing a single line the cue before it is shown');
  assert.match(nachbessern.nach, /Sae.*vier/, 'and the line after it');
  assert.equal(nachbessern.klickbar, '', 'while redoing, context lines are not offered as jump buttons');
  assert.equal(w.skript(null).klickbar, '1', 'normal recording: own lines stay clickable');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\.s2-eng\d+\s+\.s2-ctx-(vor|nach)\{display:none\}/, 'no squeeze step hides the line right before or after');
  assert.match(html, /\.lineplate\.s2-eng4\{contain:none;flex:1 0 auto;overflow:visible\}/, 'last step lets the column grow instead');
  assert.match(html, /@media \(min-width:701px\) and \(max-width:1179px\)\{\s*#scr-booth \.s2-ctx\{display:flex/, 'medium windows (one column) show the context too');
});

// ── 2.3: Tempo ─────────────────────────────────────────────────────────
const S23_HILFE = `scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'A', effect: 'none' }, { id: 1, name: 'B', effect: 'none' }],
    lines: [{ t: 0, end: 1, chars: [0], text: 'a' }, { t: 2, end: 3, chars: [1], text: 'b' }] };
  window.mk = (n, b) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 7 + b) & 255; return u.buffer; };
  window.leitung = peer => ({ peer, open: true, sent: [], bufferSize: 0, dataChannel: { bufferedAmount: 0 }, send(m) { this.sent.push(m); } });
  window.geladen = [];
  loadMix = (data) => { geladen.push(data); };
  window.T = {
    alsHost(c) { isHost = true; conns.set(c.peer, c); },
    alsGast(c) { isHost = false; hostConn = c; },
    nachricht: (m, c) => handleMsg(m, c),
    hash: x => s2HashVon(x), vorab: () => s2Vorab, hat: c => s2VorabHat(c),
    gesammelt: r => collected.get(r), abgeben: m => abgeben(m), publish: d => publishMix(d),
    frisch: () => s2RundeFrisch(true), spurCache: () => s2SpurCache,
  };`;
const bytes = (w, b) => Array.from(new w.Uint8Array(b instanceof w.ArrayBuffer || b instanceof ArrayBuffer ? b : b.buffer)).join(',');

test('2.3 host: takes sent ahead arrive as references, unknown ones are asked for again with data', t => {
  const w = app(t, S23_HILFE);
  const g = w.leitung('gast1');
  w.T.alsHost(g);
  w.T.nachricht({ t: 'vorabHallo' }, g);
  assert.equal(g.sent.filter(m => m.t === 'vorabHallo').length, 1, 'host answers the hello');
  const X = w.mk(3000, 1), hX = w.T.hash(X);
  assert.equal(w.T.hash(new w.Uint8Array(w.mk(3000, 1))), hX, 'a view hashes like the buffer');
  w.T.nachricht({ t: 'vorab', h: hX, buf: X, hw: { role: 1, idx: 1, gate: 0.2 } }, g);
  assert.ok(w.T.vorab().cache.has(hX) && w.T.hat(g).has(hX), 'stored and noted that the guest has it');

  // Unbekannter Verweis: nichts einsammeln, sondern mit Daten nachfordern
  w.T.nachricht({ t: 'tracks', role: 1, items: [{ idx: 1, startAt: 2, vorabH: 'gibtsnicht' }], outtakes: [] }, g);
  assert.equal(w.T.gesammelt(1), undefined, 'an unresolved submission is not collected');
  const fehlt = g.sent.find(m => m.t === 'vorabFehlt');
  assert.ok(fehlt && fehlt.fuer === 'abgabe' && fehlt.hs.includes('gibtsnicht'));

  assert.equal(w.geladen.length, 0, 'and no mix started');
  // Bekannter Verweis: wird zum echten Take (alle Rollen da → Mischung startet gleich)
  w.T.nachricht({ t: 'tracks', role: 1, items: [{ idx: 1, startAt: 2, vorabH: hX, gate: 0.2 }], outtakes: [] }, g);
  const it = w.geladen[0].find(tr => tr.role === 1).items[0];
  assert.equal(bytes(w, it.buf), bytes(w, X), 'reference resolved to the very same take');
  assert.equal(it.vorabH, undefined);

  // Mischung: was der Gast hat, geht nur als Verweis raus — der Host-Take mit Daten
  const H = w.mk(2000, 9), hH = w.T.hash(H);
  g.sent.length = 0;
  w.T.publish([{ role: 0, items: [{ idx: 0, startAt: 0, buf: H }] }, { role: 1, items: [{ idx: 1, startAt: 2, buf: it.buf }] }]);
  const mix = g.sent.find(m => m.t === 'mix');
  assert.equal(mix.data[1].items[0].vorabH, hX);
  assert.equal(mix.data[1].items[0].buf, undefined, 'own take is not sent back');
  assert.ok(mix.data[0].items[0].buf, 'host take goes out with data');
  assert.ok(w.T.hat(g).has(hH), 'after sending, the guest counts as having it');

  // Gast meldet: fehlt mir → Annahme vergessen, Mischung nochmal MIT Daten
  g.sent.length = 0;
  w.T.nachricht({ t: 'vorabFehlt', hs: [hX, hH], fuer: 'mix' }, g);
  const nochmal = g.sent.find(m => m.t === 'mix');
  assert.ok(nochmal.data[0].items[0].buf && nochmal.data[1].items[0].buf, 'second mix carries the data');
});

test('2.3 guest: a submission repeats only as references, an unknown reference in the mix is fetched', t => {
  const w = app(t, S23_HILFE);
  const h = w.leitung('host');
  w.T.alsGast(h);
  const X = w.mk(4000, 3), hX = w.T.hash(X);
  const msg = { t: 'tracks', role: 0, items: [{ idx: 0, startAt: 0, buf: X }], outtakes: [] };
  // Ohne Hallo vom Host (alte Version): alles wie frueher
  w.T.abgeben(msg);
  assert.ok(h.sent[0].items[0].buf, 'old host gets the data');
  w.T.nachricht({ t: 'vorabHallo' }, h);
  h.sent.length = 0;
  w.T.abgeben(msg);
  assert.ok(h.sent[0].items[0].buf, 'first time to a new host: with data');
  w.T.abgeben(msg);
  assert.equal(h.sent[1].items[0].vorabH, hX, 'second time: only a reference');
  assert.equal(h.sent[1].items[0].buf, undefined);
  // Host fordert nach → alles nochmal mit Daten
  h.sent.length = 0;
  w.T.nachricht({ t: 'vorabFehlt', hs: [hX], fuer: 'abgabe' }, h);
  assert.ok(h.sent.length >= 1 && h.sent.every(m => m.resend), 'everything resent');
  assert.ok(h.sent[0].items[0].buf, 'the first one with data again');

  // Mischung mit Verweis auf den eigenen Take → loadMix bekommt den echten Take
  w.T.nachricht({ t: 'mix', data: [{ role: 0, items: [{ idx: 0, startAt: 0, vorabH: hX }] }] }, h);
  assert.equal(w.geladen.length, 1);
  assert.equal(bytes(w, w.geladen[0][0].items[0].buf), bytes(w, X));
  // Unbekannter Verweis → kein loadMix, sondern Nachforderung
  h.sent.length = 0;
  w.T.nachricht({ t: 'mix', data: [{ role: 1, items: [{ idx: 1, startAt: 2, vorabH: 'fremd' }] }] }, h);
  assert.equal(w.geladen.length, 1, 'no half mix');
  const f = h.sent.find(m => m.t === 'vorabFehlt');
  assert.ok(f && f.fuer === 'mix' && f.hs[0] === 'fremd');
  // Neue Runde: Zwischenspeicher leer, „versteht vorab“ bleibt
  w.T.frisch();
  assert.equal(w.T.vorab().cache.size, 0);
  assert.equal(w.T.spurCache().size, 0);
  assert.ok(w.T.vorab().kann.has(h));
});

test('2.3 offline mix connects every voice just before it starts and lets it go after its tail', async t => {
  const w = app(t, `window.log = []; window.altWeg = 0;
    s2StimmeAnschliessen = (ctx, j) => { log.push({ when: j.when, ende: j.ende, an: ctx.currentTime }); return { disconnect() { j.weg = ctx.currentTime; } }; };
    rendernMitFortschritt = async () => { altWeg++; return 'alt'; };
    window.Z = (ctx, jobs) => s2ZeitplanRendern(ctx, 30, jobs, {});`);
  const fakeCtx = (mitSuspend) => {
    const c = { sampleRate: 100, length: 100 * 30, currentTime: 0, state: 'running', halte: [],
      resume() { this.state = 'running'; },
      async startRendering() {
        this.halte.sort((a, b) => a.t - b.t);
        for (const h of this.halte) { this.currentTime = h.t; this.state = 'suspended'; h.res(); await delay(0); }
        this.currentTime = 30; return 'neu';
      } };
    if (mitSuspend) c.suspend = function (t) { return new Promise(res => this.halte.push({ t, res })); };
    return c;
  };
  const jobs = [0.2, 1.5, 4, 9.9, 17, 25].map(when => ({ when, ende: when + 1, zeile: when }));
  const erg = await w.Z(fakeCtx(true), jobs);
  assert.equal(erg, 'neu');
  assert.equal(w.log.length, jobs.length, 'every voice connected exactly once');
  for (const e of w.log) {
    assert.ok(e.an <= e.when, 'connected before it starts (' + e.when + ' at ' + e.an + ')');
    assert.ok(e.when - e.an <= 3.01, 'but not long before (' + e.when + ' at ' + e.an + ')');
  }
  for (const j of jobs) if (j.ende + 10 < 28) assert.ok(j.weg >= j.ende + 10, 'let go only after its tail');
  // Ohne suspend(): wie frueher alles vorher anschliessen
  w.log.length = 0;
  assert.equal(await w.Z(fakeCtx(false), jobs.map(j => ({ ...j }))), 'alt');
  assert.equal(w.log.length, jobs.length);
  assert.ok(w.log.every(e => e.an === 0));
});

test('2.4 free play: rating offers only “end match”, a new round after a rating counts, the finale shows the real count', t => {
  const w = app(t, `window.gesendet = []; broadcast = m => gesendet.push(m); window.ev = c => eval(c);`);
  w.ev(`isHost = true; myId = 'h'; myKey = 'k'; logicalHostKey = 'k';
    players = [{ id: 'h', name: 'H (Host)' }, { id: 'g', name: 'G' }];
    match.mode = 'free'; match.round = 1; match.rounds = 3; match.totals = {};
    allRatings.set('h', { scores: { g: 4 } }); allRatings.set('g', { scores: { h: 3 } }); finishRating();`);
  const btn = w.document.getElementById('btn-next-round');
  assert.equal(btn.style.display, 'none', 'round 1: nothing to end yet');
  assert.doesNotMatch(btn.textContent, /2\/3|Nächste Runde|Next round/);
  w.ev(`document.getElementById('btn-again').onclick();`);
  assert.equal(w.ev('match.round'), 2, 'a new round after a rating counts up');
  w.ev(`document.getElementById('btn-again').onclick();`);
  assert.equal(w.ev('match.round'), 2, 'but only once per rating');
  w.ev(`ratingDone = false; allRatings.set('h', { scores: { g: 5 } }); allRatings.set('g', { scores: { h: 4 } }); finishRating();`);
  assert.notEqual(btn.style.display, 'none', 'from round 2 the host may end the match');
  assert.match(btn.textContent, /Gesamtwertung|final standings/);
  w.ev(`nextRoundArmed = true; advanceMatch();`);
  const ende = w.gesendet.find(m => m.t === 'matchEnd');
  assert.ok(ende, 'ending goes straight to the finale');
  assert.equal(ende.rounds, 2, 'with the rounds really played');
});

test('2.4 ties for first place get the trophy, one vote is singular', t => {
  const w = app(t, `window.ev = c => eval(c);`);
  w.ev(`players = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];
    showRateResult([{ id: 'a', name: 'A', avg: 4, votes: 2 }, { id: 'b', name: 'B', avg: 4, votes: 2 }, { id: 'c', name: 'C', avg: 2, votes: 1 }], null);`);
  const rows = [...w.document.querySelectorAll('#rate-result .resultrow')].map(r => r.textContent.replace(/\s+/g, ' '));
  assert.match(rows[0], /🏆/); assert.match(rows[1], /🏆/, 'the tie gets the trophy too');
  assert.match(rows[1], /Gleichauf|Tied/);
  assert.match(rows[2], /1 (Stimme|vote)\b/); assert.doesNotMatch(rows[2], /1 (Stimmen|votes)/);
});

test('2.4 leave button lives in the step bar and survives the bar being redrawn', t => {
  const w = app(t, `window.ev = c => eval(c);`);
  w.ev(`document.getElementById('scr-lobby').classList.add('active'); document.getElementById('scr-mic').classList.remove('active');
    isHost = true; myId = 'h'; myKey = 'k'; logicalHostKey = 'k'; players = [{ id: 'h', name: 'H (Host)' }];
    document.getElementById('leave-btn').style.display = ''; s2Jetzt();`);
  const lb = () => w.document.getElementById('leave-btn');
  assert.ok(lb() && lb().closest('#s2-steps'), 'docked in the step bar');
  assert.ok(!w.document.getElementById('s24-hostbtn').hidden, 'host sees the host menu button');
  w.ev(`delete document.getElementById('s2-steps').dataset.sig; scene = { id: 'x', title: 'X', roles: [], lines: [] }; s2Jetzt();`);
  assert.ok(lb(), 'still in the document after the bar was rewritten');
  assert.ok(lb().closest('#s2-steps'), 'and docked again');
  w.ev(`document.getElementById('scr-lobby').classList.remove('active'); document.getElementById('scr-start').classList.add('active'); s2Jetzt();`);
  assert.ok(lb() && !lb().closest('#s2-steps'), 'outside a room it goes back to the corner');
  w.ev(`s24HostMenu(true)`);
  assert.match(w.document.getElementById('s24-host').textContent, /Host/);
});

// ── Fork-Patch 81: Kabinen-Wiedergabe aus einer Hand ───────────────────────────
test('patch 81 booth playback: one at a time, stop halts picture and sound, late answers start nothing', async t => {
  const w = app(t, `scene = { id: 's', title: 'T', roles: [{ id: 0, name: 'A', effect: 'none' }],
      lines: [{ t: 1, end: 3, chars: [0], who: 'A', text: 'eins', orig: 'o1.mp3' }, { t: 5, end: 7, chars: [0], who: 'A', text: 'zwei', orig: 'o2.mp3' }] };
    myLines = scene.lines.map((l, i) => ({ ...l, idx: i })); curLine = 0; redoMode = null;
    takes = { 0: new ArrayBuffer(16) };
    document.getElementById('btn-line-play').disabled = false;   // nach der Aufnahme frei
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById('scr-booth').classList.add('active');
    // Video mit echtem Laufzustand
    const v = document.getElementById('booth-video'); let laeuft = false;
    Object.defineProperty(v, 'paused', { configurable: true, get: () => !laeuft });
    v.play = async () => { laeuft = true; }; v.pause = () => { if (laeuft) { laeuft = false; v.dispatchEvent(new Event('pause')); } };
    // Ton: aufschiebbare Antworten + mitgezählte Quellen
    window.offen = []; window.live = new Set();
    const spaeter = wert => new Promise(res => offen.push(() => res(wert)));
    const ctx = { state: 'running', currentTime: 0, destination: {}, resume: async () => {},
      decodeAudioData: () => spaeter({ duration: 2, numberOfChannels: 1, getChannelData: () => new Float32Array(8) }),
      createBufferSource() { const s = { playbackRate: { value: 1 }, connect() {}, start() { live.add(s); }, stop() { live.delete(s); } }; return s; } };
    getCtx = () => ctx;
    getLineOrigBuffer = () => spaeter({ duration: 2 });
    processTakeBuffer = (c, b) => b; prepareFxTrim = async () => {}; connectChain = () => {}; myEffectiveRole = () => ({ effect: 'none' });
    window.alles = async () => { for (let i = 0; i < 5; i++) { while (offen.length) offen.shift()(); await new Promise(r => setTimeout(r, 0)); } };
    window.knopf = id => document.getElementById(id).click();
    window.lage = () => ({ video: !v.paused, ton: live.size, art: boothSpiel.art,
      orig: document.getElementById('btn-line-orig').textContent, take: document.getElementById('btn-line-play').textContent,
      szene: document.getElementById('btn-line-scene').textContent, vorh: document.getElementById('btn-fx-preview').textContent });
    window.ende = () => { const s = [...live][0]; live.delete(s); s.onended && s.onended(); };
    window.ev = c => eval(c);`);
  const ruhe = (lage, was) => {
    assert.equal(lage.video, false, was + ': video stopped');
    assert.equal(lage.ton, 0, was + ': no sound left');
    assert.equal(lage.art, null, was + ': nothing marked as playing');
    assert.ok(![lage.orig, lage.take, lage.szene, lage.vorh].some(x => /⏹|⏳/.test(x)), was + ': no button left on Stop/loading');
  };
  // Sein Fall: nach der Aufnahme schnell Anhören → Original → Stopp, während noch geladen wird
  w.knopf('btn-line-play');
  assert.match(w.lage().take, /⏳/, 'listen is loading the take');
  w.knopf('btn-line-orig');
  assert.match(w.lage().orig, /⏳/, 'original shows loading');
  assert.doesNotMatch(w.lage().take, /⏹|⏳/, 'listen gave way at once');
  w.knopf('btn-line-orig');            // Stopp, noch während es lädt
  await w.alles();                      // jetzt kommen Take und Original verspätet an
  ruhe(w.lage(), 'stop while loading');

  // Nacheinander: immer genau eine Wiedergabe
  w.knopf('btn-line-orig'); await w.alles();
  assert.deepEqual([w.lage().video, w.lage().ton, w.lage().art], [true, 1, 'orig']);
  assert.match(w.lage().orig, /⏹/);
  w.knopf('btn-line-play'); await w.alles();
  assert.deepEqual([w.lage().video, w.lage().ton, w.lage().art], [true, 1, 'take'], 'listen replaced the original');
  assert.match(w.lage().take, /⏹/, 'listen now has a Stop');
  assert.doesNotMatch(w.lage().orig, /⏹/);
  w.knopf('btn-line-scene'); await w.alles();
  assert.deepEqual([w.lage().video, w.lage().ton, w.lage().art], [true, 0, 'szene'], 'scene stops the take sound');
  w.knopf('btn-line-scene');
  ruhe(w.lage(), 'scene stop');

  // Vorhören ist reiner Ton: hält auch das Video an
  w.knopf('btn-line-scene'); await w.alles();
  w.knopf('btn-fx-preview'); await w.alles();
  assert.deepEqual([w.lage().video, w.lage().ton, w.lage().art], [false, 1, 'vorh']);
  w.knopf('btn-fx-preview');
  ruhe(w.lage(), 'preview stop');

  // Esc hält alles an
  w.knopf('btn-line-orig'); await w.alles();
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  ruhe(w.lage(), 'escape');

  // Natürliches Ende, und ein Stopp-Klick, der knapp danach ankommt, startet nichts neu
  w.knopf('btn-line-play'); await w.alles();
  w.ende();
  ruhe(w.lage(), 'take ended by itself');
  w.knopf('btn-line-play');
  ruhe(w.lage(), 'late stop click right after the end');
  await delay(400);
  w.knopf('btn-line-play'); await w.alles();
  assert.equal(w.lage().art, 'take', 'a click well after the end starts again');

  // Aufnahme-Start beendet jede Wiedergabe, auch eine noch ladende
  w.knopf('btn-line-play'); await w.alles();
  w.knopf('btn-line-orig');
  w.ev(`boothStopAlles()`);   // wie in btn-line-rec
  await w.alles();
  ruhe(w.lage(), 'record start');

  // Kabine verlassen: nichts läuft im Hintergrund weiter
  w.knopf('btn-line-orig'); await w.alles();
  w.ev(`show('scr-wait')`);
  ruhe(w.lage(), 'leaving the booth');
});

// ── Fork-Patch 82: ZIP-Sicherung laden/sichern ───────────────────────────────
// Kleiner IndexedDB-Ersatz fuer jsdom: genau das, was takeTx/takeSaetzeLesen/ordnerDbTx
// brauchen (open, transaction, put/get/delete, openCursor mit IDBKeyRange.bound).
function fakeIdb(w, vorgabe) {
  const dbs = vorgabe || new Map();
  w.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper, includes: k => k >= lower && k <= upper }) };
  const kopie = v => (v && typeof v === 'object' && !Array.isArray(v)) ? Object.assign({}, v, v.wert && typeof v.wert === 'object' && v.wert.slice ? { wert: v.wert.slice(0) } : {}) : v;
  w.indexedDB = { open(name) {
    const req = {};
    setTimeout(() => {
      if (!dbs.has(name)) dbs.set(name, new Map());
      const stores = dbs.get(name);
      const db = {
        objectStoreNames: { contains: n => stores.has(n) },
        createObjectStore: n => { stores.set(n, new Map()); },
        close() {},
        transaction(n) {
          if (!stores.has(n)) stores.set(n, new Map());
          const data = stores.get(n);
          let offen = 0; const tx = { fertig: false };
          const pruefen = () => { if (!offen && !tx.fertig) { tx.fertig = true; setTimeout(() => tx.oncomplete && tx.oncomplete(), 0); } };
          const plan = fn => { offen++; setTimeout(() => { try { fn(); } finally { offen--; pruefen(); } }, 0); };
          tx.objectStore = () => ({
            put(v, k) { const r = {}; plan(() => { data.set(k, kopie(v)); r.onsuccess && r.onsuccess(); }); return r; },
            get(k) { const r = {}; plan(() => { r.result = kopie(data.get(k)); r.onsuccess && r.onsuccess(); }); return r; },
            delete(k) { plan(() => { if (k && typeof k === 'object') { for (const key of [...data.keys()]) if (k.includes(key)) data.delete(key); } else data.delete(k); }); return {}; },
            openCursor(range) {
              const r = {}; const keys = [...data.keys()].filter(k => !range || range.includes(k)).sort(); let i = 0;
              const schritt = () => plan(() => {
                if (i >= keys.length) { r.result = null; r.onsuccess && r.onsuccess(); return; }
                const key = keys[i++];
                r.result = { key, value: kopie(data.get(key)), continue: schritt, delete: () => data.delete(key) };
                r.onsuccess && r.onsuccess();
              });
              schritt(); return r;
            }
          });
          setTimeout(pruefen, 0);
          return tx;
        }
      };
      req.result = db;
      req.onupgradeneeded && req.onupgradeneeded();
      req.onsuccess && req.onsuccess();
    }, 0);
    return req;
  } };
  return dbs;
}
// Szene wie Part 6: Tanjiro (Zeilen 1–2) und Akaza (Zeilen 3–6), Jonas hat beide Rollen.
const ZIP_SZENE = `scene = { id: 'zipszene', title: 'Zip Szene (2 Rollen)', roles: [{ id: 0, name: 'Tanjiro' }, { id: 1, name: 'Akaza' }],
    lines: [0, 1, 2, 3, 4, 5].map(i => ({ t: i * 3, end: i * 3 + 2, chars: [i < 2 ? 0 : 1], text: 'Zeile ' + (i + 1) })) };
  players = [{ id: myId, name: 'Jonas', role: 0, extraRoles: [1] }];
  myLines = scene.lines.map((l, idx) => Object.assign({}, l, { idx }));
  takes = {};
  window.ab = f => { const u = new Uint8Array(2000); u.fill(f); u.set([82, 73, 70, 70], 0); return u.buffer; };
  window.wert = w => w == null ? null : w === 'SKIP' ? 'SKIP' : new Uint8Array(w)[100];
  window.geraet = (idx, f, alterMin) => takeTx('readwrite', st => { st.put({ raum: takeRaum(), idx, wert: f === 'SKIP' ? 'SKIP' : ab(f), zeit: Date.now() - alterMin * 60000 }, takeKey(takeRaum(), idx)); });
  window.geraetStand = async () => { const s = await takeSaetzeLesen(takeRaum()); const o = {}; for (const k of Object.keys(s)) o[k] = wert(s[k].wert); return o; };
  window.kabine = () => { const o = {}; for (const l of myLines) o[l.idx] = wert(takes[l.idx]); return o; };
  window.zipVon = (zeilen, trenner) => {
    const enc = new TextEncoder(), dateien = [], z = {}, sep = trenner || '/';
    for (const [idx, e] of Object.entries(zeilen)) {
      if (e.f === 'SKIP') { z[idx] = { skip: true, rolle: e.rolle, zeit: Date.now() - e.alterMin * 60000 }; continue; }
      const datei = String(Number(idx) + 1).padStart(4, '0') + ' - Take - ' + e.rolle + '.wav';
      dateien.push({ name: 'Zip Szene' + sep + datei, daten: new Uint8Array(ab(e.f)) });
      z[idx] = Object.assign({ datei, rolle: e.rolle, zeit: Date.now() - e.alterMin * 60000 }, e.einst || {});
    }
    dateien.push({ name: 'Zip Szene' + sep + 'stand.json', daten: enc.encode(JSON.stringify({ app: 'synchronstudio', format: 1, raum: 'zipszene', titel: 'Zip Szene', zeilen: z })) });
    return zipBauen(dateien);
  };
  window.laden = b => zipLaden(b);
  window.statusText = () => document.getElementById('booth-status').textContent;
  window.ev = c => eval(c);`;

// Der Fall vom 25.11.2026: Der Kumpel hat Akaza aufgenommen und als ZIP gesichert. Auf
// Jonas' Rechner lagen zu Akaza-Zeilen noch alte Saetze (ein „Überspringen“, ein alter
// Test-Take). „ZIP laden“ liess genau diese Zeilen aus — sie fehlten in der Kabine.
test('patch 82 loading a backup ZIP: a take beats an old skip, newer beats older, nothing goes missing', async t => {
  const w = app(t, ZIP_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  const fragen = [];
  w.confirm = f => { fragen.push(f); return true; };
  await w.geraet(0, 10, 60);        // eigener Tanjiro-Take von vorhin, noch nicht fortgesetzt
  await w.geraet(2, 'SKIP', 2880);  // alte Akaza-Zeile: übersprungen
  await w.geraet(3, 30, 2880);      // alte Akaza-Zeile: alter Test-Take
  await w.geraet(4, 40, 60);        // genau derselbe Take wie in der Sicherung
  const zip = w.zipVon({ 2: { f: 52, rolle: 'Akaza', alterMin: 10 }, 3: { f: 53, rolle: 'Akaza', alterMin: 10 },
                         4: { f: 40, rolle: 'Akaza', alterMin: 60 }, 5: { f: 55, rolle: 'Akaza', alterMin: 10, einst: { gain: 1.4, shift: -0.2 } } });
  await w.laden(zip);
  assert.deepEqual(JSON.parse(JSON.stringify(w.kabine())), { 0: 10, 1: null, 2: 52, 3: 53, 4: 40, 5: 55 }, 'every line from the backup is in the booth, plus the own line from this device');
  assert.deepEqual(JSON.parse(JSON.stringify(await w.geraetStand())), { 0: 10, 2: 52, 3: 53, 4: 40, 5: 55 }, 'and in the browser storage');
  assert.equal(w.ev('myLineGains[5]'), 1.4);
  assert.equal(w.ev('takeVersatz[5]'), -0.2, 'the one-click timing fix travels with the backup');
  assert.equal(fragen.length, 1, 'replacing an existing take is asked once');
  assert.match(fragen[0], /^1 line/i);
  assert.match(w.statusText(), /4 lines (in|aus) (the backup|der Sicherung)/i);
  assert.match(w.statusText(), /Akaza 4/);
});

test('patch 82 an older backup never replaces newer takes, and saying no keeps everything here', async t => {
  const w = app(t, ZIP_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  let gefragt = 0;
  w.confirm = () => { gefragt++; return false; };
  await w.geraet(3, 33, 5);         // frisch aufgenommen, nach der Sicherung
  await w.geraet(2, 22, 600);       // älter als die Sicherung
  w.ev(`takes[3] = ab(33)`);        // schon in der Kabine
  const zip = w.zipVon({ 2: { f: 52, rolle: 'Akaza', alterMin: 60 }, 3: { f: 53, rolle: 'Akaza', alterMin: 60 }, 4: { f: 54, rolle: 'Akaza', alterMin: 60 } });
  await w.laden(zip);
  assert.equal(gefragt, 1, 'only line 3 (index 2) of the backup is newer than what is here, so one question');
  assert.deepEqual(JSON.parse(JSON.stringify(w.kabine())), { 0: null, 1: null, 2: 22, 3: 33, 4: 54, 5: null });
  assert.deepEqual(JSON.parse(JSON.stringify(await w.geraetStand())), { 2: 22, 3: 33, 4: 54 });
});

test('patch 82 saving a backup keeps timing fix and recording time, reports open lines, and loads in a fresh browser', async t => {
  const w = app(t, ZIP_SZENE + `
    window.gespeichert = null;
    saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };`);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.confirm = () => true;
  await w.geraet(1, 11, 120);       // nur noch im Browser-Speicher
  w.ev(`takes[0] = ab(10); takeVersatz[0] = 0.25; takes[2] = ab(12); takes[3] = 'SKIP';`);
  await w.ev(`zipSichern()`);
  assert.ok(w.gespeichert, 'a file was saved');
  assert.match(w.statusText(), /3 takes/i);
  assert.match(w.statusText(), /1 skipped/i);
  assert.match(w.statusText(), /(Not recorded yet|Noch ohne Take): Akaza 2/, 'tells which role still has open lines');
  const stand = JSON.parse(new TextDecoder().decode((await w.ev(`readZipEntries`)(await w.gespeichert.b.arrayBuffer())).get('Zip Szene/stand.json')));
  assert.equal(stand.zeilen[0].shift, 0.25);
  assert.ok(Date.now() - stand.zeilen[1].zeit > 100 * 60000, 'a line from the storage keeps its recording time');
  assert.equal(stand.zeilen[3].skip, true);

  const w2 = app(t, ZIP_SZENE);
  fakeIdb(w2);
  w2.TextDecoder = TextDecoder;
  w2.confirm = () => true;
  await w2.laden(w.gespeichert.b);
  assert.deepEqual(JSON.parse(JSON.stringify(w2.kabine())), { 0: 10, 1: 11, 2: 12, 3: 'SKIP', 4: null, 5: null });
  assert.equal(w2.ev('takeVersatz[0]'), 0.25);
});

test('patch 82 a backup that was unpacked and zipped again with backslashes still loads', async t => {
  const w = app(t, ZIP_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.confirm = () => true;
  await w.laden(w.zipVon({ 2: { f: 52, rolle: 'Akaza', alterMin: 10 } }, '\\'));
  assert.equal(w.kabine()[2], 52);
});

// ── Fork-Patch 83: ZIP-Sicherung mit den Takes der Mitspieler ─────────────────
// Der Fall vom 29.11.2026: Jonas (Tanjiro) und der Kumpel (Akaza) nehmen zusammen auf.
// Jonas sichert als ZIP, der Kumpel nicht. Vorher fehlten die Akaza-Lines in der ZIP.
const MIT_SZENE = ZIP_SZENE + `
    players = [{ id: myId, name: 'Jonas', role: 0 }, { id: 'kumpel', name: 'Kumpel', role: 1 }];
    myLines = scene.lines.map((l, idx) => Object.assign({}, l, { idx })).filter(l => l.idx < 2);
    s2VorabVorbereitenPlanen = () => {};
    window.gespeichert = null;
    saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };
    window.vomKumpel = (idx, f, extra) => s2VorabNachricht({ t: 'vorab', buf: ab(f), hw: Object.assign({ role: 1, idx }, extra || {}), sid: scene.id }, { open: true, send() {} });
    window.zipStand = async () => JSON.parse(new TextDecoder().decode((await readZipEntries(await window.gespeichert.b.arrayBuffer())).get('Zip Szene/stand.json')));
    window.zipDatei = async (name) => { const b = (await readZipEntries(await window.gespeichert.b.arrayBuffer())).get('Zip Szene/' + name); return b ? b[100] : null; };`;
const warten = ms => new Promise(r => setTimeout(r, ms || 30));
// Bis die Mitspieler-Takes wirklich im (Ersatz-)Speicher liegen — feste Wartezeiten sind unter Last zu knapp
const bisMit = async (w, n) => {
  for (let i = 0; i < 200; i++) {
    const m = await w.ev(`takeSaetzeLesen(takeMitRaum(takeRaum()), true)`);
    if (Object.keys(m || {}).length >= n) return m;
    await warten(15);
  }
  throw new Error('friend takes never reached the storage');
};

test('patch 83 the backup ZIP holds the other players’ takes and names the roles in the file name', async t => {
  const w = app(t, MIT_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.ev(`takes[0] = ab(10); takes[1] = ab(11);`);
  w.vomKumpel(2, 52); w.vomKumpel(3, 53); w.vomKumpel(4, 54, { effect: 'echo', fxAmount: 0.7 });
  await bisMit(w, 3);
  await w.ev(`zipSichern()`);
  assert.ok(w.gespeichert, 'a file was saved');
  assert.match(w.gespeichert.n, /^Synchro Sicherung - Zip Szene - Tanjiro komplett, Akaza 3 von 4 - \d{4}-\d\d-\d\d \d\d-\d\d\.zip$/);
  const stand = await w.zipStand();
  assert.deepEqual(Object.keys(stand.zeilen).map(Number), [0, 1, 2, 3, 4]);
  assert.equal(stand.zeilen[2].von, 'mitspieler');
  assert.equal(stand.zeilen[0].von, undefined, 'own lines are not marked');
  assert.equal(stand.zeilen[4].ov, 'echo', 'the friend’s line effect travels with it');
  assert.equal(stand.zeilen[4].ovAmt, 0.7);
  assert.equal(await w.zipDatei('0003 - Take - Akaza.wav'), 52);
  assert.match(w.statusText(), /5 takes/i);
  assert.match(w.statusText(), /3 (of them from the other players|von den Mitspielern)/);
  assert.match(w.statusText(), /(Not recorded yet|Noch ohne Take): Akaza 1/);
});

test('patch 83 the friend’s takes survive the end of the round and a reload, but never enter the own storage or booth', async t => {
  const dbs = new Map();
  const w = app(t, MIT_SZENE);
  fakeIdb(w, dbs);
  w.TextDecoder = TextDecoder;
  w.vomKumpel(2, 52); w.vomKumpel(5, 55);
  await bisMit(w, 2);
  w.ev(`s2VorabLeeren(); takes = {};`);   // Runde vorbei, Arbeitsspeicher leer
  assert.deepEqual(JSON.parse(JSON.stringify(await w.geraetStand())), {}, 'nothing of the friend lands in the own storage');
  assert.deepEqual(JSON.parse(JSON.stringify(w.kabine())), { 0: null, 1: null }, 'and nothing in the booth');

  const w2 = app(t, MIT_SZENE);            // Seite neu geladen, derselbe Browser
  // Gleicher Speicher, aber jsdom hat je Fenster eigene ArrayBuffer — umziehen, wie es der Browser auch liefert
  for (const stores of dbs.values()) for (const data of stores.values()) for (const [k, v] of data) {
    if (v && v.wert && typeof v.wert === 'object' && v.wert.byteLength) data.set(k, Object.assign({}, v, { wert: new w2.Uint8Array(new Uint8Array(v.wert)).buffer }));
  }
  fakeIdb(w2, dbs);
  w2.TextDecoder = TextDecoder;
  await w2.ev(`zipSichern()`);
  assert.ok(w2.gespeichert);
  const stand = await w2.zipStand();
  assert.deepEqual(Object.keys(stand.zeilen).map(Number), [2, 5]);
  assert.match(w2.gespeichert.n, / - Akaza 2 von 4 - /);
  assert.match(w2.statusText(), /(Not recorded yet|Noch ohne Take): Tanjiro 2, Akaza 2/);

  // Der Kumpel spielt die ZIP bei sich ein: seine Lines sind in SEINER Kabine
  const w3 = app(t, ZIP_SZENE + `
    players = [{ id: myId, name: 'Kumpel', role: 1 }];
    myLines = scene.lines.map((l, idx) => Object.assign({}, l, { idx })).filter(l => l.idx >= 2);`);
  fakeIdb(w3);
  w3.TextDecoder = TextDecoder;
  w3.confirm = () => true;
  await w3.laden(w2.gespeichert.b);
  assert.deepEqual(JSON.parse(JSON.stringify(w3.kabine())), { 2: 52, 3: null, 4: null, 5: 55 });
});

test('patch 83 newest take per line wins; own booth beats everything; a take beats a skip', async t => {
  const w = app(t, MIT_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  await w.geraet(3, 33, 600);   // alter Akaza-Take von Jonas aus einer frueheren Sitzung
  await w.geraet(4, 'SKIP', 5); // Jonas hatte Akaza-Zeile 5 übersprungen
  w.ev(`takes[0] = ab(10);`);
  w.vomKumpel(0, 90);            // (darf nie die eigene Kabine schlagen)
  w.vomKumpel(3, 53);            // der Kumpel hat sie heute neu aufgenommen
  w.vomKumpel(4, 54);
  await bisMit(w, 3);
  await w.ev(`zipSichern()`);
  const stand = await w.zipStand();
  assert.equal(await w.zipDatei('0001 - Take - Tanjiro.wav'), 10, 'own booth wins');
  assert.equal(await w.zipDatei('0004 - Take - Akaza.wav'), 53, 'the newer take of the friend wins over an old own one');
  assert.equal(await w.zipDatei('0005 - Take - Akaza.wav'), 54, 'a take beats a skip');
  assert.equal(stand.zeilen[3].von, 'mitspieler');
});

test('patch 83 takes from the final mix (players without “vorab”) are kept too; own tracks are not', async t => {
  const w = app(t, MIT_SZENE);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.ev(`takes[0] = ab(10);`);
  w.ev(`mitAusMischungMerken([{ role: 0, items: [{ idx: 0, buf: ab(10) }, { idx: 1, buf: ab(11) }] }, { role: 1, items: [{ idx: 2, buf: new Uint8Array(ab(62)) }, { idx: 3, buf: ab(63), gate: 0.4 }] }])`);
  await bisMit(w, 2);
  await warten(60);   // falls doch noch ein eigener Take nachkaeme
  const mit = await w.ev(`takeSaetzeLesen(takeMitRaum(takeRaum()), true)`);
  assert.deepEqual(Object.keys(mit).map(Number), [2, 3], 'only the other role’s takes are kept');
  assert.equal(mit[3].gate, 0.4);
});

test('patch 83 the backup says “alles komplett” when every line of the scene is in it, and storage groups stay one room', async t => {
  const w = app(t, ZIP_SZENE + `
    window.gespeichert = null;
    saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };`);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = i === 5 ? 'SKIP' : ab(10 + i);`);
  await w.ev(`zipSichern()`);
  assert.match(w.gespeichert.n, /^Synchro Sicherung - Zip Szene - alles komplett - /);
  assert.match(w.statusText(), /(All lines of the scene are in it|Alle Lines der Szene sind drin)/);
  assert.equal(w.ev(`takeGruppe('localpack:ab12~mit|00002')`), 'localpack:ab12');
  assert.equal(w.ev(`takeIstPack('localpack:ab12~mit')`), true, 'friend takes of a film chapter keep for a year like the chapter');
});

// ── Fork-Patch 84: aus dem Warteraum zurück in die Kabine, ZIP im Warteraum ──────
// Der Fall vom 30.11.2026: 10/10 Lines, „Passt, weiter“ → Warteraum mit Minispielen.
// Er will zurück zum Aufnehmen und die ZIP auch nach dem Abgeben sichern können.
const K84 = ZIP_SZENE + `
  window.leitung = peer => ({ peer, open: true, sent: [], bufferSize: 0, dataChannel: { bufferedAmount: 0 }, send(m) { this.sent.push(m); } });
  loadMix = () => {};
  window.K = {
    alsGast(c) { isHost = false; hostConn = c; },
    alsHost() { isHost = true; },
    fertig: () => finishBooth(),
    abgegeben: () => boothAbgegeben,
    gemerkt: () => meineAbgaben.filter(m => m.t === 'tracks').length,
    gesammelt: r => collected.has(r),
    sammle: (r, its) => collected.set(r, its),
    nachricht: (m, c) => handleMsg(m, c),
    zeile: () => curLine,
    mixDa: () => { finalTracksData = [{ role: 0, items: [] }]; },
  };`;
const sichtbar = (w, id) => { const e = w.document.getElementById(id); return !!e && !e.hidden && !e.closest('[hidden]'); };
const aktiv = (w, id) => w.document.getElementById(id).classList.contains('active');

test('patch 84 guest: back from the waiting room into the booth takes the submission back, and submitting again works', async t => {
  const w = app(t, K84);
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0 }, { id: 'kumpel', name: 'Kumpel', role: 1 }];
        myLines = scene.lines.map((l, idx) => Object.assign({}, l, { idx })).filter(l => l.idx < 2);
        takes[0] = ab(10); takes[1] = ab(11);`);
  w.K.fertig();
  await delay(60);
  assert.ok(aktiv(w, 'scr-wait'), 'after submitting he is in the waiting room');
  assert.equal(h.sent.filter(m => m.t === 'tracks').length, 1);
  assert.ok(sichtbar(w, 's84-zurueck'), 'the back button is there');
  assert.ok(sichtbar(w, 's84-zip'), 'the ZIP button is there');
  w.document.getElementById('s84-zurueck').click();
  assert.ok(aktiv(w, 'scr-booth'), 'back in the booth');
  const zur = h.sent.find(m => m.t === 'kabineZurueck');
  assert.ok(zur, 'the host is told');
  assert.deepEqual(Array.from(zur.rollen), [0]);
  assert.equal(w.K.abgegeben(), false);
  assert.equal(w.K.gemerkt(), 0, 'a reconnect cannot resend the old submission');
  assert.equal(w.ev('wert(takes[0])'), 10, 'takes are still there');
  assert.equal(w.ev('wert(takes[1])'), 11);
  assert.equal(w.K.zeile(), 1, 'all done → on the last line');
  // nochmal abgeben ueber den normalen Weg
  w.K.fertig();
  await delay(60);
  assert.ok(aktiv(w, 'scr-wait'));
  assert.equal(h.sent.filter(m => m.t === 'tracks').length, 2, 'second submission goes out');
});

test('patch 84 the booth opens on the first line without a take; no back button once the mix is there or in duel/team', async t => {
  const w = app(t, K84);
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0, extraRoles: [1] }];
        takes[0] = ab(10); takes[1] = 'SKIP'; takes[3] = ab(13);`);
  w.K.fertig();
  await delay(60);
  w.document.getElementById('s84-zurueck').click();
  assert.equal(w.K.zeile(), 2, 'first line without a take');
  w.K.fertig();
  await delay(60);
  w.ev(`mixItems = [{ role: 0 }]`);
  w.ev(`s84WarteKnoepfe()`);
  // seit Patch 85 bleibt der Knopf, fuehrt aber ins Nachbessern statt die Abgabe zurueckzunehmen
  assert.equal(sichtbar(w, 's84-zurueck'), true, 'mix arrived → button stays and leads into touch-up mode (patch 85)');
  assert.equal(w.ev(`s84ZurueckInKabine()`), false, 'not the patch-84 way: the submission is not taken back');
  assert.ok(aktiv(w, 'scr-wait'));
  w.ev(`mixItems = []; match.mode = 'duell'; s84WarteKnoepfe()`);
  assert.equal(sichtbar(w, 's84-zurueck'), false, 'not in a duel');
});

test('patch 84 host: a guest takes his submission back — only his own roles, only before the mix', t => {
  const w = app(t, K84);
  w.K.alsHost();
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0 }, { id: 'kumpel', name: 'Kumpel', role: 1 }, { id: 'fremd', name: 'X', role: 2 }]`);
  const g = w.leitung('kumpel'), f = w.leitung('fremd');
  w.K.sammle(1, [{ idx: 2 }]);
  w.K.nachricht({ t: 'kabineZurueck', rollen: [1] }, f);
  assert.ok(w.K.gesammelt(1), 'somebody else cannot take it back');
  w.K.nachricht({ t: 'kabineZurueck', rollen: [1] }, g);
  assert.equal(w.K.gesammelt(1), false, 'his own submission no longer counts');
  w.K.sammle(1, [{ idx: 2 }]);
  w.K.mixDa();
  w.K.nachricht({ t: 'kabineZurueck', rollen: [1] }, g);
  assert.ok(w.K.gesammelt(1), 'after the mix nothing changes');
});

test('patch 84 host himself goes back: his roles leave the collection, the premiere waits for him', async t => {
  const w = app(t, K84);
  w.K.alsHost();
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0 }, { id: 'kumpel', name: 'Kumpel', role: 1 }];
        myLines = scene.lines.map((l, idx) => Object.assign({}, l, { idx })).filter(l => l.idx < 2);
        takes[0] = ab(10); takes[1] = ab(11);`);
  w.K.fertig();
  await delay(60);
  assert.ok(w.K.gesammelt(0));
  w.document.getElementById('s84-zurueck').click();
  assert.equal(w.K.gesammelt(0), false);
  assert.ok(aktiv(w, 'scr-booth'));
});

test('patch 84 “Save as ZIP” in the waiting room reports right there', async t => {
  const w = app(t, K84);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.ev(`window.gespeichert = null; saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };
        takes[0] = ab(10); takes[1] = ab(11);`);
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.K.fertig();
  await delay(60);
  assert.ok(aktiv(w, 'scr-wait'));
  w.document.getElementById('s84-zip').click();
  for (let i = 0; i < 100 && !w.gespeichert; i++) await delay(15);
  assert.ok(w.gespeichert, 'a ZIP was saved');
  assert.match(w.document.getElementById('s84-zip-status').textContent, /2 takes|2 Takes/);
});

test('patch 84 the host’s card says “Re-recording” while a player is back in the booth, and “Done” again after he submits', async t => {
  const w = app(t, K84);
  w.K.alsHost();
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0, done: 2, total: 2, ready: true, micState: 'ready', videoReady: true }, { id: 'kumpel', name: 'Kumpel', role: 1, done: 4, total: 4, ready: true, micState: 'ready', videoReady: true }]`);
  const g = w.leitung('kumpel');
  w.K.sammle(1, [{ idx: 2 }]);
  w.ev(`show('scr-wait')`);
  const label = () => w.ev(`playerReadiness(players[1])`);
  assert.match(label(), /Done recording|Fertig eingesprochen/);
  w.K.nachricht({ t: 'kabineZurueck', rollen: [1] }, g);
  assert.equal(w.ev(`players[1].nochmal`), true);
  assert.match(label(), /Back in the booth|Nimmt nochmal auf/);
  w.ev(`collectTracks(1, [{ idx: 2 }], [], 'kumpel')`);
  assert.equal(w.ev(`players[1].nochmal`), false, 'submitted again → done');
  assert.match(label(), /Done recording|Fertig eingesprochen/);
  assert.ok(w.K.gesammelt(1));
});

test('patch 84 a booth role picture that fails to load is hidden, not replaced — the next round can still open the booth', t => {
  const w = app(t);
  const img = w.document.getElementById('booth-avatar');
  img.style.display = '';
  img.dispatchEvent(new w.Event('error'));
  const nachher = w.document.getElementById('booth-avatar');
  assert.ok(nachher, 'the element with the id is still there');
  assert.equal(nachher.style.display, 'none');
  // ein Bild ohne id wird weiter zum Kuerzel
  const ohne = w.document.createElement('img');
  ohne.alt = 'Tanjiro';
  w.document.body.appendChild(ohne);
  ohne.dispatchEvent(new w.Event('error'));
  assert.ok(w.document.querySelector('.img-mono'), 'images without id still get a monogram');
});


// ── Fork-Patch 85: jederzeit nachbessern und sichern, auch nach dem Mix; Original lauter ──
// Der Fall vom 30.11.2026: „im Premiere-Bildschirm den Zwischenstand als ZIP speichern und
// zurueck zu den Aufnahmen kommen. Man soll jederzeit alles bearbeiten und speichern koennen.“
const K85 = K84 + `
  window.pub = 0;
  publishMix = () => { window.pub++; };
  window.K85 = {
    mixAmGast() { mixItems = [{ role: 0 }]; show('scr-playback'); renderRedoPanel('redo-panel-prem'); },
    spur: (rolle, idx) => { const t = (finalTracksData || []).find(x => x.role === rolle); const it = t && t.items.find(i => i.idx === idx); return it ? wert(it.buf) : null; },
  };`;

test('patch 85 guest: from the premiere back into the booth with all lines, “Done” sends only the changed lines and returns', async t => {
  const w = app(t, K85);
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = ab(10 + i);`);
  w.K.fertig();
  await delay(60);
  const abgaben = h.sent.filter(m => m.t === 'tracks').length;
  w.K85.mixAmGast();
  assert.ok(aktiv(w, 'scr-playback'));
  assert.ok(sichtbar(w, 's85-zurueck'), 'back button on the premiere screen');
  assert.ok(sichtbar(w, 's85-zip'), 'ZIP button on the premiere screen');
  w.document.getElementById('s85-zurueck').click();
  assert.ok(aktiv(w, 'scr-booth'), 'in the booth');
  assert.equal(w.K.zeile(), 0, 'starts on the first line, all lines reachable');
  assert.ok(w.ev('!!s85Nach'));
  w.ev(`takes[1] = ab(21); takes[4] = ab(24); renderLine()`);
  const knopf = w.document.getElementById('fork-btn-abgeben');
  assert.ok(knopf && knopf.style.display !== 'none', 'done button is shown');
  assert.match(knopf.textContent, /back to the premiere|zurück zur Premiere/);
  knopf.click();
  await delay(30);
  assert.ok(aktiv(w, 'scr-playback'), 'back on the premiere screen');
  const ups = h.sent.filter(m => m.t === 'trackUpdate');
  assert.equal(ups.length, 2, 'exactly the two changed lines');
  assert.deepEqual(Array.from(ups.map(m => m.lineIdx)), [1, 4]);
  assert.equal(ups[0].s85Weiter, true, 'first one: host should wait');
  assert.ok(!ups[1].s85Weiter, 'last one: host remixes');
  assert.equal(w.ev('wert(' + 'takes[4])'), 24);
  assert.equal(h.sent.filter(m => m.t === 'tracks').length, abgaben, 'no new submission');
  assert.equal(w.K.abgegeben(), true, 'still counted as submitted');
  assert.match(w.document.getElementById('play-status').textContent, /2 line|2 Line/);
});

test('patch 85 nothing changed → nothing is sent; finishing the booth the normal way also returns', async t => {
  const w = app(t, K85);
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = ab(10 + i);`);
  w.K.fertig();
  await delay(60);
  const abgaben = h.sent.filter(m => m.t === 'tracks').length;
  w.K85.mixAmGast();
  w.document.getElementById('s85-zurueck').click();
  w.K.fertig();   // z. B. über „Passt, weiter“ hinter der letzten Zeile
  await delay(30);
  assert.ok(aktiv(w, 'scr-playback'));
  assert.equal(h.sent.filter(m => m.t === 'trackUpdate').length, 0);
  assert.equal(h.sent.filter(m => m.t === 'tracks').length, abgaben, 'no new submission');
  assert.match(w.document.getElementById('play-status').textContent, /Nothing changed|Nichts geändert/);
});

test('patch 85 host: several changed lines are worked in one after another and remixed ONCE', async t => {
  const w = app(t, K85);
  w.K.alsHost();
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = ab(10 + i);
        boothAbgegeben = true;
        finalTracksData = [{ role: 0, items: [{ idx: 0, buf: ab(10) }, { idx: 1, buf: ab(11) }] }, { role: 1, items: [{ idx: 3, buf: ab(13) }] }];
        show('scr-playback');`);
  assert.equal(w.ev(`s85InKabine('scr-playback')`), true);
  w.ev(`takes[0] = ab(30); takes[3] = ab(33); takes[5] = ab(35); s85Fertig()`);
  await delay(80);
  assert.equal(w.pub, 1, 'one remix for three lines');
  assert.equal(w.K85.spur(0, 0), 30);
  assert.equal(w.K85.spur(0, 1), 11, 'untouched line stays');
  assert.equal(w.K85.spur(1, 3), 33);
  assert.equal(w.K85.spur(1, 5), 35, 'line that had no track yet is added');
});

test('patch 85 host receiving a guest’s batch: waits for the last message, then remixes once', async t => {
  const w = app(t, K85);
  w.K.alsHost();
  w.ev(`players = [{ id: myId, name: 'Jonas', role: 0 }, { id: 'kumpel', name: 'Kumpel', role: 1 }];
        finalTracksData = [{ role: 1, items: [{ idx: 2, buf: ab(12) }] }];`);
  const g = w.leitung('kumpel');
  w.K.nachricht({ t: 'trackUpdate', role: 1, lineIdx: 2, startAt: 6, buf: w.ab(42), trackMeta: {}, s85Weiter: true, name: 'Kumpel' }, g);
  w.K.nachricht({ t: 'trackUpdate', role: 1, lineIdx: 4, startAt: 12, buf: w.ab(44), trackMeta: {}, name: 'Kumpel' }, g);
  await delay(80);
  assert.equal(w.pub, 1);
  assert.equal(w.K85.spur(1, 2), 42);
  assert.equal(w.K85.spur(1, 4), 44);
  // eine einzelne alte Nachbesserung (ohne Patch 85) mischt wie bisher sofort
  w.K.nachricht({ t: 'trackUpdate', role: 1, lineIdx: 2, startAt: 6, buf: w.ab(52), trackMeta: {}, name: 'Kumpel' }, g);
  await delay(40);
  assert.equal(w.pub, 2);
});

test('patch 85 no way back while the premiere is playing or in a duel; ZIP saves from the premiere screen', async t => {
  const w = app(t, K85);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  const h = w.leitung('host');
  w.K.alsGast(h);
  w.ev(`window.gespeichert = null; saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };
        takes[0] = ab(10); takes[1] = ab(11);`);
  w.K.fertig();
  await delay(60);
  w.K85.mixAmGast();
  w.ev(`premiereSperrtNachbessern = () => true; s85PremKnoepfe()`);
  assert.equal(sichtbar(w, 's85-zurueck'), false, 'not while it plays');
  assert.equal(w.ev(`s85InKabine('scr-playback')`), false);
  assert.ok(aktiv(w, 'scr-playback'));
  w.ev(`premiereSperrtNachbessern = () => false; match.mode = 'duell'; s85PremKnoepfe()`);
  assert.equal(sichtbar(w, 's85-zurueck'), false, 'not in a duel');
  assert.ok(sichtbar(w, 's85-zip'));
  w.document.getElementById('s85-zip').click();
  for (let i = 0; i < 100 && !w.gespeichert; i++) await delay(15);
  assert.ok(w.gespeichert, 'a ZIP was saved');
  assert.match(w.document.getElementById('s85-zip-status').textContent, /2 takes|2 Takes/);
});

test('patch 85 original volume slider in the booth: 0 to +12 dB, remembered, only boosts when turned up', t => {
  const w = app(t, `window.ev = c => eval(c);`);
  const r = w.document.getElementById('s85-orig-db');
  assert.ok(r, 'slider is there');
  assert.equal(r.parentNode, w.document.getElementById('booth-vol').parentNode, 'next to the video volume');
  const ctx = { destination: { ziel: true }, createGain() { return { gain: { value: 1 }, connect() {} }; },
                createDynamicsCompressor() { return { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, connect() {} }; } };
  w.ctxTest = ctx;
  assert.equal(w.ev('s85OrigZiel(ctxTest)'), ctx.destination, 'at 0 dB straight to the speakers');
  r.value = '6';
  r.dispatchEvent(new w.Event('input'));
  assert.equal(w.localStorage.getItem('ss_orig_db'), '6');
  assert.ok(Math.abs(w.ev('s85OrigFaktor()') - 1.995) < 0.01);
  const z = w.ev('s85OrigZiel(ctxTest)');
  assert.notEqual(z, ctx.destination, 'turned up → gain + limiter');
  assert.ok(Math.abs(z.gain.value - 1.995) < 0.01);
  assert.match(w.document.getElementById('s85-orig-wert').textContent, /\+6 dB/);
});

function s86Fuellen(w) {
  w.ev(`
    scene = { id: 'xmas', lines: [{ t: 1, end: 2, text: 'Hallo' }, { t: 3, end: 4, text: 'Tschuess' }] };
    myName = 'Ich';
    window.mk = (n, f, kopf) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * f + 1) & 255; if (kopf) u.set(new TextEncoder().encode(kopf)); return u.buffer; };
    window.A = mk(1000, 3, 'OggS');
    pushLocalOuttake({ lineIdx: 0, text: 'Hallo', t: 1, end: 2, buf: A.slice(0), name: 'Ich', uid: 'a1' });
    pushLocalOuttake({ lineIdx: 0, text: 'Hallo', t: 1, end: 2, buf: A.slice(0), name: 'Ich', uid: 'a2' });
    pushLocalOuttake({ lineIdx: 0, text: 'Hallo', t: 1, end: 2, buf: new Uint8Array(A.slice(0)), name: 'Ich', uid: 'a3' });
    pushLocalOuttake({ lineIdx: 0, text: 'Hallo', t: 1, end: 2, buf: mk(1000, 5), name: 'Ich', uid: 'a4' });
    pushLocalOuttake({ lineIdx: 1, text: 'Tschuess', t: 3, end: 4, buf: mk(1200, 7), name: 'Nick', uid: 'b1' });
  `);
}

test('patch 86 outtakes: the same recording counts once, other attempts stay, own current take is hidden', t => {
  const w = app(t, `window.ev = c => eval(c);`);
  s86Fuellen(w);
  assert.equal(w.ev('outtakes.length'), 3, 'three copies of one attempt (also as a view) = one outtake');
  assert.equal(w.ev('dedupeOuttakes(outtakes.concat(outtakes.map(o => Object.assign({}, o, { uid: "neu" + o.uid, buf: o.buf.slice(0) })))).length'), 3,
    'copies with a new uid (pool echo, restore) do not come back');
  assert.deepEqual(JSON.parse(w.ev('JSON.stringify(s86Liste().map(e => [e.o.lineIdx, e.o.name, e.nr]))')), [[0, 'Ich', 1], [0, 'Ich', 2], [1, 'Nick', 1]]);
  w.ev(`takes[0] = A.slice(0)`);
  assert.equal(w.ev('s86Liste().length'), 2, 'the attempt that is my current take is not an outtake');
  w.ev(`takes[1] = outtakes.find(o => o.name === 'Nick').buf.slice(0)`);
  assert.equal(w.ev('s86Liste().length'), 2, 'only my own takes hide outtakes');
  assert.equal(w.ev('s86Endung(new Uint8Array(A))'), 'ogg');
  assert.equal(w.ev('s86Endung(new Uint8Array([0x1a,0x45,0xdf,0xa3,0,0,0,0]))'), 'webm');
  assert.equal(w.ev('s86Endung(new Uint8Array([0,0,0,0x20,0x66,0x74,0x79,0x70]))'), 'm4a');
  assert.equal(w.ev('s86ReelAusUids(["b1"]).reel.length'), 1, 'host can play a selection for everyone');
  assert.equal(w.ev('s86ReelAusUids(["gibtsnicht"], [s86Liste()[0].key]).reel[0].uid'), 'a4', 'matched by content, not only by uid');
  assert.equal(w.ev('s86ReelAusUids([])'), undefined);
});

test('patch 86 outtakes: no hidden background cut after the premiere, watching does not record', async t => {
  const w = app(t, `window.ev = c => eval(c);`);
  s86Fuellen(w);
  w.ev(`window.reelAufrufe = []; playOuttakesReel = async o => { reelAufrufe.push(o || null); }; premWatched = true; outtakesCache = null; scheduleOuttakesPrecache();`);
  await delay(500);
  assert.equal(w.ev('reelAufrufe.length'), 0, 'nothing is cut in the background');
  assert.match(w.ev('playOuttakesReel.toString()'), /reelAufrufe/);
  const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
  assert.match(src, /const auchCachen = quiet \|\| saveFile;/, 'watching alone never starts the recorder');
});

test('patch 86 outtakes picker: all attempts grouped by line, pick some, save them as a ZIP', async t => {
  const w = app(t, `window.ev = c => eval(c);`);
  s86Fuellen(w);
  w.ev(`window.gespeichert = null; saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; }; updateOuttakesBtn();`);
  assert.match(w.document.getElementById('btn-outtakes').textContent, /\(3\)/, 'count without duplicates');
  w.document.getElementById('btn-outtakes-dl').click();
  const ov = w.document.getElementById('s86-ov');
  assert.ok(ov && !ov.hidden, 'the picker opens');
  assert.equal(ov.querySelectorAll('.s86-gruppe').length, 2, 'one group per line');
  const boxen = [...ov.querySelectorAll('input[data-k]')];
  assert.equal(boxen.length, 3);
  assert.ok(boxen.every(b => b.checked), 'everything is ticked at first');
  assert.match(w.document.getElementById('s86-zahl').textContent, /^3 /);
  boxen[1].checked = false;
  boxen[1].dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.match(w.document.getElementById('s86-zahl').textContent, /^2 /);
  // Person ausblenden: Nick weg → nur noch 1 ausgewählt sichtbar
  ov.querySelector('[data-s86="person"][data-n="Nick"]').click();
  assert.equal(ov.querySelectorAll('input[data-k]').length, 2);
  assert.match(w.document.getElementById('s86-zahl').textContent, /^1 /);
  ov.querySelector('[data-s86="person"][data-n="Nick"]').click();
  ov.querySelector('[data-s86="zip"]').click();
  for (let i = 0; i < 100 && !w.gespeichert; i++) await delay(15);
  assert.ok(w.gespeichert, 'a ZIP was saved');
  assert.match(w.gespeichert.n, /^xmas_outtakes_auswahl_2\.zip$/);
  const text = Buffer.from(await w.gespeichert.b.arrayBuffer()).toString('latin1');
  assert.match(text, /(Zeile|Line) 001 - Ich - (Versuch|attempt) 1\.ogg/);
  assert.match(text, /(Zeile|Line) 002 - Nick - (Versuch|attempt) 1\.webm/);
  assert.doesNotMatch(text, /(Versuch|attempt) 2\./, 'the unticked attempt is not in the ZIP');
  assert.match(text, /(Liste|List)\.txt/);
  // Nach Person sortieren
  const sel = w.document.getElementById('s86-sort');
  sel.value = 'person'; sel.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.deepEqual([...ov.querySelectorAll('.s86-gruppe')].map(g => g.textContent), ['Ich', 'Nick']);
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(ov.hidden, 'Escape closes');
});

// ── Fork-Patch 88: ZIP-Sicherungen direkt in einen Ordner, ein Unterordner pro Szene ──
function fakeOrdner(name, recht) {
  const dir = {
    kind: 'directory', name, kinder: new Map(), recht: recht || 'granted',
    async *entries() { for (const [n, h] of [...dir.kinder]) yield [n, h]; },
    async getDirectoryHandle(n, o) {
      let h = dir.kinder.get(n);
      if (!h) { if (!o || !o.create) throw new Error('NotFoundError'); h = fakeOrdner(n); dir.kinder.set(n, h); }
      if (h.kind !== 'directory') throw new Error('TypeMismatchError');
      return h;
    },
    async getFileHandle(n, o) {
      let h = dir.kinder.get(n);
      if (!h) { if (!o || !o.create) throw new Error('NotFoundError'); h = fakeDatei(n, dir); dir.kinder.set(n, h); }
      if (h.kind !== 'file') throw new Error('TypeMismatchError');
      return h;
    },
    async queryPermission() { return dir.recht; },
    async requestPermission() { return dir.recht; },
  };
  return dir;
}
function fakeDatei(name, eltern) {
  const f = { kind: 'file', name, eltern, daten: null,
    async createWritable() { const teile = []; return { write: async x => { teile.push(x); }, close: async () => { f.daten = teile; }, abort: async () => {} }; },
    async move(ziel) { f.eltern.kinder.delete(f.name); ziel.kinder.set(f.name, f); f.eltern = ziel; } };
  return f;
}
const S88_SETUP = ZIP_SZENE + `
  window.gespeichert = null;
  saveBlob = async (b, n) => { window.gespeichert = { b, n }; return 'download'; };
  window.ordnerSetzen = (h, recht) => { window.showDirectoryPicker = async () => h; s88.handle = h; s88.recht = recht; s88.geladen = Promise.resolve(); };`;

test('patch 88 a ZIP backup goes straight into <folder>/<scene>/ and the previous one moves to “ältere Stände”', async t => {
  const w = app(t, S88_SETUP);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  const root = fakeOrdner('Sicherungen');
  const szene = await root.getDirectoryHandle('Zip Szene', { create: true });
  const alt = await szene.getFileHandle('2026-11-29 18-38 - Tanjiro komplett.zip', { create: true });
  alt.daten = ['alt'];
  await szene.getFileHandle('notizen.txt', { create: true });
  await szene.getFileHandle('Synchro Sicherung - Zip Szene - von Hand.zip', { create: true });
  w.ordnerSetzen(root, 'granted');
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = i === 5 ? 'SKIP' : ab(10 + i);`);
  await w.ev(`zipSichern()`);
  assert.equal(w.gespeichert, null, 'nothing goes to the downloads');
  const neu = [...szene.kinder.keys()].find(n => / - alles komplett\.zip$/.test(n));
  assert.match(neu || '', /^\d{4}-\d{2}-\d{2} \d{2}-\d{2} - alles komplett\.zip$/, 'date first, then what is in it');
  const daten = szene.kinder.get(neu).daten;
  assert.ok(daten && daten.length && daten[0].size > 100, 'the ZIP itself was written');
  assert.ok(szene.kinder.get('ältere Stände').kinder.has('2026-11-29 18-38 - Tanjiro komplett.zip'), 'the previous backup moved to “ältere Stände”');
  assert.ok(szene.kinder.has('notizen.txt') && szene.kinder.has('Synchro Sicherung - Zip Szene - von Hand.zip'), 'other files are left alone');
  assert.match(w.statusText(), /Sicherungen › Zip Szene/);
  assert.match(w.statusText(), /(1 older backup|1 ältere Sicherung)/);
  await w.ev(`zipSichern()`);
  assert.ok([...szene.kinder.get('ältere Stände').kinder.keys()].some(n => n === neu), 'the first one moved down');
  assert.ok(szene.kinder.has(neu), 'the new one got the free name again');
});

test('patch 88 without permission, without a folder or without folder support the backup is downloaded as before', async t => {
  const w = app(t, S88_SETUP);
  fakeIdb(w);
  w.TextDecoder = TextDecoder;
  w.ev(`for (let i = 0; i < 6; i++) takes[i] = ab(10 + i);`);
  const root = fakeOrdner('Sicherungen', 'denied');
  w.ordnerSetzen(root, 'prompt');
  await w.ev(`zipSichern()`);
  assert.match(w.gespeichert && w.gespeichert.n, /^Synchro Sicherung - Zip Szene - /, 'permission refused → download');
  assert.equal(root.kinder.size, 0, 'nothing written into the folder');
  assert.match(w.statusText(), /(downloads|Downloads)/);
  w.gespeichert = null;
  w.ev(`s88.handle = null; s88.recht = 'none';`);
  await w.ev(`zipSichern()`);
  assert.ok(w.gespeichert, 'no folder chosen → download');
  w.gespeichert = null;
  delete w.showDirectoryPicker;
  await w.ev(`zipSichern()`);
  assert.ok(w.gespeichert, 'browser without folder support → download');
});

test('patch 88 the repo folder is refused as ZIP folder, any other folder is kept', async t => {
  const w = app(t, S88_SETUP);
  fakeIdb(w);
  const repo = fakeOrdner('synchronstudio');
  await repo.getFileHandle('client.js', { create: true });
  w.showDirectoryPicker = async () => repo;
  await w.ev(`s88Waehlen()`);
  assert.equal(w.ev(`s88.handle`), null, 'repo folder refused');
  const gut = fakeOrdner('Sicherungen');
  w.showDirectoryPicker = async () => gut;
  await w.ev(`s88Waehlen()`);
  assert.equal(w.ev(`s88.handle && s88.handle.name`), 'Sicherungen');
  assert.equal(w.ev(`zipSicherungsName('Part 1 Demon Slayer', new Map([['Akaza', { gesamt: 2, drin: 2 }], ['Tanjiro', { gesamt: 30, drin: 12 }]]), new Date(2026, 10, 29, 18, 30))`),
    'Synchro Sicherung - Part 1 Demon Slayer - Akaza komplett, Tanjiro 12 von 30 - 2026-11-29 18-30.zip', 'download name unchanged');
});

// ── Fork-Patch 89: Link → direkt in die Lobby, Name & Bild im Raum, Spielzeit ──
const S89_LINK = 'https://synchron-studio.github.io/synchronstudio/?raum=12345';
const S89_STUBS = `window.ev = c => eval(c);
  window.beitritte = []; window.gesendet = [];
  withPeerLib = run => { window.beitritte.push({ name: myName, code: $("in-code").value }); };
  sendHost = m => { window.gesendet.push(m); };
  window.aktiv = () => document.querySelector(".screen.active")?.id;`;
const s89Warten = () => new Promise(r => setTimeout(r, 5));

test('patch 89 an invite link joins right away with the saved name, no mic, picture or start screen in between', async t => {
  const w = app(t, `localStorage.setItem("ss_name", "Jonas"); ${S89_STUBS}`, S89_LINK);
  await s89Warten();
  assert.deepEqual(JSON.parse(JSON.stringify(w.beitritte)), [{ name: 'Jonas', code: '12345' }], 'joined exactly once, with the saved name');
  assert.equal(w.ev('s89.autoName'), false);
  assert.ok(w.ev('myAvatar && myAvatar.value'), 'a picture is set, the picker was skipped');
  assert.notEqual(w.aktiv(), 'scr-mic', 'the mic screen is skipped');
});

test('patch 89 without a saved name the link uses a placeholder name, and the lobby says how to change it and the mic', async t => {
  const w = app(t, S89_STUBS, S89_LINK);
  await s89Warten();
  assert.equal(w.beitritte.length, 1);
  assert.match(w.beitritte[0].name, /^(Guest|Gast) \d{4}$/);
  assert.equal(w.ev('s89.autoName'), true);
  assert.ok(JSON.parse(w.localStorage.getItem('ss_avatar')).value, 'the random picture is kept for next time');
  w.ev(`raumCode = "12345"; hostConn = { open: true }; show("scr-lobby"); renderPlayers();`);
  const h = w.document.getElementById('s89-hinweis');
  assert.ok(h && !h.hidden, 'hint below the player list');
  assert.ok(h.querySelector('[data-s89="profil"]'), 'button to name & picture');
  assert.ok(h.querySelector('[data-s89="mikro"]'), 'button to set up the mic');
  h.querySelector('[data-s89="profil"]').click();
  assert.equal(w.document.getElementById('profile-overlay').style.display, 'flex', 'opens the profile');
  w.document.getElementById('s89-name').value = 'Jonas';
  w.document.getElementById('s89-name-ok').click();
  assert.equal(w.localStorage.getItem('ss_name'), 'Jonas');
  const hello = w.gesendet.find(m => m.t === 'hello');
  assert.ok(hello && hello.name === 'Jonas', 'the guest sends a new hello, the host takes it over');
  w.ev('renderPlayers()');
  assert.equal(h.querySelector('[data-s89="profil"]'), null, 'name hint gone once a name was chosen');
  assert.ok(h.querySelector('[data-s89="mikro"]'), 'mic hint stays while the mic is off');
});

test('patch 89 without an invite link nothing joins by itself', async t => {
  const w = app(t, `localStorage.setItem("ss_name", "Jonas"); ${S89_STUBS}`);
  await s89Warten();
  assert.equal(w.beitritte.length, 0);
  assert.equal(w.aktiv(), 'scr-mic');
});

test('patch 89 the host renames himself in the profile and everybody gets the new name', async t => {
  const w = app(t, S89_STUBS);
  w.ev(`isHost = true; myId = "host1"; myKey = "k1"; logicalHostKey = "k1"; myName = "Alt"; raumCode = "12345";
    players = [{ id: "host1", key: "k1", name: "Alt (Host)", avatar: null, role: null, ready: false, done: 0, total: 0 }];
    window.gesendetAlle = 0; broadcastState = () => { window.gesendetAlle++; }; show("scr-lobby"); openProfile();`);
  w.document.getElementById('s89-name').value = '  Jonas  ';
  w.document.getElementById('s89-name-ok').click();
  assert.equal(w.ev('stripHostTag(players[0].name)'), 'Jonas');
  assert.ok(w.gesendetAlle > 0, 'state broadcast to the guests');
  assert.equal(w.ev('myName'), 'Jonas');
});

test('patch 89 changing the picture from the lobby comes back to the lobby, not to the start screen', async t => {
  const w = app(t, S89_STUBS);
  w.ev(`myName = "Jonas"; raumCode = "12345"; hostConn = { open: true }; show("scr-lobby"); openProfile();`);
  w.document.getElementById('s89-bild').click();
  assert.equal(w.aktiv(), 'scr-avatar');
  assert.equal(w.document.getElementById('profile-overlay').style.display, 'none');
  w.document.getElementById('btn-avatar-done').click();
  assert.equal(w.aktiv(), 'scr-lobby', 'back in the room');
  assert.ok(w.gesendet.some(m => m.t === 'hello'), 'new picture sent to the host');
  // mitten in der Runde nicht: das wuerde einen aus der Kabine holen
  w.ev(`show("scr-booth"); openProfile();`);
  w.document.getElementById('s89-bild').click();
  assert.equal(w.aktiv(), 'scr-booth');
  assert.match(w.document.getElementById('s89-edit-info').textContent, /lobby|Lobby/);
  // ohne Raum wie bisher: „Weiter" fuehrt zur Startseite
  w.ev(`s89.zurueck = null; raumCode = null; hostConn = null; show("scr-avatar");`);
  w.document.getElementById('btn-avatar-done').click();
  assert.equal(w.aktiv(), 'scr-start');
});

test('patch 89 playtime only counts in a room, pauses when nobody is there, and is capped per tick', async t => {
  const w = app(t, S89_STUBS);
  const tick = (ms, zusatz = '') => w.ev(`${zusatz} s89.letzterTick = Date.now() - ${ms}; s89Tick(); achData.stats.spielSek`);
  w.ev('achData.stats.spielSek = 0; achData.stats.spielSeit = null;');
  assert.equal(tick(30000), 0, 'start screen does not count');
  w.ev(`raumCode = "12345"; hostConn = { open: true }; show("scr-lobby"); s89.aktiv = Date.now();`);
  assert.ok(Math.abs(tick(30000) - 30) < 1, '30 s in the lobby count');
  assert.ok(w.ev('achData.stats.spielSeit'), 'start of the measurement is noted');
  assert.ok(Math.abs(tick(10 * 60000) - 90) < 1, 'a long gap (sleeping PC) counts at most 60 s');
  Object.defineProperty(w.document, 'visibilityState', { value: 'hidden', configurable: true });
  assert.ok(Math.abs(tick(30000, 's89.aktiv = Date.now() - 6 * 60000;') - 90) < 1, 'tab in the background and nobody there → paused');
  Object.defineProperty(w.document, 'visibilityState', { value: 'visible', configurable: true });
  assert.ok(Math.abs(tick(30000) - 120) < 1, 'tab visible again (within 30 min) → counts');
  assert.ok(Math.abs(JSON.parse(w.localStorage.getItem('ss_achievements')).stats.spielSek - 120) < 1, 'saved');
  w.ev('hostConn = null;');
  assert.ok(Math.abs(tick(30000) - 120) < 1, 'connection gone → not counted');
});

test('patch 89 earlier playtime is estimated once from the saved takes and shown in the profile', async t => {
  const w = app(t, S89_STUBS);
  const t0 = Date.now() - 3 * 24 * 3600 * 1000, min = 60000;
  const store = new Map([
    ['a|0', { raum: 'szene', idx: 0, wert: 'x', zeit: t0 }],
    ['a|1', { raum: 'szene', idx: 1, wert: 'x', zeit: t0 + 5 * min }],
    ['a|2', { raum: 'szene', idx: 2, wert: 'SKIP', zeit: t0 + 15 * min }],
    ['b|0', { raum: 'localpack:x', idx: 0, wert: 'x', zeit: t0 + 120 * min }],
    ['b|1', { raum: 'localpack:x', idx: 1, wert: 'x', zeit: t0 + 130 * min }],
    ['m|0', { raum: 'szene~mit', idx: 0, wert: 'x', zeit: t0 + 60 * min }],
    ['z', { raum: 'szene', zeit: t0 + 61 * min, benutzt: true }],
    ['p', { raum: '__probe__', idx: 0, wert: 'SKIP', zeit: t0 + 62 * min }],
  ]);
  fakeIdb(w, new Map([['ss-takes', new Map([['takes', store]])]]));
  w.ev('achData.stats.spielSek = 3 * 3600; achData.stats.spielSeit = null; achData.stats.vorherSek = null;');
  assert.equal(await w.ev('s89VorherSchaetzen()'), true);
  assert.equal(w.ev('achData.stats.vorherSek'), (15 + 2 + 10 + 2) * 60, 'two sessions: 15 + 10 min, plus 2 min each; teammates, markers and probes ignored');
  assert.ok(w.ev('achData.stats.vorherVon'));
  assert.equal(await w.ev('s89VorherSchaetzen()'), false, 'only once');
  w.ev('openProfile()');
  const kachel = w.document.querySelector('.prof-tile.s89-zeit');
  assert.ok(kachel, 'playtime tile');
  assert.match(kachel.textContent, /3[.,]5 h/, 'total in hours');
  assert.match(kachel.textContent, /(at least|mind\.) 29 min/);
  assert.equal(w.ev('s89Zeit(59 * 60)'), '59 min');
  assert.equal(w.ev('s89Zeit(12 * 3600 + 1800)'), '13 h');
});
