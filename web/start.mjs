// Starts the Next.js server, and HTTPS in front of it when CERT_DIR holds a certificate
// (deploy/make-local-cert.sh and deploy/docker-compose.https.yml). Phones need HTTPS to record:
// browsers only allow the microphone on https:// or localhost. Without a certificate this is
// just the Next.js server, as before.
//
// The HTTPS front also forwards WebSocket upgrades for /api/live (live speech to text) to the
// API's /live: Next.js rewrites do not carry WebSockets. Live mode therefore needs this HTTPS
// address; on plain HTTP the app falls back to Record.
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const dir = process.env.CERT_DIR ?? "/certs";
const port = Number(process.env.PORT ?? 3000);
const httpsPort = Number(process.env.HTTPS_PORT ?? 3443);
const api = new URL(process.env.API_URL ?? "http://api:8000");
const WS_PATHS = ["/api/live"]; // WebSocket endpoints of the API, as the browser names them

// Relay one WebSocket upgrade to the API (the "/api" prefix dropped, as the rewrite does).
function forwardUpgrade(req, socket, head) {
  const path = req.url ?? "/";
  if (!WS_PATHS.some((p) => path === p || path.startsWith(`${p}?`))) {
    socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
    return;
  }
  const up = http.request({
    host: api.hostname,
    port: Number(api.port || 80),
    method: "GET",
    path: path.slice("/api".length),
    headers: { ...req.headers, host: api.host, "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host },
  });
  up.on("upgrade", (res, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
    for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upHead?.length) socket.write(upHead);
    if (head?.length) upSocket.write(head);
    upSocket.on("error", () => socket.destroy());
    socket.on("error", () => upSocket.destroy());
    upSocket.pipe(socket).pipe(upSocket);
  });
  up.on("response", (res) => {
    // The API answered without upgrading (for example 404): pass the status on and close.
    socket.end(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nconnection: close\r\n\r\n`);
    res.resume();
  });
  up.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n"));
  socket.on("error", () => up.destroy());
  up.end();
}

await import("./server.js");

if (existsSync(`${dir}/cert.pem`) && existsSync(`${dir}/key.pem`)) {
  const caPath = `${dir}/ca.crt`;
  https
    .createServer({ cert: readFileSync(`${dir}/cert.pem`), key: readFileSync(`${dir}/key.pem`) }, (req, res) => {
      // The local CA's certificate (public), so a phone can download and trust it.
      if (req.url === "/ca.crt" && existsSync(caPath)) {
        res.writeHead(200, {
          "content-type": "application/x-x509-ca-cert",
          "content-disposition": 'attachment; filename="braindump-local-ca.crt"',
        });
        res.end(readFileSync(caPath));
        return;
      }
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host },
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    })
    .on("upgrade", forwardUpgrade)
    .listen(httpsPort, "0.0.0.0", () => console.log(`HTTPS on port ${httpsPort}`));
}
