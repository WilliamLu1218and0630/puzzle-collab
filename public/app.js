const socket = io({ transports: ['polling', 'websocket'] });

// --- Connection status ---
const connStatus = document.getElementById('conn-status');

socket.on('connect', () => {
  if (connStatus) {
    connStatus.textContent = '已連線 ✓';
    connStatus.className = 'conn-status ok';
  }
  document.getElementById('btn-create').disabled = false;
  document.getElementById('btn-join').disabled = false;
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

// --- State ---
let role = null;
let roomCode = null;
let currentColor = '#e74c3c';
let currentWidth = 4;
let currentTool = 'pen';
let strokes = [];
let currentStroke = null;
let isDrawing = false;

// Frame relay
let localStream = null;
let frameInterval = null;
let framePending = false;
const FRAME_FPS = 3;

// --- DOM ---
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const lobby = $('#lobby');
const room = $('#room');
const canvas = $('#draw-canvas');
const ctx = canvas.getContext('2d');
const localVideo = $('#local-video');
const remoteImg = $('#remote-img');
const waiting = $('#waiting');

// --- Lobby ---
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
}

// --- Toolbar ---
$$('.tool-btn[data-tool]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool;
    if (tool === 'undo') return socket.emit('undo');
    if (tool === 'clear') return socket.emit('clear-all');
    currentTool = tool;
    $$('.tool-btn[data-tool="pen"], .tool-btn[data-tool="eraser"]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

$$('.color-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentColor = btn.dataset.color;
    $$('.color-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTool = 'pen';
    $$('.tool-btn[data-tool]').forEach(b => b.classList.remove('active'));
    $('.tool-btn[data-tool="pen"]').classList.add('active');
  });
});

$$('.size-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentWidth = parseInt(btn.dataset.size);
    $$('.size-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

// --- Screen share + frame relay (teacher) ---
$('#btn-share').addEventListener('click', async () => {
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'always' },
      audio: false
    });
    localVideo.srcObject = localStream;
    $('#btn-share').textContent = '分享中';
    $('#btn-share').disabled = true;

    localStream.getVideoTracks()[0].addEventListener('ended', () => {
      stopSharing();
    });

    startFrameRelay();
  } catch (e) {
    console.log('Screen share cancelled');
  }
});

function startFrameRelay() {
  const offscreen = document.createElement('canvas');
  const offCtx = offscreen.getContext('2d');

  frameInterval = setInterval(() => {
    if (!localStream || !localVideo.videoWidth || framePending) return;
    offscreen.width = Math.min(localVideo.videoWidth, 1280);
    offscreen.height = Math.round(offscreen.width * localVideo.videoHeight / localVideo.videoWidth);
    offCtx.drawImage(localVideo, 0, 0, offscreen.width, offscreen.height);
    offscreen.toBlob((blob) => {
      if (!blob) return;
      framePending = true;
      socket.emit('frame', blob, () => { framePending = false; });
      setTimeout(() => { framePending = false; }, 2000);
    }, 'image/jpeg', 0.5);
  }, 1000 / FRAME_FPS);
}

function stopSharing() {
  if (frameInterval) { clearInterval(frameInterval); frameInterval = null; }
  localStream = null;
  localVideo.srcObject = null;
  $('#btn-share').textContent = '分享畫面';
  $('#btn-share').disabled = false;
}

// --- Receive frames (student) ---
let prevBlobUrl = null;

socket.on('frame', (data) => {
  if (role !== 'student') return;
  if (prevBlobUrl) URL.revokeObjectURL(prevBlobUrl);
  const blob = new Blob([data], { type: 'image/jpeg' });
  prevBlobUrl = URL.createObjectURL(blob);
  remoteImg.src = prevBlobUrl;
  waiting.classList.add('hidden');
});

// --- Drawing ---
function getPos(e) {
  const rect = canvas.getBoundingClientRect();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height
  };
}

canvas.addEventListener('mousedown', startStroke);
canvas.addEventListener('mousemove', moveStroke);
canvas.addEventListener('mouseup', endStroke);
canvas.addEventListener('mouseleave', endStroke);
canvas.addEventListener('touchstart', (e) => { e.preventDefault(); startStroke(e); }, { passive: false });
canvas.addEventListener('touchmove', (e) => { e.preventDefault(); moveStroke(e); }, { passive: false });
canvas.addEventListener('touchend', endStroke);

function startStroke(e) {
  isDrawing = true;
  const pos = getPos(e);
  currentStroke = {
    color: currentTool === 'eraser' ? null : currentColor,
    width: currentTool === 'eraser' ? currentWidth * 4 : currentWidth,
    eraser: currentTool === 'eraser',
    points: [pos]
  };
}

function moveStroke(e) {
  if (!isDrawing || !currentStroke) return;
  const pos = getPos(e);
  currentStroke.points.push(pos);
  redrawAll();
  drawStroke(currentStroke);
}

function endStroke() {
  if (!isDrawing || !currentStroke) return;
  isDrawing = false;
  if (currentStroke.points.length > 1) {
    strokes.push(currentStroke);
    socket.emit('stroke', currentStroke);
  }
  currentStroke = null;
  redrawAll();
}

function drawStroke(stroke) {
  if (stroke.points.length < 2) return;
  const w = canvas.width;
  const h = canvas.height;

  ctx.save();
  if (stroke.eraser) {
    ctx.globalCompositeOperation = 'destination-out';
  }
  ctx.strokeStyle = stroke.color || '#fff';
  ctx.lineWidth = stroke.width * (w / 1000);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(stroke.points[0].x * w, stroke.points[0].y * h);
  for (let i = 1; i < stroke.points.length; i++) {
    ctx.lineTo(stroke.points[i].x * w, stroke.points[i].y * h);
  }
  ctx.stroke();
  ctx.restore();
}

function redrawAll() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  strokes.forEach(drawStroke);
}

// --- Socket events ---
socket.on('stroke', (stroke) => {
  strokes.push(stroke);
  redrawAll();
});

socket.on('full-redraw', (newStrokes) => {
  strokes = newStrokes;
  redrawAll();
});

socket.on('user-count', (count) => {
  $('#user-count').textContent = `${count} 人`;
});

socket.on('room-closed', () => {
  alert('老師已關閉房間');
  location.reload();
});

// --- Resize ---
function resizeCanvas() {
  const wrap = $('#canvas-wrap');
  canvas.width = wrap.clientWidth * devicePixelRatio;
  canvas.height = wrap.clientHeight * devicePixelRatio;
  canvas.style.width = wrap.clientWidth + 'px';
  canvas.style.height = wrap.clientHeight + 'px';
  redrawAll();
}

window.addEventListener('resize', resizeCanvas);
