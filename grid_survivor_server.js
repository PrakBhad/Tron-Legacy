const { WebSocketServer, WebSocket } = require('ws');
const http = require('http');
const server = http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.end('GRID//SURVIVOR multiplayer relay online');});
const wss = new WebSocketServer({server});
const rooms = new Map(); const clients = new Map();
const colors = [0,1,2,3,4,5,6,7];
function code(){let s='';do{s=Math.random().toString(36).slice(2,8).toUpperCase();}while(rooms.has(s));return s;}
function send(ws,o){if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(o));}
function broadcast(room,o){for(const p of room.players.values())send(p.ws,o);}
function roster(room){return [...room.players.values()].map(p=>({id:p.id,name:p.name,spawn:p.spawn}));}
function spawn(i){const slots=[[-48,-48,0,[0,0,-1]],[0,-48,1,[1,0,0]],[48,-48,2,[0,0,1]],[-48,0,0,[-1,0,0]],[48,0,1,[0,0,-1]],[-48,48,2,[1,0,0]],[0,48,0,[0,0,1]],[48,48,1,[-1,0,0]]];const [x,z,layer,dir]=slots[i];return{x,z,layer,dir,y:layer*10-.05};}
function leave(ws){const p=clients.get(ws);if(!p)return;const r=rooms.get(p.room);clients.delete(ws);if(!r)return;r.players.delete(p.id);r.states.delete(p.id);if(!r.players.size){rooms.delete(p.room);return;}if(r.hostId===p.id)r.hostId=r.players.keys().next().value;broadcast(r,{type:'roster',players:roster(r)});broadcast(r,{type:'left',id:p.id});}
wss.on('connection',ws=>{const id=Math.random().toString(36).slice(2,11);clients.set(ws,{id});send(ws,{type:'welcome',id});ws.on('message',raw=>{let m;try{m=JSON.parse(raw)}catch{return;}const p=clients.get(ws);if(!p)return;
 if(m.type==='create'){if(p.room)leave(ws);const c=code(),r={code:c,hostId:id,players:new Map(),started:false,states:new Map()};rooms.set(c,r);p.room=c;p.name=String(m.name||'RIDER').slice(0,16);p.spawn=spawn(0);r.players.set(id,p);send(ws,{type:'room',code:c,hostId:id,players:roster(r)});return;}
 if(m.type==='join'){const c=String(m.code||'').toUpperCase(),r=rooms.get(c);if(!r)return send(ws,{type:'error',message:'ROOM NOT FOUND'});if(r.started)return send(ws,{type:'error',message:'MATCH ALREADY STARTED'});if(r.players.size>=8)return send(ws,{type:'error',message:'ROOM IS FULL'});if(p.room)leave(ws);p.room=c;p.name=String(m.name||'RIDER').slice(0,16);p.spawn=spawn(r.players.size);r.players.set(id,p);send(ws,{type:'room',code:c,hostId:r.hostId,players:roster(r)});broadcast(r,{type:'roster',players:roster(r)});return;}
 const r=rooms.get(p.room);if(!r)return;
 if(m.type==='start'&&r.hostId===id&&!r.started){if(r.players.size<2)return send(ws,{type:'error',message:'NEED AT LEAST 2 PLAYERS'});r.started=true;broadcast(r,{type:'started',players:roster(r)});return;}
 if(m.type==='state'&&r.started){r.states.set(id,{id,x:Number(m.x)||0,y:Number(m.y)||0,z:Number(m.z)||0,yaw:Number(m.yaw)||0,alive:m.alive!==false});if(!p.lastBroadcast||Date.now()-p.lastBroadcast>40){p.lastBroadcast=Date.now();broadcast(r,{type:'state',players:[...r.states.values()]});}}
 });ws.on('close',()=>leave(ws));ws.on('error',()=>leave(ws));});
const port=process.env.PORT||8080;server.listen(port,()=>console.log(`GRID relay listening on ${port}`));
