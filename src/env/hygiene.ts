export function hygieneKey(id: {
  name: string;
  context: string;
  counter: number;
}): string {
  return `${id.name}@${id.context}#${id.counter}` as string;
}

export function parseHygieneKey(
  key: string,
): { name: string; context: string; counter: number } | undefined {
  const at = key.indexOf("@");
  if (at < 0) return undefined;
  const hash = key.indexOf("#", at);
  if (hash < 0) return undefined;
  const name = key.slice(0, at);
  const context = key.slice(at + 1, hash);
  const counterStr = key.slice(hash + 1);
  const counter = Number.parseInt(counterStr, 10);
  if (!Number.isFinite(counter)) return undefined;
  return { name, context, counter };
}

export function isHygienicKey(key: string): boolean {
  return key.includes("@") && key.includes("#");
}

export function hygieneSourceName(key: string): string {
  const parsed = parseHygieneKey(key);
  return parsed?.name ?? key;
}

export function freshenHygienicId(id: {
  name: string;
  context: string;
  counter: number;
}): {
  name: string;
  context: string;
  counter: number;
} {
  return { name: id.name, context: id.context, counter: id.counter + 1 };
}
