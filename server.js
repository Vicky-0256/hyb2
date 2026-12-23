"use strict";

const path = require("path");
const express = require("express");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const WEB_DIR = path.join(__dirname, "web");

app.disable("x-powered-by");

app.use(
  express.static(WEB_DIR, {
    index: "index.html",
    setHeaders(res, filePath) {
      if (filePath.endsWith(".mjs")) {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      } else if (filePath.endsWith(".wasm")) {
        res.setHeader("Content-Type", "application/wasm");
      }
    },
  })
);

app.get("/", (_req, res) => {
  res.sendFile(path.join(WEB_DIR, "index.html"));
});

const server = app.listen(PORT, HOST, () => {
  console.log(`HYB2 Web Lite server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
