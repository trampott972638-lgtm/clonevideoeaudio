import { createInterface } from "node:readline/promises";
import { randomBytes, scryptSync } from "node:crypto";
const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log(
  "A senha será exibida durante a digitação; execute em um terminal privado.",
);
const password = await rl.question("Senha de acesso (mínimo 12 caracteres): ");
rl.close();
if (password.length < 12 || password.length > 256) {
  console.error("Use entre 12 e 256 caracteres.");
  process.exit(1);
}
const salt = randomBytes(16).toString("hex");
console.log(
  "ADMIN_PASSWORD_HASH=scrypt:" +
    salt +
    ":" +
    scryptSync(password, salt, 64).toString("hex"),
);
