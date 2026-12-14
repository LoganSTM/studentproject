"use strict";

const config = require("./config");
const storage = require("./storage");
const { createApp } = require("./app");

storage.ensureDirs();

const app = createApp();
const server = app.listen(config.port, config.host, () => {
  console.log(`TPEK server listening on http://${config.host}:${config.port} (${config.nodeEnv})`);
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
