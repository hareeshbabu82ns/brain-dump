// Starts the Next.js server, and HTTPS in front of it when CERT_DIR holds a certificate
// (deploy/make-local-cert.sh and deploy/docker-compose.https.yml). Phones need HTTPS to record:
// browsers only allow the microphone on https:// or localhost. Without a certificate this is
// just the Next.js server, as before.
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const dir = process.env.CERT_DIR ?? "/certs";
const port = Number(process.env.PORT ?? 3000);
const httpsPort = Number(process.env.HTTPS_PORT ?? 3443);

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
    .listen(httpsPort, "0.0.0.0", () => console.log(`HTTPS on port ${httpsPort}`));
}
