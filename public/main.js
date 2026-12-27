const canvas = document.querySelector('canvas')
const menu = document.querySelector('main')
const button = menu.querySelector('button')
const loading = document.querySelector('#loading')
const track = loading.querySelector('.track')
const touchMode = navigator.maxTouchPoints > 0 && matchMedia('(any-pointer: coarse)').matches
const resolution = touchMode ? [360, 480, 600, 720, 864, 1080, 1296, 1440, 1800, 2160] : [720, 864, 1080, 1296, 1440, 1800, 2160]
const baseline = resolution.indexOf(touchMode ? 480 : 1080)
const targetMs = 30
const fixed = Number(new URLSearchParams(location.search).get('height'))
const manual = Number.isInteger(fixed) && fixed >= 240 && fixed <= 2160
const sensitivity = 0.003
const edgeSpeed = 2.4 // radians per second at the viewport boundary
let world
let tier = baseline
let samples = 0
let late = 0
let spare = 0
let total = 0
let elapsed = 0
let pressure = 0
let settle = 12

const MiB=1048576, diagKey='ravine-diagnostics-v2', prefsKey='ravine-settings-v2'
function load(key){try{return JSON.parse(localStorage.getItem(key))}catch{return null}}
function save(key,v){try{localStorage.setItem(key,JSON.stringify(v));return true}catch{return false}}
const previousRun=load(diagKey)
let settings={mode:'safe',water:false,vegetation:false,height:240,fps:20,...load(prefsKey)}
if(previousRun?.active){settings.mode='safe';settings.vegetation=false;settings.water=false;settings.height=240;settings.fps=20}
let wasmMemory=null,stopped=false,running=false,stage='Settings',lastUpdate=0,gpuBytes=0,gpuPeak=0,gpuCount=0,tracking='not started',devices=new Set(),largest=[]
let record={active:false,stage,events:[],settings:{...settings},gpu:{},wasmBytes:0}
const panel=document.createElement('div');panel.style.cssText='max-width:420px;display:grid;gap:8px;margin:12px 0 18px;font-size:14px;background:#10291de6;padding:14px;border:1px solid #dfeeb34d;border-radius:12px'
panel.innerHTML='<strong>Rendering settings</strong><label>Mode <select id="mode"><option value="safe">Mobile safe — simplified terrain</option><option value="full">Full original scene (very high memory)</option></select></label><div id="options" style="display:grid;gap:6px"><label><input type="checkbox" id="vegetation"> Sparse vegetation</label><label><input type="checkbox" id="water"> River and waterfall</label><label>Render height <select id="height"><option>180</option><option>240</option><option>320</option><option>480</option></select></label><label>Frame rate <select id="fps"><option>15</option><option>20</option><option>30</option></select> fps</label></div><p id="note" style="margin:0"></p><button id="initialize" type="button">Initialize scene</button><details><summary>Crash diagnostics</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.45 monospace;background:#061810c9;padding:10px;max-height:230px;overflow:auto"></pre><button id="copy" type="button">Copy diagnostics</button></details><button id="reload" type="button" hidden>Reload / change settings</button>'
menu.querySelector('.actions').prepend(panel)
const el=id=>panel.querySelector('#'+id), report=panel.querySelector('pre'); const reloadButton=el('reload')
function showReport(){const summary=r=>r?['Stage: '+r.stage,'Status: '+(r.active?'Active or interrupted':r.outcome||'Not started'),'WASM: '+((r.wasmBytes||0)/MiB).toFixed(1)+' MiB','GPU estimate: '+((r.gpu?.bytes||0)/MiB).toFixed(1)+' MiB; peak '+((r.gpu?.peak||0)/MiB).toFixed(1)+' MiB','Tracking: '+(r.gpu?.tracking||'not started'),...(r.events||[]).slice(-5).map(e=>e.message)].join('\n'):'No previous session';report.textContent='Previous session\n'+summary(previousRun)+'\n\nCurrent session\n'+summary(record)+(record.persisted===false?'\nLocal storage unavailable.':'')}
function persist(message,force=false){const now=Date.now();if(!force&&now-lastUpdate<3000)return;lastUpdate=now;record.stage=stage;record.updated=new Date(now).toISOString();record.wasmBytes=wasmMemory?.buffer.byteLength??0;record.gpu={bytes:gpuBytes,peak:gpuPeak,count:gpuCount,largest,tracking};if(message){record.events.push({time:record.updated,message:String(message).slice(0,600)});record.events=record.events.slice(-24)}record.persisted=save(diagKey,record);showReport()}
function checkpoint(name){stage=name;persist(name,true)}
function fail(err){if(stopped)return;stopped=true;running=false;record.active=false;record.outcome='Stopped: '+String(err?.message||err);persist(record.outcome,true);for(const d of devices){try{d.destroy()}catch{}}menu.hidden=false;canvas.inert=true;loading.hidden=true;button.hidden=true;document.querySelectorAll('[aria-label="Touch controls"]').forEach(x=>x.style.display='none');const error=document.querySelector('#error');error.hidden=false;error.textContent=record.outcome+' — reload to change settings or try Safe mode.';reloadButton.hidden=false;panel.querySelector('details').open=true}
function texBytes(d){const s=d.size,w=s.width??s[0]??1,h=s.height??s[1]??1,z=s.depthOrArrayLayers??s[2]??1,f=d.format||'',b=/rgba32/.test(f)?16:/rgba16|rg32|depth32float-stencil8/.test(f)?8:/rgba8|bgra8|rg16|r32|depth24|depth32|rgb10|rg11/.test(f)?4:/rg8|r16|depth16/.test(f)?2:1;let total=0;for(let i=0;i<(d.mipLevelCount||1);i++)total+=Math.max(1,w>>i)*Math.max(1,h>>i)*(d.dimension==='3d'?Math.max(1,z>>i):z)*b*(d.sampleCount||1);return total}
function installGpuTracking(){const ap=globalThis.GPUAdapter?.prototype,dp=globalThis.GPUDevice?.prototype;if(!ap||!dp){tracking='unavailable';return}const allocations=new WeakMap();try{const request=ap.requestDevice;ap.requestDevice=async function(...args){const d=await request.apply(this,args);devices.add(d);record.adapter={maxBufferSize:d.limits.maxBufferSize,maxTextureDimension2D:d.limits.maxTextureDimension2D};d.lost.then(info=>{if(!stopped)fail('GPU device lost ('+info.reason+'): '+info.message)});d.addEventListener('uncapturederror',e=>fail(e.error?.message||'Uncaptured GPU error'));persist('GPU acquired',true);return d};for(const [method,estimate] of [['createBuffer',d=>Number(d.size)||0],['createTexture',texBytes]]){const original=dp[method];dp[method]=function(desc){const bytes=estimate(desc);if(settings.mode==='safe'&&gpuBytes+bytes>32*MiB)throw Error('Safe GPU budget exceeded (32 MiB)');if(bytes>=8*MiB)persist('Allocating '+(desc.label||method)+': '+(bytes/MiB).toFixed(1)+' MiB',true);const obj=original.call(this,desc);allocations.set(obj,bytes);gpuBytes+=bytes;gpuCount++;gpuPeak=Math.max(gpuPeak,gpuBytes);if(bytes>=MiB){largest.push({label:desc.label||method,bytes});largest.sort((a,b)=>b.bytes-a.bytes);largest=largest.slice(0,8)}if(bytes>=8*MiB)persist('Allocated '+(desc.label||method),true);return obj}}for(const name of ['GPUBuffer','GPUTexture']){const p=globalThis[name]?.prototype;if(!p)continue;const destroy=p.destroy;p.destroy=function(...args){const result=destroy.apply(this,args);if(allocations.has(this)){gpuBytes=Math.max(0,gpuBytes-allocations.get(this));allocations.delete(this)}return result}}tracking='Buffer/texture estimates; excludes driver and swapchain memory'}catch(e){tracking='Partial: '+e.message}}
el('mode').value=settings.mode;el('vegetation').checked=!!settings.vegetation;el('water').checked=!!settings.water;el('height').value=settings.height;el('fps').value=settings.fps
function updateSettings(){settings={mode:el('mode').value,vegetation:el('vegetation').checked,water:el('water').checked,height:Number(el('height').value)||240,fps:Number(el('fps').value)||20};el('options').style.display=settings.mode==='safe'?'grid':'none';el('note').textContent=settings.mode==='safe'?'Start with terrain only. Enable other features one at a time after a successful run.':'Warning: the original renderer can use multiple gigabytes and may crash the browser or other apps.';save(prefsKey,settings)}
panel.addEventListener('change',updateSettings);updateSettings();showReport();if(previousRun?.active){panel.querySelector('details').open=true;el('note').textContent='Previous session ended without a clean exit. Safe mode selected; inspect the saved checkpoint.'}
el('copy').onclick=async()=>{const text=JSON.stringify({previous:previousRun,current:record,environment:{userAgent:navigator.userAgent,deviceMemory:navigator.deviceMemory??null,hardwareConcurrency:navigator.hardwareConcurrency}},null,2);try{await navigator.clipboard.writeText(text);el('copy').textContent='Copied'}catch{report.textContent=text;const r=document.createRange();r.selectNodeContents(report);getSelection().removeAllRanges();getSelection().addRange(r)}}
reloadButton.onclick=()=>{record.active=false;record.outcome='Reload requested';persist('Reload requested',true);location.reload()}
addEventListener('pagehide',()=>{if(record.active){record.active=false;record.outcome='Page left or suspended';persist('Page hidden',true)}})
addEventListener('pageshow',e=>{if(e.persisted&&running){record.active=true;persist('Page restored',true)}})
addEventListener('error',e=>{if(running)fail(e.message||'JavaScript error')});addEventListener('unhandledrejection',e=>{if(running)fail(e.reason)})

// Original geology::CHANNEL cross sections; inexpensive approximate surface.
const sections=[[-32,-3,1,10,12,3],[-26,-3,0.6,8,10,4],[-23,-2.8,1.3,6.2,9,4],[-19,-3.6,3.8,6.4,8,4],[-16,-4.1,5.1,7.8,6,2.8],[-13,-4,4.7,7.5,6.8,1.621],[-10,-3,4.5,6,5,1.736],[-8,-2.1,4.2,5.8,5.1,2.04],[-6,-1.6,4.6,6.7,5.8,2.85],[-4,-2.7,4.8,6.8,6.7,3.15],[-2,-3,5,7.1,7.1,2.95],[0,-3.6,4.9,8,8,1.98],[2,-3,4.7,6.4,7,1.49],[4,-2.6,4.1,6,6,1.617],[6,-1.5,4.2,6.6,5.2,1.593],[8,-2.29,3.9,6.8,5.8,0.972],[10,-3.09,2.4,7.16,6.1,1.05],[12,-3.82,2.01,7.91,7.8,1.35],[15,-3.59,2.24,8.43,7.1,1.8],[18,-2.38,2.01,8,9,1.7],[24,-0.8,0.5,12,12,1]]
function profile(z){let i=1;while(i<sections.length-1&&sections[i][0]<z)i++;const a=sections[i-1],b=sections[i];let t=Math.max(0,Math.min(1,(z-a[0])/(b[0]-a[0])));t=.48*t+.52*t*t*(3-2*t);return a.slice(1).map((v,j)=>v+(b[j+1]-v)*t)}
function meshSafe(){const data=[];let seed=2193;const rand=()=>((seed=Math.imul(1664525,seed)+1013904223|0)>>>0)/4294967296;const tri=(a,b,c,color)=>{for(const v of [a,b,c])data.push(...v,...color)};const quad=(a,b,c,d,color)=>{tri(a,b,c,color);tri(a,c,d,color)};const shade=(base,f)=>base.map(x=>Math.min(1,x*f));const cliff=(z,side,j)=>{const [l,r,lh,rh]=profile(z),t=j/12,dir=side===0?-1:1,edge=side===0?l:r,h=side===0?lh:rh;return [edge+dir*(t*2.9+.35*Math.sin(z*1.1+t*10)+.15*Math.sin(z*5+t*19)),-.8+t*h+.2*Math.sin(z*1.6+t*12)*t,z]};for(let k=0;k<112;k++){const z=-32+k*.5,nz=z+.5,[l,r]=profile(z),[nl,nr]=profile(nz);quad([l,-.8,z],[r,-.8,z],[nr,-.8,nz],[nl,-.8,nz],shade([.29,.29,.17],.85+rand()*.3));for(let side=0;side<2;side++)for(let j=0;j<12;j++){quad(cliff(z,side,j),cliff(z,side,j+1),cliff(nz,side,j+1),cliff(nz,side,j),shade(j>9?[.20,.31,.16]:[.40,.41,.30],.7+rand()*.35))}if(settings.water){quad([l+.2,.02,z],[r-.2,.02,z],[nr-.2,.02,nz],[nl+.2,.02,nz],shade([.08,.32,.28],.86+rand()*.22))}if(settings.vegetation&&k%2===0){for(let side=0;side<2;side++)for(let j=0;j<4;j++){const root=cliff(z,side,3+Math.floor(rand()*10)),h=.16+rand()*.65;root[0]+=(side===0?1:-1)*.12;for(let n=0;n<6;n++){const a=n*Math.PI/3+rand()*.4;const tip=[root[0]+Math.cos(a)*h,root[1]+h*.45,root[2]+Math.sin(a)*h],left=[root[0]+Math.cos(a+.5)*h*.48,root[1]+h*.65,root[2]+Math.sin(a+.5)*h*.48],right=[root[0]+Math.cos(a-.5)*h*.48,root[1]+h*.65,root[2]+Math.sin(a-.5)*h*.48];tri(root,left,tip,shade([.19,.44,.12],.8+rand()*.6));tri(root,tip,right,shade([.16,.35,.10],.8+rand()*.6))}}}}if(settings.water)for(let i=0;i<18;i++){const x=-2.2+i*.13;quad([x,7.8,-25.5],[x+.11,7.8,-25.5],[x+.11,.03,-24.8],[x,.03,-24.8],shade([.54,.78,.70],.75+rand()*.3))}return new Float32Array(data)}
async function createSafe(canvas){checkpoint('Requesting low-power GPU adapter');const adapter=await navigator.gpu.requestAdapter({powerPreference:'low-power'});if(!adapter)throw Error('No WebGPU adapter available');const device=await adapter.requestDevice();if(!devices.has(device)){devices.add(device);device.lost.then(info=>fail('GPU device lost: '+info.message));device.addEventListener('uncapturederror',e=>fail(e.error?.message||'GPU error'))}if(stopped)throw Error('GPU stopped');const context=canvas.getContext('webgpu');if(!context)throw Error('WebGPU canvas unavailable');const format=navigator.gpu.getPreferredCanvasFormat();context.configure({device,format,alphaMode:'opaque'});checkpoint('Building simplified terrain');const vertices=meshSafe();record.safeVertices=vertices.length/6;const vertex=device.createBuffer({label:'Safe terrain vertices',size:vertices.byteLength,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(vertex,0,vertices);const uniform=device.createBuffer({label:'Safe camera',size:64,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
const shader=device.createShaderModule({code:"struct Camera { eye:vec4f, right:vec4f, up:vec4f, forward:vec4f }; @group(0) @binding(0) var<uniform> camera:Camera; struct Out { @builtin(position) pos:vec4f, @location(0) color:vec3f, @location(1) distance:f32 }; @vertex fn vs(@location(0) p:vec3f,@location(1) c:vec3f)->Out { var o:Out; let q=p-camera.eye.xyz; let z=dot(q,camera.forward.xyz); o.pos=vec4f(dot(q,camera.right.xyz)/camera.right.w,dot(q,camera.up.xyz)/camera.up.w,z*1.001-.06,z);o.color=c;o.distance=z;return o; } @fragment fn fs(i:Out)->@location(0) vec4f { return vec4f(mix(i.color,vec3f(.30,.43,.38),clamp(i.distance/70.,0.,.75)),1.); }"});
checkpoint('Compiling lightweight pipeline');const pipeline=await device.createRenderPipelineAsync({layout:'auto',vertex:{module:shader,entryPoint:'vs',buffers:[{arrayStride:24,attributes:[{shaderLocation:0,offset:0,format:'float32x3'},{shaderLocation:1,offset:12,format:'float32x3'}]}]},fragment:{module:shader,entryPoint:'fs',targets:[{format}]},primitive:{topology:'triangle-list'},depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:uniform}}]});let depth,w=0,h=0,pending=false,eye=[0,1.8,12],yaw=0,pitch=0;const api={resize(nw,nh){if(w===nw&&h===nh)return;depth?.destroy();w=nw;h=nh;depth=device.createTexture({label:'Safe depth',size:[w,h],format:'depth24plus',usage:GPUTextureUsage.RENDER_ATTACHMENT})},frame(dt,x,y,z,dx,dy){if(pending||stopped)return 0;yaw+=dx;pitch=Math.max(-1.35,Math.min(1.35,pitch-dy));const f=[Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),-Math.cos(yaw)*Math.cos(pitch)],r=[Math.cos(yaw),0,Math.sin(yaw)],u=[-Math.sin(yaw)*Math.sin(pitch),Math.cos(pitch),Math.cos(yaw)*Math.sin(pitch)];for(let i=0;i<3;i++)eye[i]+=(r[i]*x+f[i]*z+(i===1?y:0))*dt*2.3;eye[2]=Math.max(-30,Math.min(22,eye[2]));const [l,rr]=profile(eye[2]);eye[0]=Math.max(l+.2,Math.min(rr-.2,eye[0]));eye[1]=Math.max(.15,Math.min(12,eye[1]));device.queue.writeBuffer(uniform,0,new Float32Array([...eye,0,...r,.65*w/h,...u,.65,...f,0]));const enc=device.createCommandEncoder(),pass=enc.beginRenderPass({colorAttachments:[{view:context.getCurrentTexture().createView(),clearValue:{r:.30,g:.43,b:.38,a:1},loadOp:'clear',storeOp:'store'}],depthStencilAttachment:{view:depth.createView(),depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'discard'}});pass.setPipeline(pipeline);pass.setBindGroup(0,bind);pass.setVertexBuffer(0,vertex);pass.draw(vertices.length/6);pass.end();device.queue.submit([enc.finish()]);pending=true;device.queue.onSubmittedWorkDone().then(()=>pending=false,e=>fail(e));return 1},frame_pending:()=>pending,latency_ms:()=>0};api.resize(canvas.width,canvas.height);return api}

function pixels(height) {
  return Math.round(height * height * 16 / 9)
}

function resize() {
  if (stopped) return
  if (settings.mode === 'safe') {
    const scale = Math.min(settings.height / Math.max(1, innerHeight), Math.sqrt(settings.height ** 2 * 16 / 9 / Math.max(1, innerWidth * innerHeight)), 1)
    const w = Math.max(8, Math.round(innerWidth * scale)), h = Math.max(8, Math.round(innerHeight * scale))
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
    world?.resize(w,h,1)
    return
  }
  // Budget the number of shaded pixels independently of the canvas.
  // Leave some space for temporal reconstruction on high-DPI displays.
  const native = innerWidth * innerHeight * devicePixelRatio ** 2
  const budget = manual ? Math.min(fixed * fixed * innerWidth / innerHeight, pixels(2160)) : pixels(resolution[tier])
  const output = manual ? budget : Math.min(native, budget * 1.43, pixels(2160))
  const scale = Math.min(8192 / Math.max(innerWidth, innerHeight), Math.sqrt(output / Math.max(1, innerWidth * innerHeight)))
  const w = Math.max(8, Math.round(innerWidth * scale))
  const h = Math.max(8, Math.round(innerHeight * scale))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  world?.resize(w, h, Math.min(1, Math.sqrt(budget / (w * h))))
}

function sampleLoad(queued, dt) {
  if (manual || settings.mode === 'safe') return
  if (settle) {
    settle--
    return
  }
  const cost = Math.min(world.latency_ms(), 80)
  // A dive into spray can fill the queue in a fraction of a second.
  // Spend the reserve early during bursts, but ignore isolated stalls.
  const delta = queued === 0 || dt * 1000 > 1.56 * targetMs ? 2.4 : cost > 1.74 * targetMs ? 1.5 : cost > 1.43 * targetMs ? 1 : -0.81
  pressure = Math.max(0, pressure + delta)
  samples++
  total += cost
  elapsed += dt
  if (queued === 0) late++
  const burst = pressure >= 8.5
  if (samples < 60 && !burst) return
  const ms = total / samples
  const native = innerWidth * innerHeight * devicePixelRatio ** 2
  const fps = (samples - late) / elapsed
  const headroom = fps > 44 && ms < 17.4
  spare = headroom ? spare + 1 : 0
  const old = tier
  if (tier > 0 && (burst || fps < 30 || ms > targetMs * 1.19)) {
    while (tier > 0 && pixels(resolution[tier - 1]) >= native) tier--
    tier = Math.max(0, tier - (ms > 1.92 * targetMs ? 2 : 1))
  } else if (spare >= (tier < baseline ? 2 : 3) && tier + 1 < resolution.length && pixels(resolution[tier]) < native) {
    tier++
  }
  if (old !== tier) {
    pressure = spare = 0
    settle = 10
    resize()
  }
  if (tier === 0) pressure = 0
  late = total = samples = elapsed = 0
}

function progress(percent, label) {
  if (stopped) throw Error('Rendering stopped')
  checkpoint(label)
  document.querySelector('#stage').textContent = label
  document.querySelector('#percent').textContent = percent + '%'
  track.setAttribute('aria-valuenow', percent)
  document.querySelector('#bar').style.transform = `scaleX(${percent / 100})`
  // Give the browser a paint before the next synchronous WASM batch.
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

function edgeTurn(position, size, delta) {
  const margin = Math.min(24, size / 10)
  const distance = delta < 0 ? position : size - 1 - position
  return Math.sign(delta) * Math.max(0, 1 - distance / margin)
}

async function start() {
  const footer = menu.querySelector('footer')
  if (touchMode) footer.textContent = 'Drag to look around. Hold the on-screen arrows to move, rise or descend.'
  footer.hidden = false
  if (!navigator.gpu) throw Error('WebGPU unavailable')
  loading.hidden = false
  resize()
  installGpuTracking()
  if (settings.mode === 'safe') {
    await progress(10, 'Starting mobile safe mode')
    world = await createSafe(canvas)
  } else {
    checkpoint('Checking WebGPU availability')
    if (!await navigator.gpu.requestAdapter()) throw Error('No WebGPU adapter available')
    checkpoint('Loading WebAssembly')
    const { default: init, Ravine } = await import('./pkg/ravine.js')
    const wasm = await init()
    wasmMemory = wasm.memory
    checkpoint('WebAssembly initialized')
    world = await Ravine.create(canvas, progress)
  }
  if (stopped) return
  addEventListener('resize', () => {
    tier = baseline
    pressure = late = total = samples = spare = elapsed = 0
    settle = 12
    try { resize() } catch(e) { fail(e) }
  })
  resize()
  await progress(93, 'Rendering the first frame')
  // Shader compilation can continue after the first frame is submitted.
  while (!stopped && !world.frame(1 / 60, 0, 0, 0, 0, 0)) await new Promise(requestAnimationFrame)
  while (!stopped && world.frame_pending()) await new Promise(requestAnimationFrame)
  if (stopped) return
  await progress(100, 'Scene ready')

  let animation
  let dx = 0
  let dy = 0
  let last = 0
  let next = 0
  let previous
  let edgeX = 0
  let edgeY = 0
  let touchLook
  let touchControls
  function resetPointer() {
    previous = undefined
    edgeX = edgeY = 0
  }
  const keys = new Set()
  const held = (...codes) => Number(codes.some(code => keys.has(code)))
  function resetInput() {
    keys.clear()
    touchLook = undefined
    resetPointer()
    dx = dy = last = next = 0
  }
  function pause() {
    if (!menu.hidden) return
    cancelAnimationFrame(animation)
    resetInput()
    if (document.pointerLockElement === canvas) document.exitPointerLock()
    canvas.inert = true
    if (touchControls) touchControls.style.display = 'none'
    button.querySelector('span').textContent = 'Resume'
    menu.hidden = false
    button.focus({preventScroll: true})
  }
  if (touchMode) {
    canvas.style.touchAction = 'none'
    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' || !menu.hidden || touchLook) return
      e.preventDefault()
      touchLook = { id: e.pointerId, x: e.clientX, y: e.clientY }
      canvas.setPointerCapture(e.pointerId)
      resetPointer()
    })
    canvas.addEventListener('pointermove', e => {
      if (touchLook?.id !== e.pointerId) return
      dx += e.clientX - touchLook.x
      dy += e.clientY - touchLook.y
      touchLook = { id: e.pointerId, x: e.clientX, y: e.clientY }
    })
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(event, e => {
        if (touchLook?.id === e.pointerId) touchLook = undefined
      })
    }

    touchControls = document.createElement('div')
    touchControls.setAttribute('aria-label', 'Touch controls')
    touchControls.style.cssText = 'display:none;position:fixed;left:0;right:0;bottom:0;padding:12px max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));z-index:10;justify-content:space-between;align-items:end;pointer-events:none;touch-action:none;box-sizing:border-box'
    function controlsGroup(columns) {
      const group = document.createElement('div')
      group.style.cssText = 'display:grid;gap:6px;grid-template-columns:repeat(' + columns + ',48px)'
      touchControls.append(group)
      return group
    }
    function touchButton(group, label, name, key, column) {
      const control = document.createElement('button')
      control.type = 'button'
      control.textContent = label
      control.setAttribute('aria-label', name)
      control.style.cssText = 'display:grid;place-items:center;width:48px;height:48px;min-width:0;min-height:0;padding:0;margin:0;border:1px solid #e0edb8;border-radius:12px;background:rgba(15,27,19,.78);color:#e0edb8;font:600 19px system-ui;pointer-events:auto;touch-action:none;user-select:none;cursor:pointer'
      if (column) control.style.gridColumn = column
      if (key) {
        control.addEventListener('pointerdown', e => {
          e.preventDefault()
          control.setPointerCapture(e.pointerId)
          keys.add(key)
        })
        for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
          control.addEventListener(event, () => keys.delete(key))
        }
      } else {
        control.addEventListener('click', pause)
      }
      group.append(control)
    }
    const movement = controlsGroup(3)
    touchButton(movement, '↑', 'Move forward', 'KeyW', '2')
    touchButton(movement, '←', 'Move left', 'KeyA', '1')
    touchButton(movement, '↓', 'Move backward', 'KeyS', '2')
    touchButton(movement, '→', 'Move right', 'KeyD', '3')
    const vertical = controlsGroup(2)
    touchButton(vertical, '⏸', 'Pause', null, '2')
    touchButton(vertical, '+', 'Rise', 'Space', '1')
    touchButton(vertical, '−', 'Descend', 'ShiftLeft', '2')
    document.body.append(touchControls)
  }
  button.addEventListener('click', () => {
    if (stopped) return
    menu.hidden = true
    canvas.inert = false
    if (touchControls) touchControls.style.display = 'flex'
    animation = requestAnimationFrame(render)
  })
  addEventListener('keydown', e => {
    if (!menu.hidden) {
      // Holding Space to rise during a pause must not activate Resume.
      if (e.repeat && e.code === 'Space') e.preventDefault()
      return
    }
    if (e.key === 'Escape') return pause()
    if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault()
    keys.add(e.code)
  })
  addEventListener('keyup', e => keys.delete(e.code))
  addEventListener('blur', resetInput)

  canvas.addEventListener('mousedown', e => {
    if (e.sourceCapabilities?.firesTouchEvents || (touchMode && !matchMedia('(any-pointer: fine)').matches)) return
    if (e.button === 0 && !document.pointerLockElement) {
      canvas.requestPointerLock?.()?.catch(() => {})
    }
  })
  canvas.addEventListener('mouseleave', resetPointer)
  // Browsers can consume Escape themselves when releasing pointer lock.
  document.addEventListener('pointerlockchange', () => {
    resetPointer()
    if (!document.pointerLockElement) pause()
    else if (!menu.hidden) document.exitPointerLock()
  })
  addEventListener('resize', resetPointer)
  document.addEventListener('mousemove', e => {
    if (!menu.hidden || touchLook || e.sourceCapabilities?.firesTouchEvents) return
    if (document.pointerLockElement === canvas) {
      dx += e.movementX
      dy += e.movementY
      return
    }
    if (e.target !== canvas || !document.hasFocus()) return
    if (previous) {
      const x = e.clientX - previous.clientX
      const y = e.clientY - previous.clientY
      dx += x
      dy += y
      // Only start turning on approach. Reversing stops it immediately.
      if (x) edgeX = edgeTurn(e.clientX, innerWidth, x)
      if (y) edgeY = edgeTurn(e.clientY, innerHeight, y)
    }
    previous = e
  })

  function render(now) {
    if (stopped) return
    animation = requestAnimationFrame(render)
    if (document.hidden) { last = 0; return }
    // Keep a 60 Hz clock even on displays whose refresh rate is not
    // an integer multiple of 60. Never build up a queue of missed ticks.
    if (now < next - 1.65) return
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 1 / 60
    next = Math.max(next + 1000 / (settings.mode === 'safe' ? settings.fps : 60), now + 5)
    last = now
    const strafe = held('ArrowRight', 'KeyD') - held('ArrowLeft', 'KeyA')
    const lift = held('Space') - held('ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'KeyC')
    const forward = held('ArrowUp', 'KeyW') - held('ArrowDown', 'KeyS')
    const yaw = dx * sensitivity + edgeX * edgeSpeed * dt
    const pitch = dy * sensitivity + edgeY * edgeSpeed * dt
    try { sampleLoad(world.frame(dt, strafe, lift, forward, yaw, pitch), dt); persist() } catch(e) { cancelAnimationFrame(animation); fail(e) }
    dx = dy = 0
  }
  loading.hidden = true
  reloadButton.hidden = false
  button.hidden = false
  button.focus({preventScroll: true})
}

el('initialize').onclick=()=>{
  if(running||stopped)return
  if(settings.mode==='full'&&!confirm('Full mode can consume multiple gigabytes and may restart other apps. Continue?'))return
  running=true;record={active:true,stage,started:new Date().toISOString(),settings:{...settings},events:[],gpu:{},wasmBytes:0};checkpoint('Initialization requested');el('initialize').hidden=true;for(const control of panel.querySelectorAll('select,input'))control.disabled=true;start().catch(fail)
}
