GRID//SURVIVOR ONLINE MULTIPLAYER — RESPAWN UPDATE

Files:
- grid_survivor_online.html: updated browser client with automatic respawn and 3 seconds of post-respawn immunity.
- grid_survivor_server.js: existing multiplayer relay; no server change is required for this client-side respawn feature.
- package.json: starts grid_survivor_server.js.

UPDATE INSTRUCTIONS
1. Replace grid_survivor_online.html in the root of your Tron-Legacy GitHub repository with this version.
2. Commit and push the change.
3. You do not need to redeploy Render for the respawn mechanic, because this update is handled by the game client.
4. Both players should use the updated HTML file.

RESPAWN BEHAVIOUR
- When a player is derezzed, they automatically respawn after 2.5 seconds.
- The respawn position and direction are randomized across the three arena floors.
- The player receives 3 seconds of immunity from trail and boundary collisions.
- Other players see the respawn through the normal state updates.
