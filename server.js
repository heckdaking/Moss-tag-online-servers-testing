const express = require('express');
const { WebSocketServer } = require('ws');
const app = express();
app.use(express.static('public'));
const server = app.listen(process.env.PORT || 3000);
const wss = new WebSocketServer({ server, maxPayload: 1024 });
let nextId = 1;
const send = (room, from, msg) => {
  for (const c of wss.clients)
    if (c !== from && c.room === room && c.readyState === 1) c.send(msg);
};
wss.on('connection', (ws, req) => {
  const room = new URL(req.url, 'http://x').searchParams.get('room');
  if (!['1', '2', '3'].includes(room)) return ws.close();
  ws.room = room;
  ws.id = nextId++;
  ws.on('error', () => {});
  ws.on('message', data => {
    try {
      send(room, ws, JSON.stringify({ ...JSON.parse(data), id: ws.id, bye: false }));
    } catch {}
  });
  ws.on('close', () => send(room, ws, JSON.stringify({ id: ws.id, bye: true })));
});
