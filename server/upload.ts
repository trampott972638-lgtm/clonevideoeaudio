import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { StorageEngine } from "multer";
import type { Config } from "./config.js";
import { dataPath } from "./audio.js";
import { AppError } from "./errors.js";

export function uploadStorage(c: Config): StorageEngine {
  const totals = new WeakMap<Request, number>();
  return {
    _handleFile(req, file, cb) {
      const filename = randomUUID(),
        path = dataPath(c, "uploads/" + filename);
      let size = 0;
      const counter = new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          const total = (totals.get(req) || 0) + chunk.length;
          totals.set(req, total);
          done(
            total > c.MAX_TOTAL_MB * 1024 * 1024
              ? new AppError(
                  413,
                  `Envie até ${c.MAX_TOTAL_MB} MB por clonagem.`,
                )
              : null,
            chunk,
          );
        },
      });
      pipeline(file.stream, counter, createWriteStream(path, { flags: "wx" }))
        .then(() =>
          cb(null, {
            filename,
            path,
            size,
            destination: dataPath(c, "uploads"),
          }),
        )
        .catch(async (error) => {
          await rm(path, { force: true }).catch(() => {});
          cb(error);
        });
    },
    _removeFile(_req, file, cb) {
      rm(file.path, { force: true }).then(() => cb(null), cb);
    },
  };
}
