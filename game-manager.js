const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const root = __dirname;
const dataDirectory = path.resolve(process.env.POCKET_ARENA_DATA_DIR || path.join(root, "data"));
const tokenPath = path.join(dataDirectory, "server-control-token");
const logPath = path.join(dataDirectory, "server.log");
const host = "127.0.0.1";
const port = Number(process.env.PORT || 3000);
const origin = `http://${host}:${port}`;
const serviceName = "pocket-arena";

function request(pathname, token, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const headers = token ? { "X-Server-Control-Token": token } : {};
    const req = http.request(`${origin}${pathname}`, { method: pathname === "/api/health" ? "GET" : "POST", headers }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => {
        let value = {};
        try {
          value = JSON.parse(body);
        } catch {
          return reject(new Error("The existing service returned an unexpected response."));
        }
        resolve({ status: response.statusCode, value });
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error("The game server did not respond in time.")));
    req.on("error", reject);
    req.end();
  });
}

async function findServer() {
  try {
    const result = await request("/api/health", null, 800);
    if (result.status !== 200 || result.value.service !== serviceName) {
      throw new Error(`Port ${port} is already in use by another application.`);
    }
    return result.value;
  } catch (error) {
    if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") return null;
    if (error.message.includes("did not respond")) return null;
    throw error;
  }
}

async function start() {
  const existing = await findServer();
  if (existing) {
    console.log(`Lantern Arena is already running at ${origin}.`);
    return;
  }

  fs.mkdirSync(dataDirectory, { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  const log = fs.openSync(logPath, "a");
  const child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, HOST: host, PORT: String(port), POCKET_ARENA_CONTROL_TOKEN: token }
  });
  fs.closeSync(log);
  child.unref();

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The server exited during startup. Check ${logPath}`);
    }
    try {
      const health = await request("/api/health", token, 1000);
      if (health.status === 200 && health.value.service === serviceName && health.value.managed) {
        console.log(`Lantern Arena is ready at ${origin}.`);
        console.log("Open the URL above to play. In another terminal, run npm.cmd stop when you're done.");
        return;
      }
    } catch (error) {
      if (error.code !== "ECONNREFUSED" && error.code !== "ECONNRESET" && !error.message.includes("did not respond")) {
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`The server did not start within 10 seconds. Check ${logPath}`);
}

async function stop() {
  if (!fs.existsSync(tokenPath)) {
    const existing = await findServer();
    if (existing) {
      throw new Error("Lantern Arena is running, but it was not started with the game manager. Stop it from the terminal where it was launched.");
    }
    console.log("Lantern Arena is already stopped.");
    return;
  }

  const token = fs.readFileSync(tokenPath, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error(`The server control file is invalid. If the server is already stopped, remove ${tokenPath} and try again.`);
  }

  let result;
  try {
    result = await request("/api/shutdown", token, 3000);
  } catch (error) {
    const existing = await findServer();
    if (!existing) {
      fs.rmSync(tokenPath, { force: true });
      console.log("Lantern Arena is already stopped.");
      return;
    }
    throw new Error(`Could not stop the server: ${error.message}`);
  }
  if (result.status !== 202 || result.value.service !== serviceName) {
    throw new Error(result.value.error || "The running server did not accept the stop request.");
  }
  fs.rmSync(tokenPath, { force: true });
  console.log("Lantern Arena server stopped.");
}

async function main() {
  const action = process.argv[2];
  if (action !== "start" && action !== "stop") {
    throw new Error("Usage: node game-manager.js start|stop");
  }
  if (action === "start") await start();
  else await stop();
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
