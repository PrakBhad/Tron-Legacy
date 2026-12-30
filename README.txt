# GRID//SURVIVOR Online Multiplayer

## Deploy the relay server
1. Create a new GitHub repository and upload `server.js` and `package.json`.
2. On Render (or another Node.js host), create a **Web Service** from that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Deploy. Copy the service URL and use its secure WebSocket form, e.g. `wss://your-service.onrender.com`.

## Connect the game
Open `grid_survivor_online.html?server=wss://YOUR-SERVICE-URL` in the browser. Share that exact URL with friends. One player clicks **CREATE ROOM**, shares the six-character code, and others enter it and click **JOIN ROOM**. The host clicks **START MATCH**.

The game uses Three.js from jsDelivr, so players need internet access. The server relays room membership and player position snapshots; game movement is simulated by each browser. This is an early multiplayer implementation, not an authoritative anti-cheat server.

## Notes
- Maximum 8 players; minimum 2 to start.
- No accounts and no bots.
- Use HTTPS hosting so browsers can establish secure WebSockets (`wss://`).
- Keep the service running while playing.
