import { copyFile, mkdir } from "node:fs/promises";
import { URL } from "node:url";

const source = new URL("../src/stdlib/stdlib.xml", import.meta.url);
const targetDir = new URL("../dist/stdlib/", import.meta.url);
const target = new URL("stdlib.xml", targetDir);

await mkdir(targetDir, { recursive: true });
await copyFile(source, target);
