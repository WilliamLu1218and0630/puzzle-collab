const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const MAX_STROKES = 500;
const MAX_POINTS_PER_STROKE = 5000;
const TEACHER_GRACE_MS = 30000;
const ALLOWED_STROKE_UPDATES = new Set(['position', 'text', 'color', 'fontSize', 'width', 'start', 'end']);

function emitUserList(code) {
  const room = rooms.get(code);
  if (!room) return;
  const list = [
    { name: room.teacherName, role: 'teacher' },
    ...room.students.map(s => ({ name: s.name, role: 'student' })),
  ];
  io.to(code).emit('user-list', list);
}

function generateCode() {
  if (rooms.size >= 8000) return null;
  let code, attempts = 0;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
    if (++attempts > 100) return null;
  } while (rooms.has(code));
  return code;
}

io.on('connection', (socket) => {
  let currentRoom = null;
  let role = null;

  socket.on('create-room', (callback) => {
    try {
      if (typeof callback !== 'function') return;
      const code = generateCode();
      if (!code) return callback({ error: '伺服器已滿，請稍後再試' });
      rooms.set(code, {
        teacher: socket.id,
        teacherName: '老師',
        students: [],
        strokes: [],
        redoStacks: {},
        graceTimer: null,
      });
      currentRoom = code;
      role = 'teacher';
      socket.join(code);
      callback({ code });
      emitUserList(code);
    } catch (e) { console.error('create-room error:', e); }
  });

  socket.on('join-room', ({ code, name }, callback) => {
    try {
      if (typeof callback !== 'function') return;
      const room = rooms.get(code);
      if (!room) return callback({ error: '房間不存在' });
      room.students.push({ id: socket.id, name: name || '匿名' });
      currentRoom = code;
      role = 'student';
      socket.join(code);
      io.to(room.teacher).emit('student-joined', { id: socket.id, name: name || '匿名' });
      callback({ ok: true, strokes: room.strokes });
      emitUserList(code);
    } catch (e) { console.error('join-room error:', e); }
  });

  socket.on('rejoin', ({ code, prevRole }, callback) => {
    try {
      if (typeof callback !== 'function') return;
      const room = rooms.get(code);
      if (!room) return callback({ error: '房間已不存在' });

      if (prevRole === 'teacher') {
        if (room.graceTimer) { clearTimeout(room.graceTimer); room.graceTimer = null; }
        room.teacher = socket.id;
        currentRoom = code;
        role = 'teacher';
        socket.join(code);
        socket.to(code).emit('teacher-reconnected');
        callback({ ok: true, role: 'teacher', strokes: room.strokes });
        emitUserList(code);
      } else {
        room.students = room.students.filter(s => s.id !== socket.id);
        room.students.push({ id: socket.id, name: '重連用戶' });
        currentRoom = code;
        role = 'student';
        socket.join(code);
        callback({ ok: true, role: 'student', strokes: room.strokes });
        emitUserList(code);
      }
    } catch (e) { console.error('rejoin error:', e); }
  });

  socket.on('frame', (data, ack) => {
    try {
      if (!currentRoom || role !== 'teacher') return;
      socket.to(currentRoom).emit('frame', data);
      if (typeof ack === 'function') ack();
    } catch (e) { console.error('frame error:', e); }
  });

  socket.on('stroke', (stroke) => {
    try {
      if (!currentRoom) return;
      const room = rooms.get(currentRoom);
      if (!room) return;
      if (!stroke || typeof stroke !== 'object') return;
      if (Array.isArray(stroke.points) && stroke.points.length > MAX_POINTS_PER_STROKE) {
        stroke.points = stroke.points.slice(0, MAX_POINTS_PER_STROKE);
      }
      if (room.strokes.length >= MAX_STROKES) {
        room.strokes.splice(0, 50);
      }
      stroke.userId = socket.id;
      room.strokes.push(stroke);
      if (room.redoStacks[socket.id]) room.redoStacks[socket.id] = [];
      socket.to(currentRoom).emit('stroke', stroke);
    } catch (e) { console.error('stroke error:', e); }
  });

  let lastUndoRedoTime = 0;
  const UNDO_REDO_COOLDOWN = 150;

  socket.on('undo', () => {
    try {
      if (!currentRoom) return;
      const now = Date.now();
      if (now - lastUndoRedoTime < UNDO_REDO_COOLDOWN) return;
      lastUndoRedoTime = now;
      const room = rooms.get(currentRoom);
      if (!room) return;
      const idx = room.strokes.findLastIndex(s => s.userId === socket.id);
      if (idx !== -1) {
        const [removed] = room.strokes.splice(idx, 1);
        if (!room.redoStacks[socket.id]) room.redoStacks[socket.id] = [];
        room.redoStacks[socket.id].push(removed);
        socket.to(currentRoom).emit('full-redraw', room.strokes);
        socket.emit('undo-ok', room.strokes);
      }
    } catch (e) { console.error('undo error:', e); }
  });

  socket.on('redo', () => {
    try {
      if (!currentRoom) return;
      const now = Date.now();
      if (now - lastUndoRedoTime < UNDO_REDO_COOLDOWN) return;
      lastUndoRedoTime = now;
      const room = rooms.get(currentRoom);
      if (!room) return;
      const stack = room.redoStacks[socket.id];
      if (!stack || !stack.length) return;
      const stroke = stack.pop();
      room.strokes.push(stroke);
      socket.to(currentRoom).emit('full-redraw', room.strokes);
      socket.emit('redo-ok', room.strokes);
    } catch (e) { console.error('redo error:', e); }
  });

  socket.on('clear-all', () => {
    try {
      if (!currentRoom || role !== 'teacher') return;
      const room = rooms.get(currentRoom);
      if (!room) return;
      room.strokes = [];
      room.redoStacks = {};
      io.to(currentRoom).emit('full-redraw', []);
    } catch (e) { console.error('clear-all error:', e); }
  });

  socket.on('share-stopped', () => {
    try {
      if (!currentRoom || role !== 'teacher') return;
      socket.to(currentRoom).emit('share-stopped');
    } catch (e) { console.error('share-stopped error:', e); }
  });

  socket.on('laser-move', (pos) => {
    try {
      if (!currentRoom) return;
      if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
      socket.to(currentRoom).emit('laser-move', { userId: socket.id, x: pos.x, y: pos.y });
    } catch (e) { console.error('laser-move error:', e); }
  });

  socket.on('update-stroke', ({ id, updates }) => {
    try {
      if (!currentRoom) return;
      const room = rooms.get(currentRoom);
      if (!room) return;
      const stroke = room.strokes.find(s => s.id === id);
      if (!stroke) return;
      if (stroke.userId !== socket.id && socket.id !== room.teacher) return;
      const safeUpdates = {};
      for (const key of Object.keys(updates)) {
        if (ALLOWED_STROKE_UPDATES.has(key)) safeUpdates[key] = updates[key];
      }
      Object.assign(stroke, safeUpdates);
      socket.to(currentRoom).emit('update-stroke', { id, updates: safeUpdates });
    } catch (e) { console.error('update-stroke error:', e); }
  });

  socket.on('delete-stroke', ({ id }) => {
    try {
      if (!currentRoom) return;
      const room = rooms.get(currentRoom);
      if (!room) return;
      const idx = room.strokes.findIndex(s => s.id === id);
      if (idx === -1) return;
      const stroke = room.strokes[idx];
      if (stroke.userId !== socket.id && socket.id !== room.teacher) return;
      room.strokes.splice(idx, 1);
      io.to(currentRoom).emit('delete-stroke', { id });
    } catch (e) { console.error('delete-stroke error:', e); }
  });

  socket.on('laser-off', () => {
    try {
      if (!currentRoom) return;
      socket.to(currentRoom).emit('laser-off', { userId: socket.id });
    } catch (e) { console.error('laser-off error:', e); }
  });

  socket.on('disconnect', () => {
    try {
      if (!currentRoom) return;
      const room = rooms.get(currentRoom);
      if (!room) return;
      const roomCode = currentRoom;

      if (role === 'teacher') {
        socket.to(roomCode).emit('teacher-disconnected');
        room.graceTimer = setTimeout(() => {
          io.to(roomCode).emit('room-closed');
          rooms.delete(roomCode);
        }, TEACHER_GRACE_MS);
      } else {
        room.students = room.students.filter(s => s.id !== socket.id);
        delete room.redoStacks[socket.id];
        emitUserList(roomCode);
        io.to(room.teacher).emit('student-left', { id: socket.id });
        io.to(roomCode).emit('laser-off', { userId: socket.id });
      }
    } catch (e) { console.error('disconnect error:', e); }
  });
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

const PORT = process.env.PORT || 3030;
server.listen(PORT, () => {
  console.log(`LiveBoard running on http://localhost:${PORT}`);
});
