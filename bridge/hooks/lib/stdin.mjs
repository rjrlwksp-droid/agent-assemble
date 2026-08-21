import { readFileSync } from "node:fs";

export function stripBom(text) {
  if (typeof text !== "string") return text;
  return text.replace(/^\uFEFF+/, "");
}

export function parseJson(text) {
  return JSON.parse(stripBom(text));
}

export function readStdinSync(fd = 0) {
  const raw = readFileSync(fd, "utf8");
  return stripBom(raw);
}

export function readInputSync(fd = 0) {
  const clean = readStdinSync(fd);
  if (!clean.trim()) return {};
  const parsed = JSON.parse(clean);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

export async function readStdinAsync() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return stripBom(input);
}
