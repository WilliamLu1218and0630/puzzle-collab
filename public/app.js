const socket = io({ transports: ['polling', 'websocket'] });

// ── Connection status ──
const connStatus = document.getElementById('conn-status');

socket.on('connect', () => {
  if (connStatus) {
    connStatus.textContent = '已連線 ✓';
    connStatus.className = 'conn-status ok';
  }
  document.getElementById('btn-create').disabled = false;
  document.getElementById('btn-join').disabled = false;

  if (roomCode && role) {
    socket.emit('rejoin', { code: roomCode, prevRole: role }, (res) => {
      if (res.error) {
        showToast('房間已關閉，返回大廳');
        backToLobby();
        return;
      }
      role = res.role;
      strokes = res.strokes || [];
      redrawAll();
      showToast('已重新連線');
    });
  }
});

socket.on('disconnect', () => {
  if (connStatus) {
    connStatus.textContent = '連線中斷，重新連線中…';
    connStatus.className = 'conn-status fail';
  }
});

socket.on('connect_error', (err) => {
  if (connStatus) {
    connStatus.textContent = '無法連線到伺服器';
    connStatus.className = 'conn-status fail';
  }
  console.error('Socket connect error:', err.message);
});

// ── Helpers ──
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
}

function debounce(fn, ms) {
  let t;
  return function() { clearTimeout(t); t = setTimeout(() => fn.apply(this, arguments), ms); };
}

const MIN_POINT_DIST_SQ = 0.003 * 0.003;

function simplifyRDP(pts, epsilon) {
  if (pts.length <= 2) return pts;
  let maxD = 0, maxI = 0;
  const a = pts[0], b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = ptLineDist(pts[i], a, b);
    if (d > maxD) { maxD = d; maxI = i; }
  }
  if (maxD > epsilon) {
    const L = simplifyRDP(pts.slice(0, maxI + 1), epsilon);
    const R = simplifyRDP(pts.slice(maxI), epsilon);
    return L.slice(0, -1).concat(R);
  }
  return [a, b];
}

function ptLineDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// ── State ──
let role = null;
let roomCode = null;
let currentColor = '#e74c3c';
let currentWidth = 4;
let currentTool = 'pen';
let currentShape = 'rect';
let currentStamp = '✓';
let strokes = [];
let currentStroke = null;
let isDrawing = false;
let shapeStart = null;

// Text selection / move / edit
let selectedStrokeId = null;
let isDraggingText = false;
let dragOffset = null;

// Frame relay
let localStream = null;
let frameInterval = null;
let framePending = false;
const FRAME_FPS = 3;
let offscreenCanvas = null;
let offscreenCtx = null;
let lastOffscreenW = 0;
let lastOffscreenH = 0;

// Laser
const remoteLasers = new Map();
let laserAnimFrame = null;
let lastLaserEmit = 0;
const LASER_THROTTLE_MS = 33;

// Background buffer for shape preview / text drag
let _bgBuffer = null;
let _bgBufferCtx = null;

// ── DOM ──
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const lobby = $('#lobby');
const room = $('#room');
const canvas = $('#draw-canvas');
const ctx = canvas.getContext('2d');
const laserCanvas = $('#laser-canvas');
const laserCtx = laserCanvas.getContext('2d');
const localVideo = $('#local-video');
const remoteImg = $('#remote-img');
const waiting = $('#waiting');
const canvasWrap = $('#canvas-wrap');

// ── Toast notification (replaces blocking alert) ──
function showToast(msg, duration) {
  duration = duration || 3000;
  let toast = $('#toast-msg');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast-msg';
    toast.style.cssText = 'position:fixed;top:24px;left:50%;transform:translateX(-50%);' +
      'background:rgba(0,0,0,0.82);color:#fff;padding:10px 28px;border-radius:8px;' +
      'font-size:15px;z-index:9999;pointer-events:none;transition:opacity .3s';
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.style.opacity = '1';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, duration);
}

function backToLobby() {
  cleanupRoom();
  role = null;
  roomCode = null;
  strokes = [];
  lobby.classList.remove('hidden');
  room.classList.add('hidden');
}

function cleanupRoom() {
  stopSharing();
  if (laserAnimFrame) { cancelAnimationFrame(laserAnimFrame); laserAnimFrame = null; }
  remoteLasers.clear();
  _bgBuffer = null;
}

function cacheBackground(excludeId) {
  if (!_bgBuffer) {
    _bgBuffer = document.createElement('canvas');
    _bgBufferCtx = _bgBuffer.getContext('2d');
  }
  _bgBuffer.width = canvas.width;
  _bgBuffer.height = canvas.height;
  _bgBufferCtx.clearRect(0, 0, _bgBuffer.width, _bgBuffer.height);
  strokes.forEach(s => {
    if (s.id !== excludeId && !s._hidden) drawStroke(s, _bgBufferCtx);
  });
}

function restoreFromBuffer() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (_bgBuffer) ctx.drawImage(_bgBuffer, 0, 0);
}

// ── Lobby ──
$('#btn-create').addEventListener('click', () => {
  if (!socket.connected) return showError('尚未連線到伺服器，請稍候');
  $('#btn-create').disabled = true;
  const timeout = setTimeout(() => {
    showError('伺服器無回應，請重試');
    $('#btn-create').disabled = false;
  }, 5000);
  socket.emit('create-room', (res) => {
    clearTimeout(timeout);
    $('#btn-create').disabled = false;
    if (res.error) return showError(res.error);
    role = 'teacher';
    roomCode = res.code;
    enterRoom();
  });
});

$('#btn-join').addEventListener('click', () => {
  const code = $('#input-code').value.trim();
  if (code.length !== 4) return showError('請輸入 4 碼房號');
  if (!socket.connected) return showError('尚未連線到伺服器，請稍候');
  const name = $('#input-name').value.trim();
  $('#btn-join').disabled = true;
  const timeout = setTimeout(() => {
    showError('伺服器無回應，請重試');
    $('#btn-join').disabled = false;
  }, 5000);
  socket.emit('join-room', { code, name }, (res) => {
    clearTimeout(timeout);
    $('#btn-join').disabled = false;
    if (res.error) return showError(res.error);
    role = 'student';
    roomCode = code;
    strokes = res.strokes || [];
    enterRoom();
  });
});

$('#input-code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#btn-join').click();
});

function showError(msg) {
  $('#lobby-error').textContent = msg;
}

function enterRoom() {
  lobby.classList.add('hidden');
  room.classList.remove('hidden');
  $('#room-code').textContent = `房號 ${roomCode}`;
  $('#user-count').textContent = '1 人';
  userList = [];

  if (role === 'teacher') {
    $$('.teacher-only').forEach(el => el.classList.remove('hidden'));
    localVideo.classList.remove('hidden');
    remoteImg.classList.add('hidden');
  } else {
    waiting.classList.remove('hidden');
    localVideo.classList.add('hidden');
    remoteImg.classList.remove('hidden');
  }

  resizeCanvas();
  redrawAll();
  updateCursor();
  startLaserLoop();
}

// ── Tool selection ──
const TOOLS_WITH_COLOR = ['pen', 'highlighter', 'arrow', 'shape', 'text', 'stamp'];

function selectTool(tool) {
  commitTextInput();
  deselectText();
  currentTool = tool;

  $$('#tools-draw > .tool-btn, #tools-draw > .tool-with-dropdown > .tool-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });

  const showFormat = TOOLS_WITH_COLOR.includes(tool);
  $('#color-group').classList.toggle('disabled', !showFormat);
  $('#size-group').classList.toggle('disabled', tool === 'stamp' || tool === 'laser');

  closeAllDropdowns();
  updateCursor();

  if (tool !== 'laser') socket.emit('laser-off');
}

$$('#tools-draw > .tool-btn').forEach(btn => {
  btn.addEventListener('click', () => selectTool(btn.dataset.tool));
});

// ── Dropdown menus ──
function closeAllDropdowns() {
  $$('.dropdown').forEach(d => d.classList.add('hidden'));
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.tool-with-dropdown')) closeAllDropdowns();
});

const shapeBtn = $('[data-tool="shape"]');
shapeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  selectTool('shape');
  $('#shape-menu').classList.toggle('hidden');
});

$$('#shape-menu .dropdown-item').forEach(item => {
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    currentShape = item.dataset.shape;
    $$('#shape-menu .dropdown-item').forEach(i => i.classList.remove('active'));
    item.classList.add('active');
    closeAllDropdowns();
  });
});

const stampBtn = $('[data-tool="stamp"]');
stampBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  selectTool('stamp');
  $('#stamp-menu').classList.toggle('hidden');
});

$$('#stamp-menu .dropdown-item').forEach(item => {
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    currentStamp = item.dataset.stamp;
    $$('#stamp-menu .dropdown-item').forEach(i => i.classList.remove('active'));
    item.classList.add('active');
    closeAllDropdowns();
  });
});

// ── Colors ──
$$('.color-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentColor = btn.dataset.color;
    $$('.color-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

// ── Sizes ──
$$('.size-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentWidth = parseInt(btn.dataset.size);
    $$('.size-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

// ── Action buttons ──
let _lastUndoRedo = 0;
function throttledUndo() { const n = Date.now(); if (n - _lastUndoRedo < 180) return; _lastUndoRedo = n; socket.emit('undo'); }
function throttledRedo() { const n = Date.now(); if (n - _lastUndoRedo < 180) return; _lastUndoRedo = n; socket.emit('redo'); }
$('#btn-undo').addEventListener('click', throttledUndo);
$('#btn-redo').addEventListener('click', throttledRedo);
$('#btn-clear').addEventListener('click', () => socket.emit('clear-all'));
$('#btn-save').addEventListener('click', saveScreenshot);

// ── Keyboard shortcuts ──
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (!roomCode) return;

  if (e.ctrlKey || e.metaKey) {
    if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); throttledUndo(); }
    if (e.key === 'y' || (e.key === 'z' && e.shiftKey)) { e.preventDefault(); throttledRedo(); }
  }
  if (e.key === 'Escape') {
    commitTextInput();
    deselectText();
  }
  if (e.key === 'Delete' && selectedStrokeId) {
    socket.emit('delete-stroke', { id: selectedStrokeId });
    strokes = strokes.filter(s => s.id !== selectedStrokeId);
    selectedStrokeId = null;
    redrawAll();
  }
});

// ── Cursor ──
function updateCursor() {
  canvas.className = '';
  const map = {
    pen: 'cursor-pen', highlighter: 'cursor-highlight', arrow: 'cursor-arrow',
    shape: 'cursor-shape', text: 'cursor-text', stamp: 'cursor-stamp',
    laser: 'cursor-laser', eraser: 'cursor-eraser',
  };
  canvas.classList.add(map[currentTool] || 'cursor-pen');
}

// ── Screen share + frame relay (teacher) ──
$('#btn-share').addEventListener('click', async () => {
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'always' },
      audio: false
    });
    localVideo.srcObject = localStream;
    $('#btn-share').textContent = '分享中';
    $('#btn-share').disabled = true;

    localStream.getVideoTracks()[0].addEventListener('ended', stopSharing);
    startFrameRelay();
  } catch (e) {
    console.log('Screen share cancelled');
  }
});

function startFrameRelay() {
  offscreenCanvas = document.createElement('canvas');
  offscreenCtx = offscreenCanvas.getContext('2d');
  lastOffscreenW = 0;
  lastOffscreenH = 0;

  frameInterval = setInterval(() => {
    if (!localStream || !localVideo.videoWidth || framePending) return;
    const targetW = Math.min(localVideo.videoWidth, 1280);
    const targetH = Math.round(targetW * localVideo.videoHeight / localVideo.videoWidth);
    if (targetW !== lastOffscreenW || targetH !== lastOffscreenH) {
      offscreenCanvas.width = targetW;
      offscreenCanvas.height = targetH;
      lastOffscreenW = targetW;
      lastOffscreenH = targetH;
    }
    offscreenCtx.drawImage(localVideo, 0, 0, targetW, targetH);
    offscreenCanvas.toBlob((blob) => {
      if (!blob) return;
      framePending = true;
      socket.emit('frame', blob, () => { framePending = false; });
      setTimeout(() => { framePending = false; }, 3000);
    }, 'image/jpeg', 0.5);
  }, 1000 / FRAME_FPS);
}

function stopSharing() {
  if (frameInterval) { clearInterval(frameInterval); frameInterval = null; }
  framePending = false;
  offscreenCanvas = null;
  offscreenCtx = null;
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  localVideo.srcObject = null;
  const btn = $('#btn-share');
  if (btn) {
    btn.textContent = '分享畫面';
    btn.disabled = false;
  }
  socket.emit('share-stopped');
}

// ── Receive frames (student) ──
let prevBlobUrl = null;

socket.on('frame', (data) => {
  if (role !== 'student') return;
  if (prevBlobUrl) URL.revokeObjectURL(prevBlobUrl);
  const blob = new Blob([data], { type: 'image/jpeg' });
  prevBlobUrl = URL.createObjectURL(blob);
  remoteImg.src = prevBlobUrl;
  waiting.classList.add('hidden');
});

socket.on('share-stopped', () => {
  if (role !== 'student') return;
  if (prevBlobUrl) { URL.revokeObjectURL(prevBlobUrl); prevBlobUrl = null; }
  remoteImg.src = '';
  waiting.classList.remove('hidden');
});

// ── Drawing: pointer events ──
function getPos(e) {
  const rect = canvas.getBoundingClientRect();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height
  };
}

let _lastPos = null;

canvas.addEventListener('mousedown', onPointerDown);
canvas.addEventListener('mousemove', onPointerMove);
canvas.addEventListener('mouseup', onPointerUp);
canvas.addEventListener('mouseleave', onPointerUp);
canvas.addEventListener('touchstart', (e) => { e.preventDefault(); onPointerDown(e); }, { passive: false });
canvas.addEventListener('touchmove', (e) => { e.preventDefault(); onPointerMove(e); }, { passive: false });
canvas.addEventListener('touchend', onPointerUp);
canvas.addEventListener('dblclick', onDoubleClick);

function onPointerDown(e) {
  const pos = getPos(e);
  _lastPos = pos;

  switch (currentTool) {
    case 'pen':
    case 'eraser':
      deselectText();
      startFreehand(pos, currentTool === 'eraser');
      break;
    case 'highlighter':
      deselectText();
      startFreehand(pos, false, true);
      break;
    case 'arrow':
    case 'shape':
      deselectText();
      shapeStart = pos;
      isDrawing = true;
      cacheBackground(null);
      break;
    case 'text':
      handleTextPointerDown(pos);
      break;
    case 'stamp':
      deselectText();
      placeStamp(pos);
      break;
    case 'laser':
      break;
  }
}

function onPointerMove(e) {
  const pos = getPos(e);
  _lastPos = pos;

  if (currentTool === 'laser') {
    const now = performance.now();
    if (now - lastLaserEmit >= LASER_THROTTLE_MS) {
      socket.emit('laser-move', pos);
      lastLaserEmit = now;
    }
    remoteLasers.set('__self__', { x: pos.x, y: pos.y, t: Date.now() });
    return;
  }

  // Text drag
  if (isDraggingText && selectedStrokeId) {
    const stroke = strokes.find(s => s.id === selectedStrokeId);
    if (stroke) {
      stroke.position = {
        x: pos.x - dragOffset.x,
        y: pos.y - dragOffset.y,
      };
      restoreFromBuffer();
      drawStroke(stroke, ctx);
    }
    return;
  }

  if (!isDrawing) return;

  switch (currentTool) {
    case 'pen':
    case 'eraser':
    case 'highlighter':
      if (currentStroke) {
        const lastPt = currentStroke.points[currentStroke.points.length - 1];
        const ddx = pos.x - lastPt.x, ddy = pos.y - lastPt.y;
        if (ddx * ddx + ddy * ddy < MIN_POINT_DIST_SQ) return;
        currentStroke.points.push(pos);
        drawStrokeIncremental(currentStroke, ctx);
      }
      break;
    case 'arrow':
    case 'shape':
      restoreFromBuffer();
      drawShapePreview(pos);
      break;
  }
}

function onPointerUp() {
  // Text drag end
  if (isDraggingText && selectedStrokeId) {
    isDraggingText = false;
    dragOffset = null;
    const stroke = strokes.find(s => s.id === selectedStrokeId);
    if (stroke) {
      socket.emit('update-stroke', { id: selectedStrokeId, updates: { position: stroke.position } });
    }
    redrawAll();
    return;
  }

  if (!isDrawing) return;

  switch (currentTool) {
    case 'pen':
    case 'eraser':
    case 'highlighter':
      if (currentStroke && currentStroke.points.length > 1) {
        if (currentStroke.points.length > 10) {
          currentStroke.points = simplifyRDP(currentStroke.points, 0.0015);
        }
        currentStroke.id = genId();
        strokes.push(currentStroke);
        socket.emit('stroke', currentStroke);
      }
      currentStroke = null;
      break;
    case 'arrow':
      if (shapeStart && _lastPos) {
        const stroke = { id: genId(), type: 'arrow', color: currentColor, width: currentWidth, start: shapeStart, end: _lastPos };
        strokes.push(stroke);
        socket.emit('stroke', stroke);
      }
      shapeStart = null;
      break;
    case 'shape':
      if (shapeStart && _lastPos) {
        const stroke = { id: genId(), type: currentShape, color: currentColor, width: currentWidth, start: shapeStart, end: _lastPos };
        strokes.push(stroke);
        socket.emit('stroke', stroke);
      }
      shapeStart = null;
      break;
  }

  isDrawing = false;
  redrawAll();
}

function startFreehand(pos, eraser, highlight) {
  isDrawing = true;
  const type = highlight ? 'highlighter' : 'pen';
  currentStroke = {
    type,
    color: eraser ? null : currentColor,
    width: eraser ? currentWidth * 4 : currentWidth,
    eraser: !!eraser,
    points: [pos]
  };
}

// ── Incremental freehand draw (only the new segment) ──
function drawStrokeIncremental(stroke, c) {
  const pts = stroke.points;
  if (pts.length < 2) return;
  const w = canvas.width, h = canvas.height;

  c.save();
  if (stroke.type === 'highlighter') c.globalAlpha = 0.35;
  if (stroke.eraser) c.globalCompositeOperation = 'destination-out';
  c.strokeStyle = stroke.color || '#fff';
  c.lineWidth = stroke.width * (w / 1000);
  c.lineCap = 'round';
  c.lineJoin = 'round';

  const from = pts[pts.length - 2];
  const to = pts[pts.length - 1];
  c.beginPath();
  c.moveTo(from.x * w, from.y * h);
  c.lineTo(to.x * w, to.y * h);
  c.stroke();
  c.restore();
}

// ── Text tool: select / move / edit ──
function handleTextPointerDown(pos) {
  commitTextInput();

  const hit = hitTestText(pos);
  if (hit) {
    selectedStrokeId = hit.stroke.id;
    isDraggingText = true;
    dragOffset = {
      x: pos.x - hit.stroke.position.x,
      y: pos.y - hit.stroke.position.y,
    };
    cacheBackground(hit.stroke.id);
    redrawAll();
  } else {
    deselectText();
    placeTextInput(pos);
  }
}

function onDoubleClick(e) {
  if (currentTool !== 'text') return;
  const pos = getPos(e);
  const hit = hitTestText(pos);
  if (hit) {
    editExistingText(hit.stroke);
  }
}

function hitTestText(pos) {
  const w = canvas.width, h = canvas.height;
  for (let i = strokes.length - 1; i >= 0; i--) {
    const s = strokes[i];
    if (s.type !== 'text') continue;
    const bounds = getTextBounds(s, w, h);
    const px = pos.x * w, py = pos.y * h;
    if (px >= bounds.x - 8 && px <= bounds.x + bounds.w + 8 &&
        py >= bounds.y - 8 && py <= bounds.y + bounds.h + 8) {
      return { stroke: s, index: i };
    }
  }
  return null;
}

function getTextBounds(stroke, w, h) {
  const scaledSize = stroke.fontSize * (w / 1000);
  ctx.font = `500 ${scaledSize}px "Noto Sans TC", sans-serif`;
  const lines = stroke.text.split('\n');
  const maxWidth = Math.max(...lines.map(l => ctx.measureText(l).width));
  const totalHeight = lines.length * scaledSize * 1.3;
  return {
    x: stroke.position.x * w,
    y: stroke.position.y * h,
    w: maxWidth,
    h: totalHeight,
  };
}

function deselectText() {
  if (selectedStrokeId) {
    selectedStrokeId = null;
    isDraggingText = false;
    dragOffset = null;
    redrawAll();
  }
}

function editExistingText(stroke) {
  selectedStrokeId = null;

  const rect = canvasWrap.getBoundingClientRect();
  const px = stroke.position.x * rect.width;
  const py = stroke.position.y * rect.height;

  const ta = document.createElement('textarea');
  ta.className = 'text-input-overlay';
  ta.style.left = px + 'px';
  ta.style.top = py + 'px';
  ta.style.color = stroke.color;
  ta.value = stroke.text;

  const baseFontSize = stroke.fontSize;
  ta.style.fontSize = baseFontSize + 'px';
  ta._baseFontSize = baseFontSize;
  ta._pos = stroke.position;
  ta._editingId = stroke.id;

  canvasWrap.appendChild(ta);
  ta.focus();
  ta.select();

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextInput(); }
    if (e.key === 'Escape') removeTextInput();
  });

  activeTextInput = ta;

  stroke._hidden = true;
  redrawAll();
}

// ── Text input ──
let activeTextInput = null;

function placeTextInput(pos) {
  commitTextInput();

  const rect = canvasWrap.getBoundingClientRect();
  const px = pos.x * rect.width;
  const py = pos.y * rect.height;

  const ta = document.createElement('textarea');
  ta.className = 'text-input-overlay';
  ta.style.left = px + 'px';
  ta.style.top = py + 'px';
  ta.style.color = currentColor;

  const baseFontSize = currentWidth === 2 ? 14 : currentWidth === 8 ? 28 : 20;
  ta.style.fontSize = baseFontSize + 'px';
  ta._baseFontSize = baseFontSize;
  ta._pos = pos;
  ta._editingId = null;

  canvasWrap.appendChild(ta);
  ta.focus();

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextInput(); }
    if (e.key === 'Escape') removeTextInput();
  });

  activeTextInput = ta;
}

function commitTextInput() {
  if (!activeTextInput) return false;
  const text = activeTextInput.value.trim();
  const editingId = activeTextInput._editingId;

  if (editingId) {
    const stroke = strokes.find(s => s.id === editingId);
    if (stroke) {
      stroke._hidden = false;
      if (text) {
        stroke.text = text;
        stroke.color = activeTextInput.style.color;
        stroke.fontSize = activeTextInput._baseFontSize;
        socket.emit('update-stroke', { id: editingId, updates: { text, color: stroke.color, fontSize: stroke.fontSize } });
      } else {
        strokes = strokes.filter(s => s.id !== editingId);
        socket.emit('delete-stroke', { id: editingId });
      }
    }
  } else if (text) {
    const stroke = {
      id: genId(),
      type: 'text',
      color: activeTextInput.style.color,
      text,
      position: activeTextInput._pos,
      fontSize: activeTextInput._baseFontSize,
    };
    strokes.push(stroke);
    socket.emit('stroke', stroke);
  }

  removeTextInput();
  redrawAll();
  return true;
}

function removeTextInput() {
  if (activeTextInput) {
    if (activeTextInput._editingId) {
      const stroke = strokes.find(s => s.id === activeTextInput._editingId);
      if (stroke) stroke._hidden = false;
    }
    activeTextInput.remove();
    activeTextInput = null;
    redrawAll();
  }
}

// ── Shape preview ──
function drawShapePreview(pos) {
  if (!shapeStart) return;
  const w = canvas.width, h = canvas.height;
  ctx.save();
  ctx.strokeStyle = currentColor;
  ctx.lineWidth = currentWidth * (w / 1000);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([6, 4]);

  if (currentTool === 'arrow') {
    drawArrowPath(ctx, shapeStart, pos, w, h);
  } else {
    drawShapePath(ctx, currentShape, shapeStart, pos, w, h);
  }

  ctx.setLineDash([]);
  ctx.restore();
}

// ── Draw stroke ──
function drawStroke(stroke, c) {
  if (stroke._hidden) return;
  const type = stroke.type || 'pen';
  const w = canvas.width, h = canvas.height;

  c.save();

  switch (type) {
    case 'pen':
      if (stroke.eraser) c.globalCompositeOperation = 'destination-out';
      drawFreehandPath(c, stroke, w, h);
      break;
    case 'highlighter':
      c.globalAlpha = 0.35;
      drawFreehandPath(c, stroke, w, h);
      break;
    case 'arrow':
      c.strokeStyle = stroke.color;
      c.lineWidth = stroke.width * (w / 1000);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      drawArrowPath(c, stroke.start, stroke.end, w, h);
      break;
    case 'rect':
    case 'circle':
    case 'line':
      c.strokeStyle = stroke.color;
      c.lineWidth = stroke.width * (w / 1000);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      drawShapePath(c, type, stroke.start, stroke.end, w, h);
      break;
    case 'text':
      drawTextOnCanvas(c, stroke, w, h);
      break;
    case 'stamp':
      drawStampOnCanvas(c, stroke, w, h);
      break;
  }

  c.restore();
}

function drawFreehandPath(c, stroke, w, h) {
  if (stroke.points.length < 2) return;
  c.strokeStyle = stroke.color || '#fff';
  c.lineWidth = stroke.width * (w / 1000);
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.beginPath();
  c.moveTo(stroke.points[0].x * w, stroke.points[0].y * h);
  for (let i = 1; i < stroke.points.length; i++) {
    c.lineTo(stroke.points[i].x * w, stroke.points[i].y * h);
  }
  c.stroke();
}

function drawArrowPath(c, start, end, w, h) {
  const sx = start.x * w, sy = start.y * h;
  const ex = end.x * w, ey = end.y * h;

  c.beginPath();
  c.moveTo(sx, sy);
  c.lineTo(ex, ey);
  c.stroke();

  const angle = Math.atan2(ey - sy, ex - sx);
  const headLen = Math.max(12, c.lineWidth * 4);
  c.beginPath();
  c.moveTo(ex, ey);
  c.lineTo(ex - headLen * Math.cos(angle - Math.PI / 6), ey - headLen * Math.sin(angle - Math.PI / 6));
  c.moveTo(ex, ey);
  c.lineTo(ex - headLen * Math.cos(angle + Math.PI / 6), ey - headLen * Math.sin(angle + Math.PI / 6));
  c.stroke();
}

function drawShapePath(c, shape, start, end, w, h) {
  const sx = start.x * w, sy = start.y * h;
  const ex = end.x * w, ey = end.y * h;

  switch (shape) {
    case 'rect':
      c.beginPath();
      c.rect(sx, sy, ex - sx, ey - sy);
      c.stroke();
      break;
    case 'circle': {
      const cx = (sx + ex) / 2, cy = (sy + ey) / 2;
      const rx = Math.abs(ex - sx) / 2, ry = Math.abs(ey - sy) / 2;
      c.beginPath();
      c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      c.stroke();
      break;
    }
    case 'line':
      c.beginPath();
      c.moveTo(sx, sy);
      c.lineTo(ex, ey);
      c.stroke();
      break;
  }
}

// ── Text rendering ──
function drawTextOnCanvas(c, stroke, w, h) {
  const scaledSize = stroke.fontSize * (w / 1000);
  c.font = `500 ${scaledSize}px "Noto Sans TC", sans-serif`;
  c.fillStyle = stroke.color;
  c.textBaseline = 'top';

  const lines = stroke.text.split('\n');
  const x = stroke.position.x * w;
  let y = stroke.position.y * h;
  for (const line of lines) {
    c.fillText(line, x, y);
    y += scaledSize * 1.3;
  }

  if (stroke.id === selectedStrokeId) {
    const bounds = getTextBounds(stroke, w, h);
    c.strokeStyle = '#5b6eae';
    c.lineWidth = 2;
    c.setLineDash([5, 3]);
    c.strokeRect(bounds.x - 6, bounds.y - 6, bounds.w + 12, bounds.h + 12);
    c.setLineDash([]);
  }
}

// ── Stamp rendering (canvas paths, not text) ──
function placeStamp(pos) {
  const stroke = {
    id: genId(),
    type: 'stamp',
    stamp: currentStamp,
    position: pos,
    color: currentColor,
  };
  strokes.push(stroke);
  socket.emit('stroke', stroke);
  redrawAll();
}

function drawStampOnCanvas(c, stroke, w, h) {
  const size = 40 * (w / 1000);
  const x = stroke.position.x * w;
  const y = stroke.position.y * h;
  const color = stroke.color || '#e74c3c';

  c.lineCap = 'round';
  c.lineJoin = 'round';

  switch (stroke.stamp) {
    case '✓': {
      c.strokeStyle = color;
      c.lineWidth = size * 0.16;
      c.beginPath();
      c.moveTo(x - size * 0.35, y + size * 0.02);
      c.lineTo(x - size * 0.05, y + size * 0.32);
      c.lineTo(x + size * 0.4, y - size * 0.28);
      c.stroke();
      break;
    }
    case '✗': {
      c.strokeStyle = color;
      c.lineWidth = size * 0.16;
      c.beginPath();
      c.moveTo(x - size * 0.28, y - size * 0.28);
      c.lineTo(x + size * 0.28, y + size * 0.28);
      c.moveTo(x + size * 0.28, y - size * 0.28);
      c.lineTo(x - size * 0.28, y + size * 0.28);
      c.stroke();
      break;
    }
    case '⭐': {
      c.fillStyle = color;
      c.beginPath();
      for (let i = 0; i < 10; i++) {
        const angle = (i * Math.PI) / 5 - Math.PI / 2;
        const r = (i % 2 === 0) ? size * 0.4 : size * 0.18;
        const px = x + r * Math.cos(angle);
        const py = y + r * Math.sin(angle);
        i === 0 ? c.moveTo(px, py) : c.lineTo(px, py);
      }
      c.closePath();
      c.fill();
      break;
    }
    case '❓': {
      c.fillStyle = color;
      c.font = `bold ${size}px sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('?', x, y);
      c.textAlign = 'start';
      break;
    }
  }
}

// ── Laser pointer ──
socket.on('laser-move', ({ userId, x, y }) => {
  remoteLasers.set(userId, { x, y, t: Date.now() });
});

socket.on('laser-off', ({ userId }) => {
  remoteLasers.delete(userId);
});

function startLaserLoop() {
  if (laserAnimFrame) cancelAnimationFrame(laserAnimFrame);
  function tick() {
    laserAnimFrame = requestAnimationFrame(tick);
    if (remoteLasers.size === 0) return;
    renderLasers();
  }
  tick();
}

function renderLasers() {
  const w = laserCanvas.width, h = laserCanvas.height;
  laserCtx.clearRect(0, 0, w, h);

  const now = Date.now();
  for (const [id, laser] of remoteLasers) {
    const age = now - laser.t;
    if (age > 3000) { remoteLasers.delete(id); continue; }

    const alpha = Math.max(0, 1 - age / 3000);
    const px = laser.x * w;
    const py = laser.y * h;
    const isSelf = id === '__self__';
    const radius = isSelf ? 8 : 6;

    const grad = laserCtx.createRadialGradient(px, py, 0, px, py, radius * 3);
    grad.addColorStop(0, `rgba(231, 76, 60, ${0.4 * alpha})`);
    grad.addColorStop(1, 'rgba(231, 76, 60, 0)');
    laserCtx.fillStyle = grad;
    laserCtx.beginPath();
    laserCtx.arc(px, py, radius * 3, 0, Math.PI * 2);
    laserCtx.fill();

    laserCtx.fillStyle = `rgba(231, 76, 60, ${alpha})`;
    laserCtx.beginPath();
    laserCtx.arc(px, py, radius, 0, Math.PI * 2);
    laserCtx.fill();
  }
}

// ── Redraw ──
function redrawAll() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  strokes.forEach(s => drawStroke(s, ctx));
}

// ── Socket events ──
socket.on('stroke', (stroke) => {
  strokes.push(stroke);
  drawStroke(stroke, ctx);
});

socket.on('full-redraw', (newStrokes) => {
  strokes = newStrokes;
  selectedStrokeId = null;
  redrawAll();
});

socket.on('undo-ok', (newStrokes) => {
  strokes = newStrokes;
  redrawAll();
});

socket.on('redo-ok', (newStrokes) => {
  strokes = newStrokes;
  redrawAll();
});

socket.on('update-stroke', ({ id, updates }) => {
  const stroke = strokes.find(s => s.id === id);
  if (stroke) {
    Object.assign(stroke, updates);
    redrawAll();
  }
});

socket.on('delete-stroke', ({ id }) => {
  strokes = strokes.filter(s => s.id !== id);
  if (selectedStrokeId === id) selectedStrokeId = null;
  redrawAll();
});

socket.on('teacher-disconnected', () => {
  if (role === 'student') {
    showToast('老師連線中斷，等待重連中…', 10000);
  }
});

socket.on('teacher-reconnected', () => {
  if (role === 'student') {
    showToast('老師已重新連線');
  }
});

let userList = [];

socket.on('user-list', (list) => {
  userList = list;
  $('#user-count').textContent = `${list.length} 人`;
  renderUserList();
});

function renderUserList() {
  const pop = $('#user-list-popover');
  pop.innerHTML = userList.map(u => {
    const tag = u.role === 'teacher' ? ' <span class="role-tag">老師</span>' : '';
    const name = u.name.replace(/</g, '&lt;');
    return `<div class="user-list-item">${name}${tag}</div>`;
  }).join('');
}

$('#user-count').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#user-list-popover').classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.user-count-wrap')) {
    $('#user-list-popover').classList.add('hidden');
  }
});

socket.on('room-closed', () => {
  showToast('老師已關閉房間，3 秒後返回大廳', 3000);
  setTimeout(() => backToLobby(), 3000);
});

// ── Screenshot ──
function saveScreenshot() {
  const off = document.createElement('canvas');
  off.width = canvas.width;
  off.height = canvas.height;
  const oc = off.getContext('2d');

  const bgEl = role === 'teacher' ? localVideo : remoteImg;
  if (bgEl && (bgEl.videoWidth || bgEl.naturalWidth)) {
    const mw = bgEl.videoWidth || bgEl.naturalWidth;
    const mh = bgEl.videoHeight || bgEl.naturalHeight;
    const scale = Math.min(off.width / mw, off.height / mh);
    const dw = mw * scale, dh = mh * scale;
    const dx = (off.width - dw) / 2, dy = (off.height - dh) / 2;
    oc.fillStyle = '#fff';
    oc.fillRect(0, 0, off.width, off.height);
    oc.drawImage(bgEl, dx, dy, dw, dh);
  } else {
    oc.fillStyle = '#fff';
    oc.fillRect(0, 0, off.width, off.height);
  }

  strokes.forEach(s => drawStroke(s, oc));

  off.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `liveboard-${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, 'image/png');
}

// ── Resize ──
function resizeCanvas() {
  const wrap = canvasWrap;
  const dpr = devicePixelRatio;
  canvas.width = wrap.clientWidth * dpr;
  canvas.height = wrap.clientHeight * dpr;
  canvas.style.width = wrap.clientWidth + 'px';
  canvas.style.height = wrap.clientHeight + 'px';

  laserCanvas.width = canvas.width;
  laserCanvas.height = canvas.height;
  laserCanvas.style.width = canvas.style.width;
  laserCanvas.style.height = canvas.style.height;

  redrawAll();
}

window.addEventListener('resize', debounce(resizeCanvas, 150));
