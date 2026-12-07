#!/usr/bin/env node
// Minimal PostgreSQL simple-query client (trust or SCRAM-SHA-256) for host
// journeys, so they can connect through a managed DATABASE_URL without a host
// psql or npm driver. Test tooling only; not shipped.
import net from "node:net";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";

const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const message = (type, body) =>
  Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const cstring = (s) => Buffer.from(s + "\0");

export class PgError extends Error {
  constructor(fields) {
    super(`${fields.S ?? "ERROR"} ${fields.C}: ${fields.M}`);
    this.code = fields.C;
  }
}

/**
 * Run simple queries in one session (a string or an array, sent in order);
 * resolves rows of the last result and stops at the first error.
 */
export function query(url, sql, { timeoutMs = 30000 } = {}) {
  const u = new URL(url);
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const database = decodeURIComponent(u.pathname.slice(1));
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port || 5432), u.hostname);
    let buffer = Buffer.alloc(0);
    let rows = [];
    let error;
    let clientFirstBare, serverFirst, nonce;
    const pending = [sql].flat();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Error("PostgreSQL query timed out"));
    }, timeoutMs);
    const fail = (e) => {
      clearTimeout(timer);
      socket.destroy();
      reject(e);
    };
    socket.on("error", fail);
    socket.on("close", () => {
      clearTimeout(timer);
      reject(error ?? Error("PostgreSQL connection closed"));
    });
    socket.on("connect", () => {
      const params = Buffer.concat([
        int32(196608),
        cstring("user"),
        cstring(user),
        cstring("database"),
        cstring(database),
        Buffer.from([0]),
      ]);
      socket.write(Buffer.concat([int32(params.length + 4), params]));
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5) {
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) break;
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        try {
          handle(type, body);
        } catch (e) {
          fail(e);
          return;
        }
      }
    });
    function handle(type, body) {
      if (type === "R") {
        const code = body.readInt32BE(0);
        if (code === 0) return;
        if (code === 10) {
          if (!body.subarray(4).toString().includes("SCRAM-SHA-256"))
            throw Error("Server does not offer SCRAM-SHA-256");
          nonce = randomBytes(18).toString("base64");
          clientFirstBare = `n=,r=${nonce}`;
          const first = Buffer.from("n,," + clientFirstBare);
          socket.write(
            message(
              "p",
              Buffer.concat([
                cstring("SCRAM-SHA-256"),
                int32(first.length),
                first,
              ]),
            ),
          );
          return;
        }
        if (code === 11) {
          serverFirst = body.subarray(4).toString();
          const attrs = Object.fromEntries(
            serverFirst.split(",").map((x) => [x[0], x.slice(2)]),
          );
          if (!attrs.r.startsWith(nonce)) throw Error("SCRAM nonce mismatch");
          const salted = pbkdf2Sync(
            password,
            Buffer.from(attrs.s, "base64"),
            Number(attrs.i),
            32,
            "sha256",
          );
          const clientKey = createHmac("sha256", salted)
            .update("Client Key")
            .digest();
          const storedKey = createHash("sha256").update(clientKey).digest();
          const withoutProof = `c=biws,r=${attrs.r}`;
          const auth = `${clientFirstBare},${serverFirst},${withoutProof}`;
          const signature = createHmac("sha256", storedKey)
            .update(auth)
            .digest();
          const proof = Buffer.from(
            clientKey.map((b, i) => b ^ signature[i]),
          ).toString("base64");
          socket.write(message("p", Buffer.from(`${withoutProof},p=${proof}`)));
          return;
        }
        if (code === 12) return;
        throw Error(`Unsupported authentication request ${code}`);
      }
      if (type === "E") {
        const fields = {};
        for (let i = 0; i < body.length && body[i] !== 0;) {
          const key = String.fromCharCode(body[i]);
          const end = body.indexOf(0, i + 1);
          fields[key] = body.subarray(i + 1, end).toString();
          i = end + 1;
        }
        error ??= new PgError(fields);
        return;
      }
      if (type === "T") rows = [];
      if (type === "D") {
        const count = body.readInt16BE(0);
        const row = [];
        for (let i = 0, offset = 2; i < count; i++) {
          const n = body.readInt32BE(offset);
          offset += 4;
          row.push(n < 0 ? null : body.subarray(offset, offset + n).toString());
          if (n > 0) offset += n;
        }
        rows.push(row);
      }
      if (type === "Z") {
        if (pending.length && !error) {
          socket.write(message("Q", cstring(pending.shift())));
          return;
        }
        clearTimeout(timer);
        socket.end(message("X", Buffer.alloc(0)));
        socket.removeAllListeners("close");
        error ? reject(error) : resolve(rows);
      }
    }
  });
}

// CLI: node pg-wire.mjs "SQL" | --file FILE [--unless EXISTING_PATH]
// Connects with the managed DATABASE_URL. `--unless` fails while that path
// exists (used to simulate a failing seed).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const unless = args.indexOf("--unless");
    if (unless >= 0) {
      if (existsSync(args[unless + 1])) throw Error("simulated failure");
      args.splice(unless, 2);
    }
    const sql = args[0] === "--file" ? readFileSync(args[1], "utf8") : args[0];
    const rows = await query(process.env.DATABASE_URL, sql);
    for (const row of rows) console.log(row.join("|"));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
