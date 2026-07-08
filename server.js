const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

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
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

io.on('connection', (socket) => {
  let currentRoom = null;
  let role = null;

  socket.on('create-room', (callback) => {
    const code = generateCode();
    rooms.set(code, {
      teacher: socket.id,
      teacherName: '老師',
      students: [],
      strokes: [],
      redoStacks: {},
    });
    currentRoom = code;
    role = 'teacher';
    socket.join(code);
    callback({ code });
    emitUserList(code);
  });

  socket.on('join-room', ({ code, name }, callback) => {
    const room = rooms.get(code);
    if (!room) return callback({ error: '房間不存在' });
    room.students.push({ id: socket.id, name: name || '匿名' });
    currentRoom = code;
    role = 'student';
    socket.join(code);
    io.to(room.teacher).emit('student-joined', { id: socket.id, name: name || '匿名' });
    callback({ ok: true, strokes: room.strokes });
    emitUserList(code);
  });

  socket.on('frame', (data, ack) => {
    if (!currentRoom || role !== 'teacher') return;
    socket.to(currentRoom).emit('frame', data);
    if (typeof ack === 'function') ack();
  });

  socket.on('stroke', (stroke) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    stroke.userId = socket.id;
    room.strokes.push(stroke);
    if (room.redoStacks[socket.id]) room.redoStacks[socket.id] = [];
    socket.to(currentRoom).emit('stroke', stroke);
  });

  socket.on('undo', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const idx = room.strokes.findLastIndex(s => s.userId === socket.id);
    if (idx !== -1) {
      const [removed] = room.strokes.splice(idx, 1);
      if (!room.redoStacks[socket.id]) room.redoStacks[socket.id] = [];
      room.redoStacks[socket.id].push(removed);
      io.to(currentRoom).emit('full-redraw', room.strokes);
    }
  });

  socket.on('redo', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const stack = room.redoStacks[socket.id];
    if (!stack || !stack.length) return;
    const stroke = stack.pop();
    room.strokes.push(stroke);
    io.to(currentRoom).emit('full-redraw', room.strokes);
  });

  socket.on('clear-all', () => {
    if (!currentRoom || role !== 'teacher') return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    room.strokes = [];
    room.redoStacks = {};
    io.to(currentRoom).emit('full-redraw', []);
  });

  socket.on('share-stopped', () => {
    if (!currentRoom || role !== 'teacher') return;
    socket.to(currentRoom).emit('share-stopped');
  });

  socket.on('laser-move', (pos) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('laser-move', { userId: socket.id, ...pos });
  });

  socket.on('update-stroke', ({ id, updates }) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const stroke = room.strokes.find(s => s.id === id);
    if (!stroke) return;
    if (stroke.userId !== socket.id && socket.id !== room.teacher) return;
    Object.assign(stroke, updates);
    socket.to(currentRoom).emit('update-stroke', { id, updates });
  });

  socket.on('delete-stroke', ({ id }) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const idx = room.strokes.findIndex(s => s.id === id);
    if (idx === -1) return;
    const stroke = room.strokes[idx];
    if (stroke.userId !== socket.id && socket.id !== room.teacher) return;
    room.strokes.splice(idx, 1);
    io.to(currentRoom).emit('delete-stroke', { id });
  });

  socket.on('laser-off', () => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('laser-off', { userId: socket.id });
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    if (role === 'teacher') {
      io.to(currentRoom).emit('room-closed');
      rooms.delete(currentRoom);
    } else {
      room.students = room.students.filter(s => s.id !== socket.id);
      delete room.redoStacks[socket.id];
      emitUserList(currentRoom);
      io.to(room.teacher).emit('student-left', { id: socket.id });
      io.to(currentRoom).emit('laser-off', { userId: socket.id });
    }
  });
});

const PORT = process.env.PORT || 3030;
server.listen(PORT, () => {
  console.log(`LiveBoard running on http://localhost:${PORT}`);
});
