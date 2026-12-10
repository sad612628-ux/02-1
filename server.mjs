import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocket, WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const WIDTH = 1000;
const HEIGHT = 600;
const rooms = new Map();
const peers = new Map();
const weaponSpecs = {
  laser: { cooldown: 0.2, damage: 1, speed: 650, count: 1, spread: 0, color: '#71f1ff', radius: 3 },
  rapid: { cooldown: 0.085, damage: 0.65, speed: 620, count: 1, spread: 0, color: '#b0ff80', radius: 2.5 },
  spread: { cooldown: 0.38, damage: 0.8, speed: 520, count: 3, spread: 0.2, color: '#ffc86d', radius: 3 },
  cannon: { cooldown: 0.58, damage: 3, speed: 405, count: 1, spread: 0, color: '#ff82be', radius: 6 }
};
const weaponNames = { laser: '雷射', rapid: '連射砲', spread: '散射砲', cannon: '重砲' };

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}
function makeRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join(''); } while (rooms.has(code));
  return code;
}
function newRoom(code) {
  return { code, players: new Map(), enemies: [], bullets: [], pickups: [], score: 0, elapsed: 0, spawnIn: 0.7, pickupIn: 8, enemyId: 0, bulletId: 0, pickupId: 0, status: 'playing', lastBroadcast: 0 };
}
function makePlayer(id, name, index) {
  return {
    id, name: String(name || '飛行員').replace(/[<>]/g, '').slice(0, 16) || '飛行員',
    x: 400 + index * 65, y: 500, angle: -Math.PI / 2, lives: 3, active: true,
    invuln: 1.5, respawn: 0, cooldown: 0, mx: 0, my: 0, fire: false,
    weapon: 'laser', inventory: ['laser'], personalScore: 0
  };
}
function publicPlayer(p) {
  return { id: p.id, name: p.name, x: p.x, y: p.y, angle: p.angle, lives: p.lives, active: p.active, weapon: p.weapon, inventory: p.inventory, score: p.personalScore };
}
function snapshot(room) {
  return {
    type: 'snapshot', roomId: room.code, status: room.status, score: room.score,
    wave: Math.floor(room.elapsed / 22) + 1,
    players: [...room.players.values()].map(publicPlayer),
    enemies: room.enemies.map(e => ({ id: e.id, x: e.x, y: e.y, r: e.r, hp: e.hp, maxHp: e.maxHp, type: e.type, color: e.color })),
    bullets: room.bullets.map(b => ({ x: b.x, y: b.y, r: b.r, color: b.color, owner: b.owner })),
    pickups: room.pickups.map(p => ({ id: p.id, x: p.x, y: p.y, weapon: p.weapon, name: weaponNames[p.weapon], color: weaponSpecs[p.weapon].color, icon: p.icon }))
  };
}
function broadcast(room) {
  const data = JSON.stringify(snapshot(room));
  for (const p of room.players.values()) if (p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
}
function addPlayer(ws, room, name) {
  const id = crypto.randomUUID();
  const p = makePlayer(id, name, room.players.size);
  p.ws = ws;
  room.players.set(id, p);
  peers.set(ws, { room, player: p });
  send(ws, { type: 'joined', roomId: room.code, playerId: id, players: room.players.size });
  broadcast(room);
}
function spawnEnemy(room) {
  const roll = Math.random();
  const type = roll < 0.68 ? 'scout' : roll < 0.91 ? 'zigzag' : 'tank';
  const config = type === 'scout'
    ? { r: 12, hp: 1, speed: 82 + Math.random() * 26, color: '#ff638e', points: 100 }
    : type === 'zigzag'
      ? { r: 14, hp: 2, speed: 60 + Math.random() * 20, color: '#c17cff', points: 180 }
      : { r: 20, hp: 4, speed: 38 + Math.random() * 15, color: '#ffad62', points: 350 };
  room.enemies.push({ id: ++room.enemyId, x: 30 + Math.random() * (WIDTH - 60), y: -25, ...config, maxHp: config.hp, type, phase: Math.random() * 8, shoot: 1.7 + Math.random() * 1.8 });
}
function fireWeapon(room, p) {
  const spec = weaponSpecs[p.weapon] || weaponSpecs.laser;
  const base = p.angle;
  for (let i = 0; i < spec.count; i++) {
    const angle = base + (i - (spec.count - 1) / 2) * spec.spread;
    room.bullets.push({ id: ++room.bulletId, x: p.x + Math.cos(angle) * 18, y: p.y + Math.sin(angle) * 18, vx: Math.cos(angle) * spec.speed, vy: Math.sin(angle) * spec.speed, r: spec.radius, damage: spec.damage, color: spec.color, owner: p.id, life: 1.7 });
  }
}
function damagePlayer(room, p) {
  if (!p.active || p.invuln > 0 || p.lives <= 0) return;
  p.lives--;
  p.invuln = 1.25;
  p.fire = false;
  if (p.lives > 0) { p.active = false; p.respawn = 1.4; p.x = 100 + Math.random() * 800; p.y = 500; }
  if ([...room.players.values()].every(player => player.lives <= 0)) room.status = 'over';
}
function collectPickup(room, p, pickup) {
  if (!p.inventory.includes(pickup.weapon)) p.inventory.push(pickup.weapon);
  p.weapon = pickup.weapon;
  room.pickups = room.pickups.filter(x => x.id !== pickup.id);
}
function tickRoom(room, dt) {
  if (room.status !== 'playing') return;
  room.elapsed += dt;
  const wave = Math.floor(room.elapsed / 22) + 1;
  room.spawnIn -= dt;
  if (room.spawnIn <= 0 && room.enemies.length < 38) {
    spawnEnemy(room);
    const interval = Math.max(0.36, 1.05 - wave * 0.045);
    room.spawnIn = interval * (0.65 + Math.random() * 0.6);
  }
  room.pickupIn -= dt;
  if (room.pickupIn <= 0 && room.pickups.length < 3) {
    const weapon = ['rapid', 'spread', 'cannon'][Math.floor(Math.random() * 3)];
    room.pickups.push({ id: ++room.pickupId, x: 65 + Math.random() * (WIDTH - 130), y: 95 + Math.random() * 360, weapon, icon: weapon === 'rapid' ? '»' : weapon === 'spread' ? '✣' : '◆' });
    room.pickupIn = 11 + Math.random() * 7;
  }

  const activePlayers = [...room.players.values()].filter(p => p.lives > 0);
  for (const p of room.players.values()) {
    p.invuln = Math.max(0, p.invuln - dt);
    p.cooldown = Math.max(0, p.cooldown - dt);
    if (!p.active && p.lives > 0) {
      p.respawn -= dt;
      if (p.respawn <= 0) { p.active = true; p.invuln = 1.5; }
      continue;
    }
    if (!p.active) continue;
    const length = Math.hypot(p.mx, p.my) || 1;
    p.x = Math.max(20, Math.min(WIDTH - 20, p.x + (p.mx / length) * 235 * dt));
    p.y = Math.max(25, Math.min(HEIGHT - 25, p.y + (p.my / length) * 235 * dt));
    if (p.fire && p.cooldown <= 0) {
      const spec = weaponSpecs[p.weapon] || weaponSpecs.laser;
      fireWeapon(room, p); p.cooldown = spec.cooldown;
    }
  }
  for (const e of room.enemies) {
    e.phase += dt; e.y += e.speed * dt;
    if (e.type === 'zigzag') e.x += Math.sin(e.phase * 2.2) * 76 * dt;
    else if (e.type === 'scout') e.x += Math.sin(e.phase * 1.2) * 20 * dt;
    e.x = Math.max(e.r, Math.min(WIDTH - e.r, e.x));
    e.shoot -= dt;
    if (e.shoot <= 0 && e.y > 20 && e.y < HEIGHT * 0.8 && activePlayers.length) {
      const targets = activePlayers.filter(p => p.active);
      if (targets.length) {
        const target = targets[Math.floor(Math.random() * targets.length)];
        const angle = Math.atan2(target.y - e.y, target.x - e.x);
        room.bullets.push({ id: ++room.bulletId, x: e.x, y: e.y + e.r, vx: Math.cos(angle) * 150, vy: Math.sin(angle) * 150, r: 4, damage: 0, color: '#ff7198', owner: 'enemy', life: 4 });
      }
      e.shoot = 2.2 + Math.random() * 1.6;
    }
  }
  for (const b of room.bullets) { b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt; }
  room.bullets = room.bullets.filter(b => b.life > 0 && b.x > -25 && b.x < WIDTH + 25 && b.y > -25 && b.y < HEIGHT + 25);

  for (let i = room.bullets.length - 1; i >= 0; i--) {
    const b = room.bullets[i];
    if (b.owner === 'enemy') {
      for (const p of room.players.values()) if (p.active && Math.hypot(p.x - b.x, p.y - b.y) < 17 + b.r) { damagePlayer(room, p); b.life = -1; break; }
      continue;
    }
    for (let j = room.enemies.length - 1; j >= 0; j--) {
      const e = room.enemies[j];
      if (Math.hypot(e.x - b.x, e.y - b.y) < e.r + b.r) {
        e.hp -= b.damage; b.life = -1;
        if (e.hp <= 0) {
          room.enemies.splice(j, 1); room.score += e.points;
          const owner = room.players.get(b.owner); if (owner) owner.personalScore += e.points;
        }
        break;
      }
    }
  }
  room.bullets = room.bullets.filter(b => b.life > 0);
  for (let i = room.enemies.length - 1; i >= 0; i--) {
    const e = room.enemies[i];
    if (e.y > HEIGHT + 24) { room.enemies.splice(i, 1); const target = activePlayers.find(p => p.active); if (target) damagePlayer(room, target); continue; }
    for (const p of room.players.values()) if (p.active && Math.hypot(p.x - e.x, p.y - e.y) < 15 + e.r) { room.enemies.splice(i, 1); damagePlayer(room, p); break; }
  }
  for (const p of room.players.values()) if (p.active) for (const pickup of [...room.pickups]) if (Math.hypot(p.x - pickup.x, p.y - pickup.y) < 26) collectPickup(room, p, pickup);
  if (room.players.size && [...room.players.values()].every(p => p.lives <= 0)) room.status = 'over';
}

function handleMessage(ws, input) {
  if (!input || typeof input !== 'object') return;
  const link = peers.get(ws);
  if (input.type === 'create') {
    if (link) return;
    const room = newRoom(makeRoomCode()); rooms.set(room.code, room); addPlayer(ws, room, input.name); return;
  }
  if (input.type === 'join') {
    if (link) return;
    const code = String(input.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const room = rooms.get(code);
    if (!room) { send(ws, { type: 'error', message: '找不到這個房間，請確認房號。' }); return; }
    if (room.status === 'over') { send(ws, { type: 'error', message: '這場遊戲已結束，請建立新房間。' }); return; }
    if (room.players.size >= 4) { send(ws, { type: 'error', message: '房間已滿，最多 4 位飛行員。' }); return; }
    addPlayer(ws, room, input.name); return;
  }
  if (!link) return;
  const p = link.player;
  if (input.type === 'input') {
    p.mx = Number.isFinite(input.mx) ? Math.max(-1, Math.min(1, input.mx)) : 0;
    p.my = Number.isFinite(input.my) ? Math.max(-1, Math.min(1, input.my)) : 0;
    p.angle = Number.isFinite(input.angle) ? input.angle : p.angle;
    p.fire = Boolean(input.fire);
  } else if (input.type === 'switch') {
    if (p.inventory.length > 1) { const i = p.inventory.indexOf(p.weapon); p.weapon = p.inventory[(i + 1) % p.inventory.length]; }
  }
}

const httpServer = createServer(async (req, res) => {
  const pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  if (pathname !== '/' && pathname !== '/index.html') { res.writeHead(404); res.end('Not found'); return; }
  try {
    const html = await readFile(new URL('./index.html', import.meta.url));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html);
  } catch { res.writeHead(500); res.end('Unable to load the game page.'); }
});
const wss = new WebSocketServer({ server: httpServer, maxPayload: 16 * 1024 });
wss.on('connection', ws => {
  ws.on('message', data => { try { handleMessage(ws, JSON.parse(data.toString())); } catch { send(ws, { type: 'error', message: '收到無效的遊戲資料。' }); } });
  ws.on('close', () => {
    const link = peers.get(ws); if (!link) return;
    const { room, player } = link; room.players.delete(player.id); peers.delete(ws);
    if (!room.players.size) rooms.delete(room.code); else broadcast(room);
  });
  ws.on('error', () => {});
});

setInterval(() => {
  const dt = 0.05;
  for (const room of rooms.values()) { tickRoom(room, dt); broadcast(room); }
}, 50);

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Orbital Defense is ready at http://localhost:${PORT}`);
});
