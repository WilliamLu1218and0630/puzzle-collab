const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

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
    rooms.set(code, { teacher: socket.id, students: [], strokes: [] });
    currentRoom = code;
    role = 'teacher';
    socket.join(code);
    callback({ code });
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
    io.to(code).emit('user-count', room.students.length + 1);
  });

  // Frame relay (teacher → students)
  socket.on('frame', (data, ack) => {
    if (!currentRoom || role !== 'teacher') return;
    socket.to(currentRoom).emit('frame', data);
    if (typeof ack === 'function') ack();
  });

  // Drawing
  socket.on('stroke', (stroke) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    stroke.userId = socket.id;
    room.strokes.push(stroke);
    socket.to(currentRoom).emit('stroke', stroke);
  });

  socket.on('undo', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const idx = room.strokes.findLastIndex(s => s.userId === socket.id);
    if (idx !== -1) {
      room.strokes.splice(idx, 1);
      io.to(currentRoom).emit('full-redraw', room.strokes);
    }
  });

  socket.on('clear-all', () => {
    if (!currentRoom || role !== 'teacher') return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    room.strokes = [];
    io.to(currentRoom).emit('full-redraw', []);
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
      io.to(currentRoom).emit('user-count', room.students.length + 1);
      io.to(room.teacher).emit('student-left', { id: socket.id });
    }
  });
});

const PORT = process.env.PORT || 3030;
server.listen(PORT, () => {
  console.log(`Puzzle Collab running on http://localhost:${PORT}`);
});
