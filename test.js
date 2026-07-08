const { io } = require('socket.io-client');

const URL = 'http://localhost:3030';
let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.log(`  ✗ ${msg}`); }
}

async function run() {
  console.log('\n=== Puzzle Collab Test ===\n');

  // 1. Teacher creates room
  console.log('[ Room creation ]');
  const teacher = io(URL, { transports: ['polling', 'websocket'] });
  await new Promise(r => teacher.on('connect', r));
  assert(teacher.connected, 'Teacher connected');

  const room = await new Promise(r => teacher.emit('create-room', r));
  assert(room.code && room.code.length === 4, `Room created: ${room.code}`);

  // 2. Student joins
  console.log('\n[ Student join ]');
  const student = io(URL, { transports: ['polling', 'websocket'] });
  await new Promise(r => student.on('connect', r));
  assert(student.connected, 'Student connected');

  const studentJoinedPromise = new Promise(r => teacher.on('student-joined', r));
  const joinRes = await new Promise(r =>
    student.emit('join-room', { code: room.code, name: 'TestStudent' }, r)
  );
  assert(joinRes.ok, 'Student joined room');
  const joined = await studentJoinedPromise;
  assert(joined.name === 'TestStudent', `Teacher notified: ${joined.name}`);

  // 3. Invalid room code
  console.log('\n[ Error handling ]');
  const student2 = io(URL, { transports: ['polling', 'websocket'] });
  await new Promise(r => student2.on('connect', r));
  const badJoin = await new Promise(r =>
    student2.emit('join-room', { code: '0000', name: 'Bad' }, r)
  );
  assert(badJoin.error === '房間不存在', 'Bad room code rejected');
  student2.disconnect();

  // 4. Drawing sync
  console.log('\n[ Drawing sync ]');
  const strokeData = {
    color: '#e74c3c',
    width: 4,
    eraser: false,
    points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }]
  };

  const strokeReceivedPromise = new Promise(r => student.on('stroke', r));
  teacher.emit('stroke', strokeData);
  const received = await strokeReceivedPromise;
  assert(received.color === '#e74c3c', 'Student received stroke color');
  assert(received.points.length === 2, 'Student received stroke points');

  // 5. Student draws back
  console.log('\n[ Reverse sync ]');
  const reverseStroke = {
    color: '#2ecc71',
    width: 2,
    eraser: false,
    points: [{ x: 0.5, y: 0.5 }, { x: 0.7, y: 0.8 }]
  };
  const reversePromise = new Promise(r => teacher.on('stroke', r));
  student.emit('stroke', reverseStroke);
  const rev = await reversePromise;
  assert(rev.color === '#2ecc71', 'Teacher received student stroke');

  // 6. Undo
  console.log('\n[ Undo ]');
  const undoPromise = new Promise(r => teacher.once('full-redraw', r));
  const undoStudentDrain = new Promise(r => student.once('full-redraw', r));
  teacher.emit('undo');
  const afterUndo = await undoPromise;
  await undoStudentDrain;
  assert(afterUndo.length === 1, `Undo: ${afterUndo.length} stroke(s) remain`);

  // 7. Clear all (teacher only)
  console.log('\n[ Clear all ]');
  const clearPromise = new Promise(r => student.once('full-redraw', r));
  teacher.emit('clear-all');
  const afterClear = await clearPromise;
  assert(afterClear.length === 0, 'Clear all: 0 strokes');

  // 8. User count
  console.log('\n[ User count ]');
  const countPromise = new Promise(r => student.on('user-count', r));
  const student3 = io(URL, { transports: ['polling', 'websocket'] });
  await new Promise(r => student3.on('connect', r));
  await new Promise(r => student3.emit('join-room', { code: room.code, name: 'S3' }, r));
  const count = await countPromise;
  assert(count === 3, `User count: ${count}`);

  // 9. Disconnect
  console.log('\n[ Disconnect ]');
  const leftPromise = new Promise(r => teacher.on('student-left', r));
  student3.disconnect();
  const left = await leftPromise;
  assert(left.id, 'Teacher notified of student leaving');

  // Done
  teacher.disconnect();
  student.disconnect();

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });
