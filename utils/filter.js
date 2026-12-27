const BLOCKED = new Set(["__proto__", "constructor", "prototype"]);

const resolve = (field, event) => {
  if (field === "method") return event.method;
  if (field.startsWith("header.")) {
    const name = field.slice(7).toLowerCase();
    return Object.entries(event.headers ?? {}).find(
      ([key]) => key.toLowerCase() === name,
    )?.[1];
  }
  let value = event.bodyJson;
  for (const segment of field.slice(5).split(".")) {
    if (
      BLOCKED.has(segment) ||
      !value ||
      typeof value !== "object" ||
      !Object.hasOwn(value, segment)
    )
      return undefined;
    value = value[segment];
  }
  return value;
};

const matchesFilter = (filter, event) => {
  if (!filter?.length) return true;
  return filter.every(({ field, op, value }) => {
    const found = resolve(field, event);
    if (op === "exists") return found !== undefined;
    const equal =
      ["string", "number", "boolean"].includes(typeof found) &&
      String(found) === String(value);
    return op === "equals" ? equal : !equal;
  });
};

module.exports = { matchesFilter };
